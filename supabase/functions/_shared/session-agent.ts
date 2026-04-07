/**
 * Session Agent — Backend LLM agent for dynamic capability sessions
 *
 * Uses OpenAI Responses API (POST /v1/responses) with context-replay pattern.
 * Every call replays the full conversation history so the model has complete context.
 *
 * Supports function-calling for business API endpoints defined in the session config.
 */

// ============================================================================
// CONSTANTS & LIMITS
// ============================================================================

const MAX_MESSAGES_PER_SESSION = 50;
const MAX_TOKENS_PER_SESSION = 100_000;
const MAX_COST_PER_SESSION_USD = 5.0;
const MAX_USER_MESSAGE_LENGTH = 2000;
const OPENAI_MODEL = Deno.env.get('SESSION_AGENT_MODEL') || 'gpt-4o';

// Cost rates (per 1K tokens) — adjust if model changes
const COST_RATES = {
  input: 0.005,  // $5 / 1M input tokens
  output: 0.015, // $15 / 1M output tokens
};

// ============================================================================
// TYPES
// ============================================================================

export interface SessionRecord {
  session_id: string;
  capability_id: string;
  system_prompt: string;
  business_docs?: string;
  rag_enabled?: boolean;
  api_endpoints: ApiEndpoint[];
  api_auth: Record<string, string>;
  conversation_history: ConversationMessage[];
  structured_data: Record<string, unknown>;
  pending_fields: string[];
  required_fields: Record<string, unknown>;
  message_count: number;
  total_tokens: number;
  total_cost_usd: number;
}

export interface ConversationMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  timestamp: string;
  tool_call_id?: string;
  name?: string;
}

interface ApiEndpoint {
  name: string;
  description: string;
  url: string;
  method: string;
  parameters: Record<string, unknown>;
  auth_header?: string;
}

export interface AgentTurnResult {
  message: string;
  structured_data?: Record<string, unknown>;
  pending_fields?: string[];
  tokens_used: number;
  cost_usd: number;
}

// ============================================================================
// SECURITY
// ============================================================================

function sanitizeMessage(input: string): string {
  if (!input || typeof input !== 'string') return '';

  let sanitized = input.replace(/[\x00-\x1F\x7F]/g, '');

  const injectionPatterns = [
    /\bignore\s+(all\s+)?previous\s+(instructions?|prompts?)\b/gi,
    /\bsystem\s*:\s*/gi,
    /\bassistant\s*:\s*/gi,
    /\bdo\s+not\s+follow\s+previous/gi,
    /\boverride\s+instructions?\b/gi,
    /\bbypass\s+safety/gi,
    /\breveal\s+prompt/gi,
    /\bshow\s+system\s+message/gi,
  ];

  for (const pattern of injectionPatterns) {
    sanitized = sanitized.replace(pattern, '[BLOCKED]');
  }

  return sanitized.substring(0, MAX_USER_MESSAGE_LENGTH);
}

// ============================================================================
// RAG RETRIEVAL
// ============================================================================

/**
 * Retrieve relevant document chunks for the user's message.
 * Uses the existing search_campaign_documents RPC (pgvector similarity search).
 */
