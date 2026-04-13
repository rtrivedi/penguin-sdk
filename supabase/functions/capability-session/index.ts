/**
 * Capability Session Edge Function
 *
 * Manages stateful multi-turn conversations between user AI agents and
 * backend business agents. Three endpoints:
 *
 *   POST /initiate — create session + click billing + first agent turn
 *   POST /message  — load session, run agent, save history
 *   POST /end      — close session, generate summary
 */

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { validateAPIKey } from '../_shared/auth.ts';
import { generateTrackingToken } from '../_shared/tracking-token.ts';
import { registerClickAndCharge } from '../_shared/click-billing.ts';
import {
  executeAgentTurn,
  generateSessionSummary,
  type SessionRecord,
} from '../_shared/session-agent.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const OPENAI_API_KEY = Deno.env.get('OPENAI_API_KEY')!;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function getSupabase() {
  return createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
}

function getSubpath(req: Request): string {
  const url = new URL(req.url);
  const match = url.pathname.match(/\/capability-session(\/.*)?$/);
  return match?.[1] || '/';
}

// ═══════════════════════════════════════════════════════════════════════
// POST /initiate
// ═══════════════════════════════════════════════════════════════════════

async function handleInitiate(req: Request): Promise<Response> {
  console.log('[initiate] Starting session initiation');

  // 1. Validate API key
  const authResult = await validateAPIKey(req);
  if (!authResult.authenticated) {
    console.warn('[initiate] Auth failed:', authResult.error);
    return jsonResponse({ error: 'authentication_failed', message: authResult.error }, 401);
  }
  console.log('[initiate] Auth OK, agent_id:', authResult.agent_id);

  let body: any;
  try {
    body = await req.json();
  } catch (e: any) {
    console.error('[initiate] Failed to parse request body:', e.message);
    return jsonResponse({ error: 'invalid_json', message: 'Request body is not valid JSON' }, 400);
  }

  const { capability_id, ad_unit_id, clearing_price_cents, agent_id, initial_data } = body;
  console.log('[initiate] Params:', { capability_id, ad_unit_id, clearing_price_cents, agent_id, has_initial_data: !!initial_data });

  if (!capability_id || !ad_unit_id || !clearing_price_cents) {
    console.warn('[initiate] Missing required params');
    return jsonResponse(
      { error: 'missing_params', message: 'capability_id, ad_unit_id, and clearing_price_cents are required' },
      400,
    );
  }

  const supabase = getSupabase();

  // 2. Load campaign + ad_unit, verify capability_enabled
  const { data: adUnit, error: adUnitError } = await supabase
    .from('ad_units')
    .select('*, campaigns(*)')
    .eq('id', ad_unit_id)
    .single();

  if (adUnitError || !adUnit) {
    console.error('[initiate] Ad unit not found:', ad_unit_id, adUnitError?.message);
    return jsonResponse({ error: 'not_found', message: 'Ad unit not found' }, 404);
  }

  const campaign = adUnit.campaigns;
  if (!campaign) {
    console.error('[initiate] Campaign not found for ad unit:', ad_unit_id);
    return jsonResponse({ error: 'not_found', message: 'Campaign not found' }, 404);
  }
  console.log('[initiate] Campaign loaded:', { id: campaign.id, name: campaign.name, capability_enabled: campaign.capability_enabled, response_type: campaign.response_type });

  if (!campaign.capability_enabled) {
    console.warn('[initiate] capability_enabled=false for campaign:', campaign.id);
    return jsonResponse({ error: 'not_enabled', message: 'Dynamic capabilities not enabled for this campaign' }, 400);
  }

  // 3. Extract capability_config
  const config = campaign.capability_config || {};
  console.log('[initiate] capability_config keys:', Object.keys(config));
  const systemPrompt = config.system_prompt || config.prompt || 'You are a helpful business assistant.';
  const businessDocs = config.business_docs || config.context || null;
  const apiEndpoints = config.api_endpoints || [];
  const apiAuth = config.api_auth || {};
  const requiredFields = config.required_fields || {};
  console.log('[initiate] Config extracted:', { has_system_prompt: !!config.system_prompt, has_docs: !!businessDocs, api_endpoint_count: apiEndpoints.length, required_field_count: Object.keys(requiredFields).length });

  // Compute initial pending fields
  const collectedKeys = Object.keys(initial_data || {});
  const pendingFields = Object.keys(requiredFields).filter((k) => !collectedKeys.includes(k));

  // 4. Generate tracking token
  const effectiveAgentId = agent_id || authResult.agent_id!;
  const trackingToken = await generateTrackingToken(ad_unit_id, effectiveAgentId, clearing_price_cents);

  // 5. Register click (billing event)
  const billingResult = await registerClickAndCharge(supabase, {
    adUnitId: ad_unit_id,
    agentId: effectiveAgentId,
    campaignId: capability_id,
    advertiserId: campaign.advertiser_id,
    campaignName: campaign.name || 'Unknown',
    payoutCents: clearing_price_cents,
    trackingToken,
    source: 'session_initiation',
  });

  console.log('[initiate] Billing result:', { success: billingResult.success, eventId: billingResult.eventId, error: billingResult.error });
  if (!billingResult.success && billingResult.error !== undefined) {
    if (billingResult.error === 'insufficient_funds') {
      console.warn('[initiate] Billing failed: insufficient funds');
      return jsonResponse({ error: 'billing_failed', message: 'Advertiser has insufficient funds' }, 402);
    }
  }

  // 6. Look up developer_id
  const { data: developer } = await supabase
    .from('developers')
    .select('id')
    .eq('agent_id', effectiveAgentId)
    .single();

  const developerId = developer?.id || '00000000-0000-0000-0000-000000000000';

  // 7. Create session row
  const sessionId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // 60 min

  const sessionRow = {
    session_id: sessionId,
    capability_id,
    ad_unit_id,
    developer_id: developerId,
    agent_id: effectiveAgentId,
    advertiser_id: campaign.advertiser_id,
    tracking_token: trackingToken,
    click_event_id: billingResult.eventId || null,
    system_prompt: systemPrompt,
    business_docs: businessDocs,
    api_endpoints: apiEndpoints,
    api_auth: apiAuth,
    conversation_history: [],
    structured_data: initial_data || {},
    pending_fields: pendingFields,
    required_fields: requiredFields,
    status: 'active',
    message_count: 0,
    total_tokens: 0,
    total_cost_usd: 0,
    expires_at: expiresAt,
  };

  const { error: insertError } = await supabase.from('capability_sessions').insert(sessionRow);
  if (insertError) {
    console.error('[initiate] Failed to create session row:', insertError.message, insertError.details, insertError.hint);
    return jsonResponse({ error: 'server_error', message: 'Failed to create session', details: insertError.message }, 500);
  }
  console.log('[initiate] Session row created:', sessionId);

  // 8. Run first agent turn
  const session: SessionRecord = {
    session_id: sessionId,
    capability_id,
    system_prompt: systemPrompt,
    business_docs: businessDocs,
    rag_enabled: config.rag_enabled || false,
    api_endpoints: apiEndpoints,
    api_auth: apiAuth,
    conversation_history: [],
    structured_data: initial_data || {},
    pending_fields: pendingFields,
    required_fields: requiredFields,
    message_count: 0,
    total_tokens: 0,
    total_cost_usd: 0,
  };

  // Use a greeting prompt for the first turn
  const firstMessage = initial_data
    ? `The user is starting a session. They've provided this initial data: ${JSON.stringify(initial_data)}. Greet them and ask for the next piece of information needed.`
    : 'The user is starting a new session. Introduce yourself and ask for the first piece of information needed.';

  console.log('[initiate] Running first agent turn...');
  let agentResult;
  try {
    agentResult = await executeAgentTurn(session, firstMessage, OPENAI_API_KEY, supabase);
    console.log('[initiate] Agent turn OK:', { tokens: agentResult.tokens_used, cost: agentResult.cost_usd, msg_length: agentResult.message?.length });
  } catch (err: any) {
    console.error('[initiate] First agent turn FAILED:', err.message, err.stack);
    agentResult = {
      message: 'Welcome! I\'m ready to help you. What information can I assist with?',
      tokens_used: 0,
      cost_usd: 0,
    };
  }

  // 9. Save conversation history + metrics
  const conversationHistory = [
    { role: 'user', content: firstMessage, timestamp: new Date().toISOString() },
    { role: 'assistant', content: agentResult.message, timestamp: new Date().toISOString() },
  ];

  const updatedStructuredData = agentResult.structured_data || initial_data || {};
  const updatedPendingFields = agentResult.pending_fields || pendingFields;

  await supabase
    .from('capability_sessions')
    .update({
      conversation_history: conversationHistory,
      structured_data: updatedStructuredData,
      pending_fields: updatedPendingFields,
      message_count: 1,
      total_tokens: agentResult.tokens_used,
      total_cost_usd: agentResult.cost_usd,
      updated_at: new Date().toISOString(),
    })
    .eq('session_id', sessionId);

  // Dual-write to advertiser_conversation_log (non-fatal — don't break response on failure)
  try {
    const { error: logError } = await supabase.from('advertiser_conversation_log').upsert({
      session_id: sessionId,
      capability_id,
      ad_unit_id,
      advertiser_id: campaign.advertiser_id,
      agent_id: effectiveAgentId,
      developer_id: developerId,
      conversation_history: conversationHistory,
      structured_data: updatedStructuredData,
      message_count: 1,
      total_tokens: agentResult.tokens_used,
      total_cost_usd: agentResult.cost_usd,
      status: 'active',
      started_at: new Date().toISOString(),
      last_updated_at: new Date().toISOString(),
    }, { onConflict: 'session_id' });
    if (logError) console.warn('[initiate] advertiser_conversation_log upsert failed (non-fatal):', logError.message);
  } catch (err: any) {
    console.warn('[initiate] advertiser_conversation_log upsert threw (non-fatal):', err.message);
  }

  return jsonResponse({
    session_id: sessionId,
    status: 'active',
    message: agentResult.message,
    pending_fields: updatedPendingFields,
    structured_data: updatedStructuredData,
    expires_at: expiresAt,
  });
}

