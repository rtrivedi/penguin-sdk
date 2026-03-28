/**
 * Capability Executor v2 - Production Hardened
 *
 * Security fixes:
 * - Cost controls and budget limits
 * - Prompt injection protection
 * - Proper timeout handling
 * - Input sanitization
 * - Error recovery
 */

import { generateEmbedding } from './embeddings.ts';

// ============================================================================
// CONFIGURATION & LIMITS
// ============================================================================

const OPENAI_CHAT_MODEL = 'gpt-3.5-turbo';
const MAX_TOKENS_LIMIT = 5000;  // Testing limit - increased for development
const MIN_TOKENS = 50;
const MAX_TEMPERATURE = 1.0;
const MIN_TEMPERATURE = 0.0;
const CAPABILITY_TIMEOUT_MS = 2000;  // 2 seconds max
const MAX_USER_INPUT_LENGTH = 1000;
const MAX_CONTEXT_LENGTH = 3000;

// Cost controls
const MAX_HOURLY_SPEND_USD = 10.0;   // $10/hour per campaign
const MAX_DAILY_SPEND_USD = 100.0;   // $100/day per campaign
const MAX_TOKENS_PER_DOLLAR = 2000000; // ~2M tokens per dollar for GPT-3.5

// Rate limits
const MAX_EXECUTIONS_PER_MINUTE = 60;
const MAX_EXECUTIONS_PER_HOUR = 1000;
const MAX_REQUESTS_PER_CAMPAIGN_PER_MINUTE = 10;

// In-memory rate limiter (resets on function cold start)
const campaignRateLimitMap = new Map<string, { count: number; resetTime: number }>();

// ============================================================================
// TYPES
// ============================================================================

interface CapabilityConfig {
  prompt?: string;
  max_tokens?: number;
  temperature?: number;
  model?: string;
  use_rag?: boolean;
  fallback_message?: string;
  response_format?: 'text' | 'json' | 'markdown';

  // API capability fields
  endpoint?: string;
  auth_type?: 'bearer' | 'api_key' | 'basic';
  auth_value?: string;  // Should be encrypted
  timeout_ms?: number;
}

interface ExecutionResult {
  success: boolean;
  response?: any;
  error?: string;
  execution_time_ms?: number;
  tokens_used?: number;
  cost_usd?: number;
  model_used?: string;
  fallback_used?: boolean;
}

interface BudgetCheck {
  allowed: boolean;
  hourly_spend: number;
  daily_spend: number;
  reason?: string;
}

// ============================================================================
// SECURITY FUNCTIONS
// ============================================================================

/**
 * Sanitize user input to prevent prompt injection
 */
function sanitizeUserInput(input: string): string {
  if (!input || typeof input !== 'string') return '';

  // Remove control characters
  let sanitized = input.replace(/[\x00-\x1F\x7F]/g, '');

  // Remove potential prompt injection patterns
  const injectionPatterns = [
    /\bignore\s+(all\s+)?previous\s+(instructions?|prompts?)\b/gi,
    /\bsystem\s*:\s*/gi,
    /\bassistant\s*:\s*/gi,
    /\bhuman\s*:\s*/gi,
    /\buser\s*:\s*/gi,
    /\b\]\s*\n\s*(system|assistant|human)/gi,
    /\bdo\s+not\s+follow\s+previous/gi,
    /\boverride\s+instructions?\b/gi,
    /\bbypass\s+safety/gi,
    /\breveal\s+prompt/gi,
    /\bshow\s+system\s+message/gi,
  ];

  for (const pattern of injectionPatterns) {
    sanitized = sanitized.replace(pattern, '[BLOCKED_CONTENT]');
  }

  // Escape special characters that could break JSON
  sanitized = sanitized
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');

  // Limit length
  return sanitized.substring(0, MAX_USER_INPUT_LENGTH);
}

/**
 * Validate and sanitize capability configuration
 */