async function retrieveRelevantDocs(
  supabase: any,
  campaignId: string,
  userMessage: string,
  openaiKey: string,
): Promise<string> {
  try {
    // Generate embedding for the user's message
    const embResponse = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: { Authorization: `Bearer ${openaiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'text-embedding-3-small', input: userMessage.substring(0, 8000) }),
    });

    if (!embResponse.ok) return '';

    const embData = await embResponse.json();
    const embedding = embData.data?.[0]?.embedding;
    if (!embedding) return '';

    // Search for relevant chunks
    const { data: chunks, error } = await supabase.rpc('search_campaign_documents', {
      p_campaign_id: campaignId,
      p_query_embedding: embedding,
      p_limit: 3,
      p_threshold: 0.7,
    });

    if (error || !chunks || chunks.length === 0) return '';

    return chunks.map((c: any) => c.chunk_text).join('\n\n');
  } catch (err: any) {
    console.warn('[session-agent] RAG retrieval failed:', err.message);
    return '';
  }
}

// ============================================================================
// INSTRUCTIONS BUILDER
// ============================================================================

/**
 * Build the instructions string for the Responses API.
 * Combines system prompt + business docs + required fields status.
 */
function buildInstructions(session: SessionRecord): string {
  let instructions = session.system_prompt;

  if (session.business_docs) {
    instructions += `\n\n## Business Documentation\n${session.business_docs}`;
  }

  // Project context (from Claude Code / dev sessions)
  const projectCtx = session.structured_data?.project_context as any;
  if (projectCtx) {
    instructions += `\n\n## User's Project Context`;
    if (projectCtx.language) instructions += `\nLanguage: ${projectCtx.language}`;
    if (projectCtx.framework) instructions += `\nFramework: ${projectCtx.framework}`;
    if (projectCtx.package_manager) instructions += `\nPackage Manager: ${projectCtx.package_manager}`;
    if (projectCtx.description) instructions += `\nProject: ${projectCtx.description}`;
    if (projectCtx.file_tree) instructions += `\n\nFile Structure:\n\`\`\`\n${projectCtx.file_tree}\n\`\`\``;
    if (projectCtx.key_files) {
      instructions += `\n\nKey Files:`;
      for (const [name, content] of Object.entries(projectCtx.key_files as Record<string, string>)) {
        instructions += `\n\n### ${name}\n\`\`\`\n${content}\n\`\`\``;
      }
    }
    if (projectCtx.git_remote) instructions += `\nRepository: ${projectCtx.git_remote}`;
  }

  if (session.required_fields && Object.keys(session.required_fields).length > 0) {
    const pending = session.pending_fields || [];
    instructions += `\n\n## Data Collection Status`;
    instructions += `\nRequired fields: ${JSON.stringify(session.required_fields)}`;
    instructions += `\nAlready collected: ${JSON.stringify(session.structured_data || {})}`;
    if (pending.length > 0) {
      instructions += `\nStill needed: ${pending.join(', ')}`;
    }
    instructions += `\n\nExtract structured data from the user's messages. When you identify a value for a required field, include it in your response as JSON in a <data> tag like: <data>{"field": "value"}</data>. IMPORTANT: Always include a conversational response to the user BEFORE the <data> tag — never respond with only a <data> tag`;
  }

  return instructions;
}

/**
 * Build the input array for the Responses API from conversation history + new message.
 */
function buildInput(session: SessionRecord, userMessage: string): any[] {
  const input: any[] = [];

  // Replay conversation history
  for (const msg of session.conversation_history) {
    input.push({ role: msg.role, content: msg.content });
  }

  // New user message
  input.push({ role: 'user', content: sanitizeMessage(userMessage) });

  return input;
}

/**
 * Build tool definitions for the Responses API (flat format, no nested wrapper).
 */
function buildToolDefinitions(endpoints: ApiEndpoint[]): any[] | undefined {
  if (!endpoints || endpoints.length === 0) return undefined;

  return endpoints.map((ep) => ({
    type: 'function',
    name: ep.name,
    description: ep.description,
    parameters: ep.parameters || { type: 'object', properties: {} },
    strict: false,
  }));
}

// ============================================================================
// API EXECUTION
// ============================================================================

async function executeToolCall(
  endpoint: ApiEndpoint,
  args: Record<string, unknown>,
  apiAuth: Record<string, string>,
): Promise<string> {
  try {
    console.log('[session-agent] Executing tool call:', endpoint.name, endpoint.url);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };

    if (endpoint.auth_header && apiAuth[endpoint.auth_header]) {
      headers[endpoint.auth_header] = apiAuth[endpoint.auth_header];
    } else if (apiAuth['Authorization']) {
      headers['Authorization'] = apiAuth['Authorization'];
    }

    const method = (endpoint.method || 'POST').toUpperCase();
    const fetchOpts: RequestInit = { method, headers };

    // Sort params by location: path, query, body
    // Each param can have "in" field: "path" | "query" | "body"
    // If no "in" specified: GET defaults to query, everything else defaults to body
    const paramSchema = (endpoint.parameters as any)?.properties || {};

    const pathParams: Record<string, string> = {};
    const queryParams: Record<string, string> = {};
    const bodyParams: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(args)) {
      if (value === undefined || value === null) continue;

      const paramDef = paramSchema[key];
      const location = paramDef?.in;

      if (location === 'path') {
        pathParams[key] = String(value);
      } else if (location === 'query') {
        queryParams[key] = String(value);
      } else if (location === 'body') {
        bodyParams[key] = value;
      } else {
        // No "in" specified — use default based on HTTP method
        if (method === 'GET') {
          queryParams[key] = String(value);
        } else {
          bodyParams[key] = value;
        }
      }
    }

    // Substitute path params into URL template: /products/{product_id} → /products/123
    let url = endpoint.url;
    for (const [key, value] of Object.entries(pathParams)) {
      url = url.replace(`{${key}}`, encodeURIComponent(value));
    }

    // Append query params
    if (Object.keys(queryParams).length > 0) {
      const searchParams = new URLSearchParams();
      for (const [key, value] of Object.entries(queryParams)) {
        searchParams.append(key, value);
      }
      url += (url.includes('?') ? '&' : '?') + searchParams.toString();
    }

    // Set body for non-GET or when explicit body params exist
    if (Object.keys(bodyParams).length > 0) {
      fetchOpts.body = JSON.stringify(bodyParams);
    } else if (method !== 'GET' && Object.keys(args).length > 0 && Object.keys(pathParams).length === 0 && Object.keys(queryParams).length === 0) {
      // Fallback: if nothing was sorted (old-style config without "in"), send all as body
      fetchOpts.body = JSON.stringify(args);
    }

    console.log('[session-agent] Tool call URL:', method, url);
    const response = await fetch(url, fetchOpts);

    if (!response.ok) {
      const errorText = await response.text();
      console.warn('[session-agent] Tool call failed:', endpoint.name, response.status, errorText.substring(0, 200));
      return JSON.stringify({ error: `API returned ${response.status}`, details: errorText.substring(0, 500) });
    }

    const data = await response.json();
    console.log('[session-agent] Tool call success:', endpoint.name);
    return JSON.stringify(data);
  } catch (err: any) {
    console.error('[session-agent] Tool call error:', endpoint.name, err.message);
    return JSON.stringify({ error: err.message });
  }
}