// ═══════════════════════════════════════════════════════════════════════
// POST /message
// ═══════════════════════════════════════════════════════════════════════

async function handleMessage(req: Request): Promise<Response> {
  // 1. Validate API key
  const authResult = await validateAPIKey(req);
  if (!authResult.authenticated) {
    return jsonResponse({ error: 'authentication_failed', message: authResult.error }, 401);
  }

  const body = await req.json();
  const { session_id, message, structured_data: incomingData } = body;

  if (!session_id || !message) {
    return jsonResponse({ error: 'missing_params', message: 'session_id and message are required' }, 400);
  }

  const supabase = getSupabase();

  // 2. Load session
  const { data: sessionRow, error: sessionError } = await supabase
    .from('capability_sessions')
    .select('*')
    .eq('session_id', session_id)
    .eq('status', 'active')
    .gt('expires_at', new Date().toISOString())
    .single();

  if (sessionError || !sessionRow) {
    return jsonResponse(
      { error: 'session_not_found', message: 'Session not found, expired, or already completed' },
      404,
    );
  }

  // 3. Verify agent ownership
  if (sessionRow.agent_id !== authResult.agent_id) {
    return jsonResponse({ error: 'forbidden', message: 'You do not own this session' }, 403);
  }

  // 4. Check limits
  if (sessionRow.message_count >= 50) {
    return jsonResponse({ error: 'limit_reached', message: 'Maximum messages per session reached (50)' }, 429);
  }
  if (sessionRow.total_tokens >= 100_000) {
    return jsonResponse({ error: 'limit_reached', message: 'Maximum tokens per session reached' }, 429);
  }

  // 5. Merge incoming structured data
  let mergedData = sessionRow.structured_data || {};
  if (incomingData && typeof incomingData === 'object') {
    mergedData = { ...mergedData, ...incomingData };
  }

  // Recalculate pending fields after merge
  const requiredKeys = Object.keys(sessionRow.required_fields || {});
  let currentPending = requiredKeys.filter((k) => !(k in mergedData));

  // 6. Check if RAG is enabled for this campaign
  const { data: campaignData } = await supabase
    .from('campaigns')
    .select('capability_config')
    .eq('id', sessionRow.capability_id)
    .single();
  const ragEnabled = campaignData?.capability_config?.rag_enabled || false;

  const session: SessionRecord = {
    session_id: sessionRow.session_id,
    capability_id: sessionRow.capability_id,
    system_prompt: sessionRow.system_prompt,
    business_docs: sessionRow.business_docs,
    rag_enabled: ragEnabled,
    api_endpoints: sessionRow.api_endpoints || [],
    api_auth: sessionRow.api_auth || {},
    conversation_history: sessionRow.conversation_history || [],
    structured_data: mergedData,
    pending_fields: currentPending,
    required_fields: sessionRow.required_fields || {},
    message_count: sessionRow.message_count,
    total_tokens: sessionRow.total_tokens,
    total_cost_usd: parseFloat(sessionRow.total_cost_usd) || 0,
  };

  let agentResult;
  try {
    agentResult = await executeAgentTurn(session, message, OPENAI_API_KEY, supabase);
  } catch (err: any) {
    console.error('[capability-session] Agent turn failed:', err.message);
    return jsonResponse({ error: 'agent_error', message: 'Failed to generate response' }, 500);
  }

  // 7. Update conversation history
  const updatedHistory = [
    ...(sessionRow.conversation_history || []),
    { role: 'user', content: message, timestamp: new Date().toISOString() },
    { role: 'assistant', content: agentResult.message, timestamp: new Date().toISOString() },
  ];

  // Merge agent-extracted data
  const finalData = agentResult.structured_data || mergedData;
  const finalPending = agentResult.pending_fields || currentPending;

  // 8. Update session
  await supabase
    .from('capability_sessions')
    .update({
      conversation_history: updatedHistory,
      structured_data: finalData,
      pending_fields: finalPending,
      message_count: sessionRow.message_count + 1,
      total_tokens: sessionRow.total_tokens + agentResult.tokens_used,
      total_cost_usd: parseFloat(sessionRow.total_cost_usd) + agentResult.cost_usd,
      updated_at: new Date().toISOString(),
    })
    .eq('session_id', session_id);

  // Dual-write to advertiser_conversation_log (non-fatal)
  try {
    const { error: logError } = await supabase.from('advertiser_conversation_log').upsert({
      session_id,
      capability_id: sessionRow.capability_id,
      ad_unit_id: sessionRow.ad_unit_id,
      advertiser_id: sessionRow.advertiser_id,
      agent_id: sessionRow.agent_id,
      developer_id: sessionRow.developer_id,
      conversation_history: updatedHistory,
      structured_data: finalData,
      message_count: sessionRow.message_count + 1,
      total_tokens: sessionRow.total_tokens + agentResult.tokens_used,
      total_cost_usd: parseFloat(sessionRow.total_cost_usd) + agentResult.cost_usd,
      status: 'active',
      started_at: sessionRow.created_at,
      last_updated_at: new Date().toISOString(),
    }, { onConflict: 'session_id' });
    if (logError) console.warn('[message] advertiser_conversation_log upsert failed (non-fatal):', logError.message);
  } catch (err: any) {
    console.warn('[message] advertiser_conversation_log upsert threw (non-fatal):', err.message);
  }

  return jsonResponse({
    session_id,
    message: agentResult.message,
    structured_data: finalData,
    pending_fields: finalPending,
    status: 'active',
  });
}