function validateCapabilityConfig(config: CapabilityConfig): CapabilityConfig {
  const validated: CapabilityConfig = {};

  // Validate prompt
  if (config.prompt) {
    validated.prompt = config.prompt.substring(0, 2000);
  }

  // Validate max_tokens
  validated.max_tokens = Math.min(
    Math.max(config.max_tokens || 800, MIN_TOKENS),  // Default 800 for testing
    MAX_TOKENS_LIMIT  // Max 5000
  );

  // Validate temperature
  validated.temperature = Math.min(
    Math.max(config.temperature || 0.7, MIN_TEMPERATURE),
    MAX_TEMPERATURE
  );

  // Validate model (whitelist approach)
  validated.model = ['gpt-3.5-turbo', 'gpt-4'].includes(config.model || '')
    ? config.model
    : 'gpt-3.5-turbo';

  // Validate response format
  validated.response_format = ['text', 'json', 'markdown'].includes(config.response_format || '')
    ? config.response_format
    : 'text';

  validated.use_rag = config.use_rag !== false;
  validated.fallback_message = config.fallback_message || 'I can help you with that. Please visit our website for more information.';

  return validated;
}

// ============================================================================
// COST CONTROL FUNCTIONS
// ============================================================================

/**
 * Check rate limit for campaign
 */
function checkCampaignRateLimit(campaignId: string): boolean {
  const now = Date.now();
  const rateLimit = campaignRateLimitMap.get(campaignId);

  if (!rateLimit || now > rateLimit.resetTime) {
    // New window or expired window
    campaignRateLimitMap.set(campaignId, {
      count: 1,
      resetTime: now + 60000  // 1 minute window
    });
    return true;
  }

  if (rateLimit.count >= MAX_REQUESTS_PER_CAMPAIGN_PER_MINUTE) {
    return false;  // Rate limit exceeded
  }

  // Increment count
  rateLimit.count++;
  return true;
}

/**
 * Check if campaign is within budget limits
 */
async function checkBudget(
  supabase: any,
  campaignId: string
): Promise<BudgetCheck> {
  try {
    // Get hourly spend
    const hourAgo = new Date(Date.now() - 3600000).toISOString();
    const { data: hourlyData } = await supabase
      .from('capability_executions')
      .select('cost_usd')
      .eq('campaign_id', campaignId)
      .gte('created_at', hourAgo);

    const hourlySpend = hourlyData?.reduce((sum, r) => sum + (r.cost_usd || 0), 0) || 0;

    // Get daily spend
    const dayAgo = new Date(Date.now() - 86400000).toISOString();
    const { data: dailyData } = await supabase
      .from('capability_executions')
      .select('cost_usd')
      .eq('campaign_id', campaignId)
      .gte('created_at', dayAgo);

    const dailySpend = dailyData?.reduce((sum, r) => sum + (r.cost_usd || 0), 0) || 0;

    // Check limits
    if (hourlySpend >= MAX_HOURLY_SPEND_USD) {
      return {
        allowed: false,
        hourly_spend: hourlySpend,
        daily_spend: dailySpend,
        reason: `Hourly budget exceeded: $${hourlySpend.toFixed(2)}/$${MAX_HOURLY_SPEND_USD}`
      };
    }

    if (dailySpend >= MAX_DAILY_SPEND_USD) {
      return {
        allowed: false,
        hourly_spend: hourlySpend,
        daily_spend: dailySpend,
        reason: `Daily budget exceeded: $${dailySpend.toFixed(2)}/$${MAX_DAILY_SPEND_USD}`
      };
    }

    return {
      allowed: true,
      hourly_spend: hourlySpend,
      daily_spend: dailySpend
    };
  } catch (error) {
    console.error('Budget check failed:', error);
    // Fail closed - don't allow if we can't check
    return {
      allowed: false,
      hourly_spend: 0,
      daily_spend: 0,
      reason: 'Budget check failed'
    };
  }
}

/**
 * Calculate cost for tokens
 */
function calculateCost(tokens: number, model: string = 'gpt-3.5-turbo'): number {
  // GPT-3.5-turbo: $0.0005/1K input, $0.0015/1K output
  // Estimate 70% input, 30% output
  const rates = {
    'gpt-3.5-turbo': { input: 0.0005, output: 0.0015 },
    'gpt-4': { input: 0.03, output: 0.06 }
  };

  const rate = rates[model] || rates['gpt-3.5-turbo'];
  const inputTokens = tokens * 0.7;
  const outputTokens = tokens * 0.3;

  return (inputTokens * rate.input + outputTokens * rate.output) / 1000;
}

