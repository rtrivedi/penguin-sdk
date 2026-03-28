/**
 * AttentionMarket API - POST /track-call/:token
 *
 * Called by Developer A after successfully calling a specialized agent (Developer B).
 * Records the agent-to-agent call, charges Developer B's campaign budget,
 * and credits Developer A's earnings.
 *
 * Flow:
 * 1. Developer A calls /v1/decide with response_type:"agent"
 * 2. /decide returns endpoint + tracking.call_url with a signed token
 * 3. Developer A calls the specialized agent's endpoint
 * 4. Developer A POST /track-call/:token to confirm the call happened
 * 5. We charge the advertiser (bid_cpc) and credit the developer (70%)
 *
 * Deploy: supabase functions deploy track-call
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { validateTrackingToken } from '../_shared/tracking-token.ts';
import { checkRateLimit, RateLimits } from '../_shared/rate-limit.ts';
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-am-api-key'
};
serve(async (req)=>{
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    // Extract token from path: /track-call/:token
    const url = new URL(req.url);
    const pathParts = url.pathname.split('/').filter((p)=>p.length > 0);
    const token = pathParts[pathParts.length - 1];
    if (!token || token.trim() === '') {
      return new Response(JSON.stringify({
        error: 'Missing call token'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Validate signed token (same mechanism as track-click)
    let payload;
    try {
      payload = await validateTrackingToken(token);
    } catch (error) {
      console.error('[TrackCall] Token validation failed:', error.message);
      return new Response(JSON.stringify({
        error: 'Invalid or expired call token'
      }), {
        status: 401,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    const { u: unit_id, a: agent_id, p: clearingPriceCentsFromToken } = payload;
    // Initialize Supabase (needed for rate limiting and DB operations)
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !supabaseKey) {
      throw new Error('Supabase environment variables not configured');
    }
    const supabase = createClient(supabaseUrl, supabaseKey);
    // Rate limit check: use EVENT limits (2000/min), not DECIDE (1000/min).
    // track-call is a high-volume SDK callback, not an ad-serving decision.
    const rateLimitResponse = await checkRateLimit(req, RateLimits.EVENT, supabase);
    if (rateLimitResponse) return rateLimitResponse;
    // IDEMPOTENCY: Check if this token has already been used (prevent replay attacks)
    // A single call token should only ever produce one billing event
    const { data: existingEvent } = await supabase.from('events').select('event_id').eq('tracking_token', token).maybeSingle();
    if (existingEvent) {
      console.warn('[TrackCall] Token already used, returning idempotent response:', token.substring(0, 20));
      return new Response(JSON.stringify({
        status: 'recorded',
        event_id: existingEvent.event_id,
        idempotent: true
      }), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Get ad unit + campaign details
    const { data: adUnit, error: adError } = await supabase.from('ad_units').select(`
        id,
        campaign_id,
        campaigns!inner(
          id,
          advertiser_id,
          bid_cpc,
          status,
          budget_spent,
          budget
        )
      `).eq('id', unit_id).single();
    if (adError || !adUnit) {
      console.error('[TrackCall] Ad unit not found:', unit_id);
      return new Response(JSON.stringify({
        error: 'Ad unit not found'
      }), {
        status: 404,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    const campaign = Array.isArray(adUnit.campaigns) ? adUnit.campaigns[0] : adUnit.campaigns;
    if (!campaign) {
      return new Response(JSON.stringify({
        error: 'Campaign not found'
      }), {
        status: 404,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Check campaign is still active and has budget
    if (campaign.status !== 'active') {
      console.warn('[TrackCall] Campaign not active:', adUnit.campaign_id);
      return new Response(JSON.stringify({
        error: 'Campaign is no longer active'
      }), {
        status: 409,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    const budgetSpent = parseFloat(campaign.budget_spent) || 0;
    const budgetTotal = parseFloat(campaign.budget) || 0;
    if (budgetSpent >= budgetTotal && budgetTotal > 0) {
      console.warn('[TrackCall] Campaign budget exhausted:', adUnit.campaign_id);
      return new Response(JSON.stringify({
        error: 'Campaign budget exhausted'
      }), {
        status: 409,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Use clearing price from the HMAC-signed token (second-price auction result).
    // Fall back to campaign's max bid for tokens generated before auction was deployed.
    const bidAmount = clearingPriceCentsFromToken != null ? clearingPriceCentsFromToken / 100 : parseFloat(campaign.bid_cpc) || 0;
    // Parse optional metadata from request body
    let callMetadata = {};
    if (req.method === 'POST') {
      try {
        const body = await req.json();
        // Developers can pass optional context about the call
        callMetadata = {
          call_result: body.result || null,
          call_duration_ms: body.duration_ms || null,
          user_context: body.context || null
        };
      } catch  {
      // Body is optional — ignore parse errors
      }
    }
    const event_id = `evt_${crypto.randomUUID()}`;
    const occurred_at = new Date().toISOString();
    // CRITICAL: Increment campaign budget_spent FIRST (charge the advertiser)
    if (bidAmount > 0) {
      const { error: budgetError } = await supabase.rpc('increment_campaign_budget', {
        p_campaign_id: adUnit.campaign_id,
        p_amount: bidAmount,
        p_idempotency_key: token
      });
      if (budgetError) {
        console.error('[TrackCall] Failed to increment budget:', JSON.stringify(budgetError));
        return new Response(JSON.stringify({
          error: 'Service temporarily unavailable'
        }), {
          status: 503,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json'
          }
        });
      }
    }
    // Record the agent call event
    const { error: insertError } = await supabase.from('events').insert({
      event_id,
      event_type: 'agent_call',
      occurred_at,
      agent_id,
      request_id: `req_call_${crypto.randomUUID()}`,
      decision_id: null,
      ad_unit_id: unit_id,
      campaign_id: adUnit.campaign_id,
      tracking_token: token,
      metadata: {
        ...callMetadata,
        bid_amount: bidAmount,
        user_agent: req.headers.get('user-agent'),
        ip: req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip')
      }
    });
    // CRITICAL: Rollback budget if event insert fails (prevent money leak)
    if (insertError) {
      console.error('[TrackCall] Failed to insert event — rolling back budget:', JSON.stringify(insertError));
      if (bidAmount > 0) {
        // Remove idempotency claim so a retry can charge correctly
        await supabase.from('budget_charges').delete().eq('idempotency_key', token);
        const { error: rollbackError } = await supabase.rpc('decrement_campaign_budget', {
          p_campaign_id: adUnit.campaign_id,
          p_amount: bidAmount
        });
        if (rollbackError) {
          console.error('[TrackCall] CRITICAL: Budget rollback failed:', JSON.stringify(rollbackError));
        }
      }
      return new Response(JSON.stringify({
        error: 'Service temporarily unavailable'
      }), {
        status: 503,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Event inserted successfully — now persist earnings
    const developerEarnings = Math.round(bidAmount * 0.70 * 100) / 100; // rounded to cents
    const platformFee = Math.round(bidAmount * 0.30 * 100) / 100;
    // Look up developer UUID by agent_id (token payload contains agent_id string, not UUID)
    let developerUUID = null;
    if (agent_id && bidAmount > 0) {
      const { data: developer } = await supabase.from('developers').select('id').eq('agent_id', agent_id).single();
      if (developer) {
        developerUUID = developer.id;
      } else {
        console.warn('[TrackCall] Developer not found for agent_id:', agent_id);
      }
    }
    if (developerUUID && bidAmount > 0) {
      // 1. Insert earnings record
      const { error: earningsError } = await supabase.from('earnings').insert({
        event_id,
        developer_id: developerUUID,
        agent_id,
        campaign_id: adUnit.campaign_id,
        advertiser_id: campaign.advertiser_id,
        gross_amount: bidAmount,
        platform_fee: platformFee,
        net_amount: developerEarnings,
        revenue_share_pct: 70,
        status: 'pending',
        occurred_at
      });
      if (earningsError) {
        console.error('[TrackCall] Failed to insert earnings record:', JSON.stringify(earningsError));
      // Non-fatal — event already recorded and budget charged
      } else {
        // 2. Update developer pending_earnings + lifetime_earnings atomically
        const { error: devUpdateError } = await supabase.rpc('increment_developer_earnings', {
          p_developer_id: developerUUID,
          p_amount: developerEarnings
        });
        if (devUpdateError) {
          console.error('[TrackCall] Failed to update developer pending_earnings:', JSON.stringify(devUpdateError));
        // Non-fatal — earnings record exists, balance will reconcile
        }
      }
    }
    return new Response(JSON.stringify({
      status: 'recorded',
      event_id,
      // earnings_credited reflects what was actually inserted into the earnings table.
      // If developerUUID lookup failed, the earnings row was not inserted (will reconcile).
      earnings_credited: developerUUID ? developerEarnings : 0
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('[TrackCall] Unexpected error:', error.message);
    return new Response(JSON.stringify({
      error: 'Internal server error',
      message: error.message
    }), {
      status: 500,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  }
});
