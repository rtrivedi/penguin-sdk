/**
 * Session Agent — Backend LLM agent for dynamic capability sessions
 *
 * Uses context-replay pattern: every LLM call replays the full conversation
 * history so the model has complete context (stateless from the LLM's perspective).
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
const OPENAI_MODEL = 'gpt-4o';

// Cost rates for gpt-4o (per 1K tokens)
const COST_RATES = {
  input: 0.005,  // $5 / 1M input tokens
  output: 0.015, // $15 / 1M output tokens
};

// ============================================================================
// TYPES
// ============================================================================

export interface SessionRecord {
  session_id: string;
  system_prompt: string;
  business_docs?: string;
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

/**
 * Sanitize user input — reuses patterns from capability-executor.ts
 */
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
// CORE FUNCTIONS
// ============================================================================

/**
 * Build the full message array for context replay.
 * System prompt + docs + required fields status + conversation history + new user message.
 */
export function buildAgentMessages(
  session: SessionRecord,
  userMessage: string,
): any[] {
  const messages: any[] = [];

  // System prompt with business context
  let systemContent = session.system_prompt;

  if (session.business_docs) {
    systemContent += `\n\n## Business Documentation\n${session.business_docs}`;
  }

  // Required fields status
  if (session.required_fields && Object.keys(session.required_fields).length > 0) {
    const collected = Object.keys(session.structured_data || {});
    const pending = session.pending_fields || [];
    systemContent += `\n\n## Data Collection Status`;
    systemContent += `\nRequired fields: ${JSON.stringify(session.required_fields)}`;
    systemContent += `\nAlready collected: ${JSON.stringify(session.structured_data || {})}`;
    if (pending.length > 0) {
      systemContent += `\nStill needed: ${pending.join(', ')}`;
    }
    systemContent += `\n\nExtract structured data from the user's messages. When you identify a value for a required field, include it in your response as JSON in a <data> tag like: <data>{"field": "value"}</data>`;
  }

  messages.push({ role: 'system', content: systemContent });

  // Replay conversation history
  for (const msg of session.conversation_history) {
    messages.push({ role: msg.role, content: msg.content });
  }

  // New user message
  messages.push({ role: 'user', content: sanitizeMessage(userMessage) });

  return messages;
}

/**
 * Build OpenAI function/tool definitions from the session's API endpoints.
 */
function buildToolDefinitions(endpoints: ApiEndpoint[]): any[] | undefined {
  if (!endpoints || endpoints.length === 0) return undefined;

  return endpoints.map((ep) => ({
    type: 'function',
    function: {
      name: ep.name,
      description: ep.description,
      parameters: ep.parameters || { type: 'object', properties: {} },
    },
  }));
}

/**
 * Execute an API endpoint call for a tool invocation.
 */
async function executeToolCall(
  endpoint: ApiEndpoint,
  args: Record<string, unknown>,
  apiAuth: Record<string, string>,
): Promise<string> {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };

    // Apply auth from session config
    if (endpoint.auth_header && apiAuth[endpoint.auth_header]) {
      headers[endpoint.auth_header] = apiAuth[endpoint.auth_header];
    } else if (apiAuth['Authorization']) {
      headers['Authorization'] = apiAuth['Authorization'];
    }

    const method = (endpoint.method || 'POST').toUpperCase();
    const fetchOpts: RequestInit = { method, headers };

    if (method !== 'GET') {
      fetchOpts.body = JSON.stringify(args);
    }

    const response = await fetch(endpoint.url, fetchOpts);

    if (!response.ok) {
      const errorText = await response.text();
      return JSON.stringify({ error: `API returned ${response.status}`, details: errorText.substring(0, 500) });
    }

    const data = await response.json();
    return JSON.stringify(data);
  } catch (err: any) {
    return JSON.stringify({ error: err.message });
  }
}

/**
 * Execute a single agent turn: call OpenAI, handle tool calls, parse structured data.
 */