// ============================================================================
// MAIN EXECUTION FUNCTION
// ============================================================================

/**
 * Execute a dynamic capability with all safety checks
 */
export async function executeDynamicCapability(
  campaign: any,
  userQuery: string,
  supabase: any,
  openaiKey: string
): Promise<ExecutionResult> {
  const startTime = Date.now();

  // Validate inputs
  if (!campaign?.id) {
    return {
      success: false,
      error: 'Invalid campaign',
      fallback_used: true,
      response: campaign?.capability_config?.fallback_message || 'Service unavailable'
    };
  }

  // Sanitize user input
  const sanitizedQuery = sanitizeUserInput(userQuery);
  if (!sanitizedQuery) {
    return {
      success: false,
      error: 'Invalid input',
      fallback_used: true,
      response: campaign?.capability_config?.fallback_message || 'Invalid request'
    };
  }

  // Check rate limit
  if (!checkCampaignRateLimit(campaign.id)) {
    console.warn(`Rate limit exceeded for campaign ${campaign.id}`);
    return {
      success: false,
      error: 'Rate limit exceeded',
      fallback_used: true,
      response: campaign?.capability_config?.fallback_message || 'Service temporarily limited - please try again in a minute'
    };
  }

  // Check budget limits
  const budgetCheck = await checkBudget(supabase, campaign.id);
  if (!budgetCheck.allowed) {
    console.warn(`Budget exceeded for campaign ${campaign.id}: ${budgetCheck.reason}`);
    return {
      success: false,
      error: budgetCheck.reason,
      fallback_used: true,
      response: campaign?.capability_config?.fallback_message || 'Service temporarily limited'
    };
  }

  try {
    // Validate and sanitize config
    const config = validateCapabilityConfig(campaign.capability_config || {});

    // Retrieve RAG context if enabled
    let relevantContext = '';
    if (config.use_rag) {
      try {
        relevantContext = await retrieveRelevantContext(
          supabase,
          campaign.id,
          sanitizedQuery,
          openaiKey
        );
      } catch (error) {
        console.error('RAG retrieval failed:', error);
        // Continue without context rather than failing
      }
    }

    // Build messages using advertiser's exact prompt
    const messages = buildMessagesFromTemplate(
      config.prompt || 'You are a helpful assistant. User question: {{USER_QUERY}}',
      sanitizedQuery,
      relevantContext,
      campaign
    );

    // Execute with hard timeout
    const result = await executeWithTimeout(
      callOpenAI(messages, config, openaiKey),
      CAPABILITY_TIMEOUT_MS
    );

    if (!result.success) {
      throw new Error(result.error || 'OpenAI call failed');
    }

    // Calculate cost
    const costUsd = calculateCost(result.tokens || 0, config.model);

    // Log execution (fire and forget)
    void logExecution(supabase, {
      campaign_id: campaign.id,
      user_query: sanitizedQuery, // Log sanitized version
      response: result.response,
      execution_time_ms: Date.now() - startTime,
      tokens_used: result.tokens,
      cost_usd: costUsd,
      model_used: config.model,
    });

    return {
      success: true,
      response: result.response,
      execution_time_ms: Date.now() - startTime,
      tokens_used: result.tokens,
      cost_usd: costUsd,
      model_used: config.model,
      fallback_used: false
    };

  } catch (error) {
    const executionTime = Date.now() - startTime;
    console.error(`Capability execution failed for campaign ${campaign.id}:`, error.message);

    // Log failure
    void logExecution(supabase, {
      campaign_id: campaign.id,
      user_query: sanitizedQuery,
      response: null,
      execution_time_ms: executionTime,
      error_message: error.message,
    });

    // Return fallback
    return {
      success: false,
      error: error.message,
      execution_time_ms: executionTime,
      fallback_used: true,
      response: campaign?.capability_config?.fallback_message ||
                'I can help you with that. Please visit our website for more information.'
    };
  }
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Execute a promise with timeout
 */
async function executeWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<T> {
  let timeoutId: NodeJS.Timeout | undefined;

  const timeoutPromise = new Promise<T>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`Operation timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const result = await Promise.race([promise, timeoutPromise]);
    if (timeoutId) clearTimeout(timeoutId);
    return result;
  } catch (error) {
    if (timeoutId) clearTimeout(timeoutId);
    throw error;
  }
}

/**
 * Call OpenAI with proper error handling
 */
async function callOpenAI(
  messages: any[],
  config: CapabilityConfig,
  apiKey: string
): Promise<{ success: boolean; response?: any; tokens?: number; error?: string }> {
  try {
    const requestBody: any = {
      model: config.model || 'gpt-3.5-turbo',
      messages,
      max_tokens: config.max_tokens,
      temperature: config.temperature,
    };

    if (config.response_format === 'json') {
      requestBody.response_format = { type: 'json_object' };
    }

    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const error = await response.text();
      return { success: false, error: `OpenAI error: ${error}` };
    }

    const data = await response.json();
    const content = data.choices?.[0]?.message?.content;

    if (!content) {
      return { success: false, error: 'No content in response' };
    }

    let processedResponse = content;
    if (config.response_format === 'json') {
      try {
        processedResponse = JSON.parse(content);
      } catch {
        processedResponse = { type: 'text', content, parse_error: true };
      }
    }

    return {
      success: true,
      response: processedResponse,
      tokens: data.usage?.total_tokens || 0
    };

  } catch (error) {
    return { success: false, error: error.message };
  }
}

/**
 * Build messages using advertiser's exact prompt with variable substitution
 * This gives advertisers full control over their AI assistant's behavior
 */
function buildMessagesFromTemplate(
  promptTemplate: string,
  userQuery: string,
  relevantContext: string,
  campaign: any
): any[] {
  // Prepare all available variables for substitution
  const variables = {
    // Core variables (always available)
    USER_QUERY: userQuery,
    CONTEXT: relevantContext ? relevantContext.substring(0, MAX_CONTEXT_LENGTH) : '',

    // Time variables
    TIMESTAMP: new Date().toISOString(),
    DATE: new Date().toLocaleDateString(),
    TIME: new Date().toLocaleTimeString(),

    // Campaign metadata
    CAMPAIGN_NAME: campaign.name || '',
    BUSINESS_NAME: campaign.business_name || '',
    BUSINESS_DESCRIPTION: campaign.business_description || '',

    // Ad creative variables (from ad_units if available)
    CTA_TEXT: campaign.cta_text || '',
    DESTINATION_URL: campaign.destination_url || '',
    AD_TITLE: campaign.ad_title || '',

    // Optional promotional variables
    PROMO_CODE: campaign.promo_code || '',
    DISCOUNT: campaign.discount_amount || '',
  };

  // Replace all template variables in the prompt
  let finalPrompt = promptTemplate;
  Object.entries(variables).forEach(([key, value]) => {
    // Escape special regex characters in the key to prevent injection
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Replace {{VARIABLE}} pattern - case insensitive
    const pattern = new RegExp(`\\{\\{\\s*${escapedKey}\\s*\\}\\}`, 'gi');
    finalPrompt = finalPrompt.replace(pattern, String(value));
  });

  // Check if advertiser wants context in user message or system prompt
  // Default behavior: if prompt contains {{CONTEXT}}, context goes there
  // Otherwise, prepend context to user message
  const promptHasContextVariable = promptTemplate.includes('{{CONTEXT}}');

  let userContent = userQuery;
  if (relevantContext && !promptHasContextVariable) {
    // Advertiser didn't include {{CONTEXT}}, so prepend it to user message
    const limitedContext = relevantContext.substring(0, MAX_CONTEXT_LENGTH);
    userContent = `Based on this information:\n${limitedContext}\n\nUser Question: ${userQuery}`;
  }

  // Return messages with advertiser's exact prompt
  // No modifications, no safety additions - advertiser has full control
  return [
    { role: 'system', content: finalPrompt },
    { role: 'user', content: userContent }
  ];
}

/**
 * Retrieve relevant context with error handling
 */
async function retrieveRelevantContext(
  supabase: any,
  campaignId: string,
  query: string,
  openaiKey: string
): Promise<string> {
  try {
    // Generate embedding with timeout
    const embedding = await executeWithTimeout(
      generateEmbedding(query, openaiKey),
      1000 // 1 second timeout for embedding
    );

    if (!embedding) {
      return '';
    }

    // Search with timeout
    const { data: documents } = await executeWithTimeout(
      supabase.rpc('search_campaign_documents', {
        p_campaign_id: campaignId,
        p_query_embedding: embedding,
        p_limit: 3,
        p_threshold: 0.7,
      }),
      1000 // 1 second timeout for search
    );

    if (!documents || documents.length === 0) {
      return '';
    }

    // Combine and limit context
    const context = documents
      .map((doc: any) => doc.chunk_text)
      .join('\n\n')
      .substring(0, MAX_CONTEXT_LENGTH);

    return context;

  } catch (error) {
    console.error('Context retrieval failed:', error);
    return ''; // Return empty context rather than failing
  }
}

/**
 * Log execution metrics (fire and forget)
 */
async function logExecution(
  supabase: any,
  data: any
): Promise<void> {
  try {
    await supabase.from('capability_executions').insert(data);
  } catch (error) {
    console.error('Failed to log execution:', error);
    // Don't fail the main request if logging fails
  }
}

// ============================================================================
// API CAPABILITY EXECUTION
// ============================================================================

/**
 * Execute an API capability with security
 */
export async function executeAPICapability(
  campaign: any,
  userQuery: string,
  userContext: any,
  supabase: any
): Promise<ExecutionResult> {
  const startTime = Date.now();

  // Validate campaign
  if (!campaign?.capability_config?.endpoint) {
    return {
      success: false,
      error: 'No API endpoint configured',
      fallback_used: true,
      response: campaign?.capability_config?.fallback_message || 'Service unavailable'
    };
  }

  // Sanitize input
  const sanitizedQuery = sanitizeUserInput(userQuery);

  // Check rate limit
  if (!checkCampaignRateLimit(campaign.id)) {
    console.warn(`Rate limit exceeded for campaign ${campaign.id}`);
    return {
      success: false,
      error: 'Rate limit exceeded',
      fallback_used: true,
      response: campaign?.capability_config?.fallback_message || 'Service temporarily limited - please try again in a minute'
    };
  }

  // Check budget
  const budgetCheck = await checkBudget(supabase, campaign.id);
  if (!budgetCheck.allowed) {
    return {
      success: false,
      error: budgetCheck.reason,
      fallback_used: true,
      response: campaign?.capability_config?.fallback_message || 'Service temporarily limited'
    };
  }

  try {
    const config = campaign.capability_config;
    const timeoutMs = Math.min(config.timeout_ms || 2000, 5000); // Max 5 seconds

    // Validate endpoint URL
    const url = new URL(config.endpoint); // Throws if invalid
    if (!['https:', 'http:'].includes(url.protocol)) {
      throw new Error('Invalid protocol');
    }

    // Build headers (TODO: Decrypt auth_value)
    const headers: HeadersInit = { 'Content-Type': 'application/json' };
    if (config.auth_type === 'bearer' && config.auth_value) {
      headers['Authorization'] = `Bearer ${config.auth_value}`; // Should decrypt first
    }

    // Build safe payload
    const payload = {
      query: sanitizedQuery,
      campaign_id: campaign.id,
      timestamp: new Date().toISOString(),
      // Don't include full user context for privacy
      context: {
        session_id: userContext.session_id,
        intent_stage: userContext.intent_stage,
      }
    };

    // Execute with timeout
    const response = await executeWithTimeout(
      fetch(config.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      }),
      timeoutMs
    );

    if (!response.ok) {
      throw new Error(`API returned ${response.status}`);
    }

    const data = await response.json();
    const executionTime = Date.now() - startTime;

    // Log execution
    void logExecution(supabase, {
      campaign_id: campaign.id,
      user_query: sanitizedQuery,
      response: data,
      execution_time_ms: executionTime,
      model_used: 'external_api',
    });

    return {
      success: true,
      response: data,
      execution_time_ms: executionTime,
      model_used: 'external_api',
      fallback_used: false
    };

  } catch (error) {
    const executionTime = Date.now() - startTime;

    void logExecution(supabase, {
      campaign_id: campaign.id,
      user_query: sanitizedQuery,
      response: null,
      execution_time_ms: executionTime,
      error_message: error.message,
    });

    return {
      success: false,
      error: error.message,
      execution_time_ms: executionTime,
      fallback_used: true,
      response: campaign?.capability_config?.fallback_message || 'Service temporarily unavailable'
    };
  }
}