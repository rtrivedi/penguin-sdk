/**
 * AttentionMarket API - POST /v1/rate-business
 *
 * Agents rate ad delivery quality (1-5). Ratings feed into quality scores
 * via the update-quality-scores cron. Click-gated: must have a verified
 * click before rating.
 *
 * Deploy: supabase functions deploy rate-business
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { validateAPIKey, createAuthErrorResponse } from '../_shared/auth.ts';
import { checkKeyRateLimit } from '../_shared/rate-limit.ts';
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-am-api-key'
};
const RATINGS_ENABLED = Deno.env.get('FEATURE_BUSINESS_RATINGS_ENABLED') !== 'false';
const RATING_WINDOW_HOURS = 72;
const MAX_CONTEXT_LENGTH = 500;
const RATE_LIMIT_NORMAL = {
  requests: 100,
  windowSec: 60
};
const RATE_LIMIT_INVALID = {
  requests: 10,
  windowSec: 60
};
serve(async (req)=>{
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    // Feature flag
    if (!RATINGS_ENABLED) {
      return errorResponse(503, 'service_unavailable', 'Business ratings endpoint temporarily disabled');
    }
    // Auth
    const authResult = await validateAPIKey(req);
    if (!authResult.authenticated) {
      return createAuthErrorResponse(authResult, corsHeaders);
    }
    const { agent_id: agentId } = authResult;
    // Parse body
    let body;
    try {
      body = await req.json();
    } catch  {
      return errorResponse(400, 'invalid_json', 'Request body must be valid JSON');
    }
    const { tracking_token, ad_unit_id, rating, context, idempotency_key } = body;
    // Input validation
    if (!tracking_token || typeof tracking_token !== 'string') {
      return errorResponse(400, 'missing_tracking_token', 'tracking_token is required');
    }
    if (!ad_unit_id || typeof ad_unit_id !== 'string') {
      return errorResponse(400, 'missing_ad_unit_id', 'ad_unit_id is required');
    }
    if (rating === undefined || typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5) {
      return errorResponse(400, 'invalid_rating', 'rating must be an integer between 1 and 5');
    }
    if (context !== undefined) {
      if (typeof context !== 'string') {
        return errorResponse(400, 'invalid_context', 'context must be a string');
      }
      if (context.length > MAX_CONTEXT_LENGTH) {
        return errorResponse(400, 'context_too_long', `context must be <= ${MAX_CONTEXT_LENGTH} characters`);
      }
    }
    const supabase = createClient(Deno.env.get('SUPABASE_URL'), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'));
    // Rate limit
    const rateLimitResponse = await checkKeyRateLimit(agentId, req, {
      windowMs: RATE_LIMIT_NORMAL.windowSec * 1000,
      maxRequests: RATE_LIMIT_NORMAL.requests
    }, supabase);
    if (rateLimitResponse) return rateLimitResponse;
    // Click-gate: Two-step verification.
    //
    // Step 1: Verify the tracking_token is real by finding the impression event.
    //   - tracking_token (trk_<uuid>) is a top-level column on impression events
    //   - This also gives us campaign_id and the impression timestamp
    //
    // Step 2: Verify a click occurred for this agent + campaign after the impression.
    //   - track-click writes events with event_type='click', agent_id, and
    //     campaign_id in metadata. The trk_ token is NOT stored on click events,
    //     so we correlate via agent_id + campaign_id + time window.
    //   - tracking-redirect (legacy) writes event_type='ad_click' with similar data.
    //
    // Why not query click_tracking_tokens?
    //   - That table is populated by the OLD tracking-redirect flow (?t=TOKEN).
    //   - The current decide function generates click_url pointing to track-click/{signedJWT},
    //     which does NOT write to click_tracking_tokens.
    // Step 1: Find impression by tracking_token
    const { data: impression, error: impressionError } = await supabase.from('events').select('id, agent_id, campaign_id, occurred_at, metadata').eq('tracking_token', tracking_token).eq('event_type', 'impression').maybeSingle();
    if (impressionError) throw impressionError;
    if (!impression) {
      await checkKeyRateLimit(agentId, req, {
        windowMs: RATE_LIMIT_INVALID.windowSec * 1000,
        maxRequests: RATE_LIMIT_INVALID.requests
      }, supabase);
      return errorResponse(400, 'invalid_tracking_token', 'Tracking token not found. Use the tracking_token from the ad response.');
    }
    // Verify ownership
    if (impression.agent_id !== agentId) {
      await checkKeyRateLimit(agentId, req, {
        windowMs: RATE_LIMIT_INVALID.windowSec * 1000,
        maxRequests: RATE_LIMIT_INVALID.requests
      }, supabase);
      return errorResponse(403, 'token_ownership_mismatch', 'Tracking token does not belong to your agent');
    }
    // Validate ad_unit_id matches the impression metadata
    const impressionAdUnitId = impression.metadata?.ad_unit_id;
    if (impressionAdUnitId && impressionAdUnitId !== ad_unit_id) {
      return errorResponse(400, 'ad_unit_mismatch', 'ad_unit_id does not match the ad from this tracking token');
    }
    const campaignId = impression.campaign_id;
    // Step 2: Find a click event for this agent + campaign after the impression.
    // track-click uses event_type='click' with campaign_id as a top-level column.
    // tracking-redirect uses event_type='ad_click' with campaign_id in metadata.
    // We check both patterns.
    const { data: clickEvent, error: clickError } = await supabase.from('events').select('id, occurred_at').eq('agent_id', agentId).eq('campaign_id', campaignId).in('event_type', [
      'click',
      'ad_click'
    ]).gte('occurred_at', impression.occurred_at).order('occurred_at', {
      ascending: true
    }).limit(1).maybeSingle();
    if (clickError) throw clickError;
    if (!clickEvent) {
      await checkKeyRateLimit(agentId, req, {
        windowMs: RATE_LIMIT_INVALID.windowSec * 1000,
        maxRequests: RATE_LIMIT_INVALID.requests
      }, supabase);
      return errorResponse(400, 'no_click_found', 'A verified click is required before rating. Use click_url from the ad response.');
    }
    // Time window: within 72 hours of click
    const clickDate = new Date(clickEvent.occurred_at);
    const hoursSinceClick = (Date.now() - clickDate.getTime()) / (1000 * 60 * 60);
    if (hoursSinceClick > RATING_WINDOW_HOURS) {
      return errorResponse(400, 'rating_window_expired', `Rating must be submitted within ${RATING_WINDOW_HOURS} hours of click`);
    }
    // Insert rating (unique constraint handles idempotency)
    const timeSinceClickMs = Date.now() - clickDate.getTime();
    const { data: inserted, error: insertError } = await supabase.from('business_ratings').insert({
      agent_id: agentId,
      ad_unit_id,
      campaign_id: campaignId,
      tracking_token,
      rating,
      context: context?.trim().substring(0, MAX_CONTEXT_LENGTH) || null,
      time_since_click_ms: timeSinceClickMs
    }).select('id').single();
    if (insertError) {
      if (insertError.code === '23505') {
        return errorResponse(409, 'duplicate_rating', 'Rating already submitted for this interaction');
      }
      throw insertError;
    }
    console.log(JSON.stringify({
      event: 'business_rating_received',
      agent_id: agentId,
      rating,
      ad_unit_id,
      campaign_id: campaignId
    }));
    return new Response(JSON.stringify({
      status: 'received',
      rating_id: inserted.id,
      campaign_id: campaignId
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('[rate-business] Error:', error.message);
    return new Response(JSON.stringify({
      error: {
        code: 'internal_error',
        message: 'An unexpected error occurred'
      }
    }), {
      status: 500,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  }
});
function errorResponse(status, code, message) {
  return new Response(JSON.stringify({
    error: {
      code,
      message
    }
  }), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json',
      ...status === 429 && {
        'Retry-After': '60'
      }
    }
  });
}