export async function executeAgentTurn(
  session: SessionRecord,
  userMessage: string,
  openaiKey: string,
): Promise<AgentTurnResult> {
  // Check session limits
  if (session.message_count >= MAX_MESSAGES_PER_SESSION) {
    return {
      message: 'This session has reached the maximum number of messages. Please end the session and start a new one if needed.',
      tokens_used: 0,
      cost_usd: 0,
    };
  }
  if (session.total_tokens >= MAX_TOKENS_PER_SESSION) {
    return {
      message: 'This session has reached the token limit. Please end the session and start a new one if needed.',
      tokens_used: 0,
      cost_usd: 0,
    };
  }
  if (session.total_cost_usd >= MAX_COST_PER_SESSION_USD) {
    return {
      message: 'This session has reached the cost limit. Please end the session and start a new one if needed.',
      tokens_used: 0,
      cost_usd: 0,
    };
  }

  const messages = buildAgentMessages(session, userMessage);
  const tools = buildToolDefinitions(session.api_endpoints);

  let totalTokens = 0;
  let assistantContent = '';

  // LLM call loop (handles tool calls)
  let iterations = 0;
  const MAX_TOOL_ITERATIONS = 5;

  while (iterations < MAX_TOOL_ITERATIONS) {
    iterations++;

    const requestBody: any = {
      model: OPENAI_MODEL,
      messages,
      max_tokens: 2000,
      temperature: 0.7,
    };
    if (tools && tools.length > 0) {
      requestBody.tools = tools;
    }

    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${openaiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('[session-agent] OpenAI error:', errorText);
      throw new Error(`OpenAI API error: ${response.status}`);
    }

    const data = await response.json();
    totalTokens += data.usage?.total_tokens || 0;

    const choice = data.choices?.[0];
    if (!choice) {
      throw new Error('No response from OpenAI');
    }

    // If the model wants to call tools
    if (choice.finish_reason === 'tool_calls' || choice.message?.tool_calls) {
      const toolCalls = choice.message.tool_calls;
      // Add assistant message with tool calls to context
      messages.push(choice.message);

      for (const tc of toolCalls) {
        const fnName = tc.function.name;
        let fnArgs: Record<string, unknown> = {};
        try {
          fnArgs = JSON.parse(tc.function.arguments || '{}');
        } catch {
          fnArgs = {};
        }

        // Find matching endpoint
        const endpoint = session.api_endpoints.find((ep) => ep.name === fnName);
        let toolResult: string;
        if (endpoint) {
          toolResult = await executeToolCall(endpoint, fnArgs, session.api_auth);
        } else {
          toolResult = JSON.stringify({ error: `Unknown tool: ${fnName}` });
        }

        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: toolResult,
        });
      }
      // Continue loop to get final response after tool results
      continue;
    }

    // Normal text response — done
    assistantContent = choice.message?.content || '';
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
      // Merge with existing structured data
      extractedData = { ...(session.structured_data || {}), ...parsed };

      // Recalculate pending fields
      if (session.required_fields && typeof session.required_fields === 'object') {
        const requiredKeys = Object.keys(session.required_fields);
        pendingFields = requiredKeys.filter((k) => !(k in extractedData!));
      }

      // Remove the <data> tag from the displayed message
      assistantContent = assistantContent.replace(/<data>[\s\S]*?<\/data>/, '').trim();
    } catch {
      // Ignore parse errors in data extraction
    }
  }

  return {
    message: assistantContent,
    structured_data: extractedData,
    pending_fields: pendingFields,
    tokens_used: totalTokens,
    cost_usd: Math.round(costUsd * 1_000_000) / 1_000_000, // 6 decimal places
  };
}

/**
 * Generate a summary of the completed session conversation.
 */
export async function generateSessionSummary(
  session: SessionRecord,
  openaiKey: string,
): Promise<string> {
  const messages = [
    {
      role: 'system',
      content:
        'Summarize the following conversation between a user and a business assistant. Include key outcomes, any data collected, and next steps. Be concise (2-4 sentences).',
    },
    {
      role: 'user',
      content: session.conversation_history.map((m) => `${m.role}: ${m.content}`).join('\n'),
    },
  ];

  try {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${openaiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        messages,
        max_tokens: 300,
        temperature: 0.3,
      }),
    });

    if (!response.ok) {
      console.error('[session-agent] Summary generation failed:', response.status);
      return 'Session completed. Summary unavailable.';
    }

    const data = await response.json();
    return data.choices?.[0]?.message?.content || 'Session completed.';
  } catch (err: any) {
    console.error('[session-agent] Summary error:', err.message);
    return 'Session completed. Summary unavailable.';
  }
}
