/**
 * AttentionMarket API - POST /v1/campaign-logs
 *
 * Advertiser-facing endpoint for viewing search queries that surfaced their
 * campaigns and the conversation history of dynamic sessions with their
 * campaigns.
 *
 * Auth: session_token (advertiser session from advertiser-login)
 *
 * Routes (dispatched via "action" field in POST body):
 *
 *   { "action": "list_searches", "session_token": "...", "campaign_id"?: UUID,
 *     "limit"?: 50, "offset"?: 0, "start_date"?: ISO, "end_date"?: ISO }
 *   { "action": "get_search", "session_token": "...", "id": UUID }
 *   { "action": "list_sessions", "session_token": "...", "campaign_id"?: UUID,
 *     "limit"?: 50, "offset"?: 0, "start_date"?: ISO, "end_date"?: ISO }
 *   { "action": "get_session", "session_token": "...", "session_id": UUID }
 *
 * Paginated list responses:
 *   { items: [...], total: N, limit, offset, has_more: bool }
 *
 * Deploy: supabase functions deploy campaign-logs
 */

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { validateAdvertiserSession } from '../_shared/advertiser-auth.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;
const EPOCH = '1970-01-01T00:00:00Z';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function getSupabase() {
  return createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  );
}

function clampLimit(value: unknown): number {
  const n = parseInt(String(value ?? DEFAULT_LIMIT), 10);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(n, MAX_LIMIT);
}

function clampOffset(value: unknown): number {
  const n = parseInt(String(value ?? 0), 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Fetch all campaign IDs owned by the advertiser. Optionally narrow to a
 * specific campaign_id — if the advertiser doesn't own it, returns empty.
 */
async function resolveTargetCampaigns(
  supabase: ReturnType<typeof getSupabase>,
  advertiserId: string,
  requestedCampaignId: string | null,
): Promise<string[]> {
  const { data: campaigns, error } = await supabase
    .from('campaigns')
    .select('id')
    .eq('advertiser_id', advertiserId);

  if (error) {
    console.error('[campaign-logs] campaigns lookup failed:', error.message);
    return [];
  }

  const ownedIds = (campaigns || []).map((c) => c.id);

  if (requestedCampaignId) {
    return ownedIds.includes(requestedCampaignId) ? [requestedCampaignId] : [];
  }
  return ownedIds;
}

// ═══════════════════════════════════════════════════════════════════════
// Actions
// ═══════════════════════════════════════════════════════════════════════

async function listSearches(body: any, advertiserId: string): Promise<Response> {
  const supabase = getSupabase();
  const limit = clampLimit(body.limit);
  const offset = clampOffset(body.offset);

  const targetIds = await resolveTargetCampaigns(supabase, advertiserId, body.campaign_id || null);
  if (targetIds.length === 0) {
    return jsonResponse({ items: [], total: 0, limit, offset, has_more: false });
  }

  const { data, count, error } = await supabase
    .from('search_logs')
    .select(
      'id, decision_id, agent_id, source, query, user_context, result_count, top_result, matched_campaign_ids, created_at',
      { count: 'exact' },
    )
    .overlaps('matched_campaign_ids', targetIds)
    .gte('created_at', body.start_date || EPOCH)
    .lte('created_at', body.end_date || new Date().toISOString())
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) {
    console.error('[campaign-logs] search_logs query failed:', error.message);
    return jsonResponse({ error: 'query_failed', message: error.message }, 500);
  }

  const total = count ?? 0;
  return jsonResponse({
    items: data || [],
    total,
    limit,
    offset,
    has_more: offset + (data?.length || 0) < total,
  });
}

async function getSearch(body: any, advertiserId: string): Promise<Response> {
  const { id } = body;
  if (!id) return jsonResponse({ error: 'missing_params', message: 'id is required' }, 400);

  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('search_logs')
    .select('*')
    .eq('id', id)
    .single();

  if (error || !data) {
    return jsonResponse({ error: 'not_found', message: 'Search log not found' }, 404);
  }

  // Ownership check — the advertiser must own at least one campaign in matched_campaign_ids
  const ownedIds = await resolveTargetCampaigns(supabase, advertiserId, null);
  const hasOverlap = (data.matched_campaign_ids || []).some((cid: string) => ownedIds.includes(cid));
  if (!hasOverlap) {
    return jsonResponse({ error: 'forbidden', message: 'You do not have access to this search log' }, 403);
  }

  return jsonResponse({ item: data });
}

async function listSessions(body: any, advertiserId: string): Promise<Response> {
  const supabase = getSupabase();
  const limit = clampLimit(body.limit);
  const offset = clampOffset(body.offset);

  const targetIds = await resolveTargetCampaigns(supabase, advertiserId, body.campaign_id || null);
  if (targetIds.length === 0) {
    return jsonResponse({ items: [], total: 0, limit, offset, has_more: false });
  }

  const { data, count, error } = await supabase
    .from('advertiser_conversation_log')
    .select(
      'session_id, capability_id, ad_unit_id, agent_id, message_count, total_tokens, total_cost_usd, status, summary, started_at, last_updated_at, ended_at',
      { count: 'exact' },
    )
    .in('capability_id', targetIds)
    .gte('last_updated_at', body.start_date || EPOCH)
    .lte('last_updated_at', body.end_date || new Date().toISOString())
    .order('last_updated_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) {
    console.error('[campaign-logs] sessions query failed:', error.message);
    return jsonResponse({ error: 'query_failed', message: error.message }, 500);
  }

  const total = count ?? 0;
  return jsonResponse({
    items: data || [],
    total,
    limit,
    offset,
    has_more: offset + (data?.length || 0) < total,
  });
}

async function getSession(body: any, advertiserId: string): Promise<Response> {
  const { session_id } = body;
  if (!session_id) {
    return jsonResponse({ error: 'missing_params', message: 'session_id is required' }, 400);
  }

  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('advertiser_conversation_log')
    .select('*')
    .eq('session_id', session_id)
    .single();

  if (error || !data) {
    return jsonResponse({ error: 'not_found', message: 'Session not found' }, 404);
  }

  // Ownership check via advertiser_id on the row
  if (data.advertiser_id !== advertiserId) {
    return jsonResponse({ error: 'forbidden', message: 'You do not have access to this session' }, 403);
  }

  return jsonResponse({ item: data });
}

// ═══════════════════════════════════════════════════════════════════════
// Router
// ═══════════════════════════════════════════════════════════════════════

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405);
  }

  try {
    const body = await req.json();
    const { session_token, action } = body;

    if (!session_token) {
      return jsonResponse({ error: 'missing_params', message: 'session_token is required' }, 400);
    }

    const sessionResult = await validateAdvertiserSession(session_token);
    if (!sessionResult.valid || !sessionResult.advertiserId) {
      return jsonResponse({ error: 'unauthorized', message: sessionResult.error || 'Invalid session' }, 401);
    }

    const advertiserId = sessionResult.advertiserId;

    switch (action) {
      case 'list_searches':
        return await listSearches(body, advertiserId);
      case 'get_search':
        return await getSearch(body, advertiserId);
      case 'list_sessions':
        return await listSessions(body, advertiserId);
      case 'get_session':
        return await getSession(body, advertiserId);
      default:
        return jsonResponse({
          error: 'invalid_action',
          message: 'action must be one of: list_searches, get_search, list_sessions, get_session',
        }, 400);
    }
  } catch (err: any) {
    console.error('[campaign-logs] Unexpected error:', err.message);
    return jsonResponse({ error: 'internal_error', message: err.message }, 500);
  }
});