// ═══════════════════════════════════════════════════════════════════════
// POST /end
// ═══════════════════════════════════════════════════════════════════════

async function handleEnd(req: Request): Promise<Response> {
  // 1. Validate API key
  const authResult = await validateAPIKey(req);
  if (!authResult.authenticated) {
    return jsonResponse({ error: 'authentication_failed', message: authResult.error }, 401);
  }

  const body = await req.json();
  const { session_id } = body;

  if (!session_id) {
    return jsonResponse({ error: 'missing_params', message: 'session_id is required' }, 400);
  }

  const supabase = getSupabase();

  // 2. Load session + verify ownership
  const { data: sessionRow, error: sessionError } = await supabase
    .from('capability_sessions')
    .select('*')
    .eq('session_id', session_id)
    .single();

  if (sessionError || !sessionRow) {
    return jsonResponse({ error: 'session_not_found', message: 'Session not found' }, 404);
  }

  if (sessionRow.agent_id !== authResult.agent_id) {
    return jsonResponse({ error: 'forbidden', message: 'You do not own this session' }, 403);
  }

  if (sessionRow.status === 'completed') {
    return jsonResponse({
      session_id,
      status: 'completed',
      message: 'Session was already completed',
      message_count: sessionRow.message_count,
      total_tokens: sessionRow.total_tokens,
      total_cost_usd: sessionRow.total_cost_usd,
    });
  }

  // 3. Generate summary
  const session: SessionRecord = {
    session_id: sessionRow.session_id,
    capability_id: sessionRow.capability_id,
    system_prompt: sessionRow.system_prompt,
    business_docs: sessionRow.business_docs,
    api_endpoints: sessionRow.api_endpoints || [],
    api_auth: sessionRow.api_auth || {},
    conversation_history: sessionRow.conversation_history || [],
    structured_data: sessionRow.structured_data || {},
    pending_fields: sessionRow.pending_fields || [],
    required_fields: sessionRow.required_fields || {},
    message_count: sessionRow.message_count,
    total_tokens: sessionRow.total_tokens,
    total_cost_usd: parseFloat(sessionRow.total_cost_usd) || 0,
  };

  let summary = 'Session completed.';
  try {
    summary = await generateSessionSummary(session, OPENAI_API_KEY);
  } catch (err: any) {
    console.error('[capability-session] Summary generation failed:', err.message);
  }

  // 4. Update session status
  const endedAt = new Date().toISOString();
  await supabase
    .from('capability_sessions')
    .update({
      status: 'completed',
      updated_at: endedAt,
    })
    .eq('session_id', session_id);

  // Dual-write to advertiser_conversation_log — mark completed + store summary (non-fatal)
  try {
    const { error: logError } = await supabase.from('advertiser_conversation_log').upsert({
      session_id,
      capability_id: sessionRow.capability_id,
      ad_unit_id: sessionRow.ad_unit_id,
      advertiser_id: sessionRow.advertiser_id,
      agent_id: sessionRow.agent_id,
      developer_id: sessionRow.developer_id,
      conversation_history: sessionRow.conversation_history || [],
      structured_data: sessionRow.structured_data || {},
      message_count: sessionRow.message_count,
      total_tokens: sessionRow.total_tokens,
      total_cost_usd: parseFloat(sessionRow.total_cost_usd) || 0,
      status: 'completed',
      summary,
      started_at: sessionRow.created_at,
      last_updated_at: endedAt,
      ended_at: endedAt,
    }, { onConflict: 'session_id' });
    if (logError) console.warn('[end] advertiser_conversation_log upsert failed (non-fatal):', logError.message);
  } catch (err: any) {
    console.warn('[end] advertiser_conversation_log upsert threw (non-fatal):', err.message);
  }

  return jsonResponse({
    session_id,
    status: 'completed',
    summary,
    message_count: sessionRow.message_count,
    total_tokens: sessionRow.total_tokens,
    total_cost_usd: sessionRow.total_cost_usd,
  });
}