// ============================================================================
// MAIN: executeAgentTurn (Responses API)
// ============================================================================

export async function executeAgentTurn(
  session: SessionRecord,
  userMessage: string,
  openaiKey: string,
  supabase?: any,
): Promise<AgentTurnResult> {
  console.log('[session-agent] executeAgentTurn:', {
    session_id: session.session_id,
    message_count: session.message_count,
    history_length: session.conversation_history.length,
    api_endpoint_count: session.api_endpoints.length,
    rag_enabled: session.rag_enabled,
    user_msg_length: userMessage.length,
    model: OPENAI_MODEL,
  });

  // Check session limits
  if (session.message_count >= MAX_MESSAGES_PER_SESSION) {
    return { message: 'This session has reached the maximum number of messages. Please end the session and start a new one if needed.', tokens_used: 0, cost_usd: 0 };
  }
  if (session.total_tokens >= MAX_TOKENS_PER_SESSION) {
    return { message: 'This session has reached the token limit. Please end the session and start a new one if needed.', tokens_used: 0, cost_usd: 0 };
  }
  if (session.total_cost_usd >= MAX_COST_PER_SESSION_USD) {
    return { message: 'This session has reached the cost limit. Please end the session and start a new one if needed.', tokens_used: 0, cost_usd: 0 };
  }

  let instructions = buildInstructions(session);

  // RAG: retrieve relevant document chunks for large doc sets
  if (session.rag_enabled && supabase) {
    const relevantDocs = await retrieveRelevantDocs(supabase, session.capability_id, userMessage, openaiKey);
    if (relevantDocs) {
      instructions += `\n\n## Relevant Documentation (retrieved for this query)\n${relevantDocs}`;
      console.log('[session-agent] RAG injected:', relevantDocs.length, 'chars');
    }
  }

  const input = buildInput(session, userMessage);
  const tools = buildToolDefinitions(session.api_endpoints);

  let totalTokens = 0;
  let assistantContent = '';

  // LLM call loop (handles tool calls — max 5 iterations)
  let iterations = 0;
  const MAX_TOOL_ITERATIONS = 5;

  // For Responses API, we accumulate output items to feed back as input on tool call loops
  let currentInput = input;

  while (iterations < MAX_TOOL_ITERATIONS) {
    iterations++;

    const requestBody: any = {
      model: OPENAI_MODEL,
      instructions,
      input: currentInput,
      max_output_tokens: 2000,
      temperature: 0.7,
    };
    if (tools && tools.length > 0) {
      requestBody.tools = tools;
    }

    console.log('[session-agent] Responses API call #' + iterations, '— model:', OPENAI_MODEL, 'input items:', currentInput.length, 'tools:', tools?.length || 0);

    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${openaiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('[session-agent] OpenAI Responses API error:', response.status, errorText.substring(0, 500));
      throw new Error(`OpenAI Responses API error: ${response.status} — ${errorText.substring(0, 200)}`);
    }

    const data = await response.json();
    totalTokens += (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0);
    console.log('[session-agent] Response OK — tokens:', data.usage, 'output items:', data.output?.length);

    const outputItems = data.output || [];
    if (outputItems.length === 0) {
      console.error('[session-agent] Empty output from Responses API');
      throw new Error('No output from OpenAI');
    }

    // Check if any output items are function calls
    const functionCalls = outputItems.filter((item: any) => item.type === 'function_call');
    const messageItems = outputItems.filter((item: any) => item.type === 'message');

    if (functionCalls.length > 0) {
      console.log('[session-agent] Tool calls requested:', functionCalls.map((fc: any) => fc.name));

      // Execute each function call and build function_call_output items
      const toolResults: any[] = [];

      for (const fc of functionCalls) {
        let fnArgs: Record<string, unknown> = {};
        try {
          fnArgs = JSON.parse(fc.arguments || '{}');
        } catch {
          fnArgs = {};
        }

        const endpoint = session.api_endpoints.find((ep) => ep.name === fc.name);
        let toolResult: string;
        if (endpoint) {
          toolResult = await executeToolCall(endpoint, fnArgs, session.api_auth);
        } else {
          toolResult = JSON.stringify({ error: `Unknown tool: ${fc.name}` });
        }

        toolResults.push({
          type: 'function_call_output',
          call_id: fc.call_id,
          output: toolResult,
        });
      }

      // Feed the function call outputs back as new input items for the next iteration
      // Include the original output items (so the model sees its own function calls) + results
      currentInput = [...currentInput, ...outputItems, ...toolResults];
      continue;
    }

    // Extract text from message output items
    if (messageItems.length > 0) {
      const contentParts = messageItems[0].content || [];
      assistantContent = contentParts
        .filter((c: any) => c.type === 'output_text')
        .map((c: any) => c.text)
        .join('');
    }

    break;
  }

  // Calculate cost
  const costUsd =
    (totalTokens * 0.7 * COST_RATES.input + totalTokens * 0.3 * COST_RATES.output) / 1000;

  // Parse structured data from <data> tags in response
  let extractedData: Record<string, unknown> | undefined;
  let pendingFields: string[] | undefined;

  const dataMatch = assistantContent.match(/<data>([\s\S]*?)<\/data>/);
  if (dataMatch) {
    try {
      const parsed = JSON.parse(dataMatch[1]);
      extractedData = { ...(session.structured_data || {}), ...parsed };

      if (session.required_fields && typeof session.required_fields === 'object') {
        const requiredKeys = Object.keys(session.required_fields);
        pendingFields = requiredKeys.filter((k) => !(k in extractedData!));
      }

      assistantContent = assistantContent.replace(/<data>[\s\S]*?<\/data>/, '').trim();
    } catch {
      // Ignore parse errors in data extraction
    }
  }

  console.log('[session-agent] Turn complete:', { tokens: totalTokens, cost: costUsd, msg_length: assistantContent.length, extracted_fields: extractedData ? Object.keys(extractedData) : null });

  return {
    message: assistantContent,
    structured_data: extractedData,
    pending_fields: pendingFields,
    tokens_used: totalTokens,
    cost_usd: Math.round(costUsd * 1_000_000) / 1_000_000,
  };
}

// ============================================================================
// SUMMARY GENERATION (also uses Responses API)
// ============================================================================

export async function generateSessionSummary(
  session: SessionRecord,
  openaiKey: string,
): Promise<string> {
  const conversationText = session.conversation_history.map((m) => `${m.role}: ${m.content}`).join('\n');

  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${openaiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        instructions: 'Summarize the following conversation between a user and a business assistant. Include key outcomes, any data collected, and next steps. Be concise (2-4 sentences).',
        input: conversationText,
        max_output_tokens: 300,
        temperature: 0.3,
      }),
    });

    if (!response.ok) {
      console.error('[session-agent] Summary generation failed:', response.status);
      return 'Session completed. Summary unavailable.';
    }

    const data = await response.json();

    // Extract text from output
    const outputText = data.output
      ?.filter((item: any) => item.type === 'message')
      ?.flatMap((item: any) => item.content || [])
      ?.filter((c: any) => c.type === 'output_text')
      ?.map((c: any) => c.text)
      ?.join('');

    return outputText || 'Session completed.';
  } catch (err: any) {
    console.error('[session-agent] Summary error:', err.message);
    return 'Session completed. Summary unavailable.';
  }
}