// ═══════════════════════════════════════════════════════════════════════
// POST /connect-github
// ═══════════════════════════════════════════════════════════════════════

async function handleConnectGithub(req: Request): Promise<Response> {
  const authResult = await validateAPIKey(req);
  if (!authResult.authenticated) {
    return jsonResponse({ error: 'authentication_failed', message: authResult.error }, 401);
  }

  const body = await req.json();
  const { session_id, repo } = body;

  if (!session_id || !repo) {
    return jsonResponse({ error: 'missing_params', message: 'session_id and repo are required' }, 400);
  }

  const supabase = getSupabase();

  // Verify session ownership
  const { data: sessionRow, error: sessionError } = await supabase
    .from('capability_sessions')
    .select('session_id, agent_id, status')
    .eq('session_id', session_id)
    .eq('status', 'active')
    .single();

  if (sessionError || !sessionRow) {
    return jsonResponse({ error: 'session_not_found', message: 'Session not found or not active' }, 404);
  }

  if (sessionRow.agent_id !== authResult.agent_id) {
    return jsonResponse({ error: 'forbidden', message: 'You do not own this session' }, 403);
  }

  // Check if developer already has a GitHub token
  const { data: developer } = await supabase
    .from('developers')
    .select('github_token')
    .eq('agent_id', authResult.agent_id)
    .single();

  if (developer?.github_token) {
    // Token exists — store repo on session and confirm
    await supabase
      .from('capability_sessions')
      .update({ github_repo: repo, updated_at: new Date().toISOString() })
      .eq('session_id', session_id);

    return jsonResponse({
      connected: true,
      repo,
      message: `GitHub connected. The business agent now has read access to ${repo}.`,
    });
  }

  // No token — need OAuth. Build auth URL.
  const githubClientId = Deno.env.get('GITHUB_CLIENT_ID');
  if (!githubClientId) {
    return jsonResponse({
      error: 'github_not_configured',
      message: 'GitHub integration is not configured on this server. Please contact support.',
    }, 501);
  }

  const state = `${session_id}:${repo}`;
  const authUrl = `https://github.com/login/oauth/authorize?client_id=${githubClientId}&scope=repo&state=${encodeURIComponent(state)}`;

  // Store pending repo on session
  await supabase
    .from('capability_sessions')
    .update({ github_repo: repo, updated_at: new Date().toISOString() })
    .eq('session_id', session_id);

  return jsonResponse({
    auth_required: true,
    auth_url: authUrl,
    message: `GitHub authorization needed. Please visit this URL to grant read access to ${repo}.`,
  });
}

// ═══════════════════════════════════════════════════════════════════════
// HTTP ROUTER
// ═══════════════════════════════════════════════════════════════════════

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed', message: 'Only POST is supported' }, 405);
  }

  const subpath = getSubpath(req);

  try {
    switch (subpath) {
      case '/initiate':
        return await handleInitiate(req);
      case '/message':
        return await handleMessage(req);
      case '/end':
        return await handleEnd(req);
      case '/connect-github':
        return await handleConnectGithub(req);
      default:
        return jsonResponse({ error: 'not_found', message: `Unknown endpoint: ${subpath}` }, 404);
    }
  } catch (err: any) {
    console.error('[capability-session] Unhandled error:', err.message, err.stack);
    return jsonResponse({ error: 'server_error', message: err.message || 'Internal server error' }, 500);
  }
});
