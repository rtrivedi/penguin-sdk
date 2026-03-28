/**
 * AttentionMarket API - POST /v1/event
 *
 * Tracks ad events (impressions, clicks, conversions, etc.) to YOUR database.
 * This is called by developers using @the_ro_show/agent-ads-sdk
 *
 * Deploy: supabase functions deploy event
 * Call: POST https://peruwnbrqkvmrldhpoom.supabase.co/functions/v1/event
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { validateAPIKey, createAuthErrorResponse } from '../_shared/auth.ts';
import { checkRateLimit, RateLimits } from '../_shared/rate-limit.ts';
// CORS headers
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-am-api-key'
};
serve(async (req)=>{
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    // Validate API key
    const authResult = await validateAPIKey(req);
    if (!authResult.authenticated) {
      return createAuthErrorResponse(authResult, corsHeaders);
    }
    // Initialize Supabase client
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const supabase = createClient(supabaseUrl, supabaseKey);
    // Rate limit check
    const rateLimitResponse = await checkRateLimit(req, RateLimits.EVENT, supabase);
    if (rateLimitResponse) return rateLimitResponse;
    // Parse request
    const eventData = await req.json();
    const { event_id, occurred_at, agent_id, request_id, decision_id, unit_id, event_type, tracking_token, metadata } = eventData;
    // Validate required fields
    if (!event_id || !occurred_at || !agent_id || !unit_id || !event_type) {
      return new Response(JSON.stringify({
        error: 'Missing required fields'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Get ad unit to extract campaign_id, advertiser_id, and campaign bid_cpc
    const { data: adUnit, error: adError } = await supabase.from('ad_units').select('campaign_id, campaigns!inner(bid_cpc, advertiser_id)').eq('id', unit_id).single();
    if (adError) {
      console.error('Error fetching ad unit:', adError);
    }
    // SECURITY: Validate event_type (prevent arbitrary types)
    const validEventTypes = [
      'impression',
      'click',
      'conversion',
      'ad_shown',
      'ad_dismissed',
      'agent_call'
    ];
    if (!validEventTypes.includes(event_type)) {
      return new Response(JSON.stringify({
        error: 'Invalid event_type',
        valid_types: validEventTypes
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // For CLICK events, charge FIRST before inserting event (atomic charge has built-in idempotency)
    // For other events, insert first for standard idempotency
    let chargeSuccessful = false;
    let chargeWasIdempotent = false;
    let earningId = null;
    // CLICK EVENTS: Charge FIRST, then insert event
    if (event_type === 'click') {
      // Atomically charge BOTH campaign budget AND wallet (critical path)
      if (adUnit?.campaign_id && adUnit?.campaigns?.advertiser_id && adUnit?.campaigns?.bid_cpc != null) {
        const bidAmount = Number(adUnit.campaigns.bid_cpc);
        if (isNaN(bidAmount) || bidAmount < 0) {
          console.error('Invalid bid_cpc:', adUnit.campaigns.bid_cpc);
          return new Response(JSON.stringify({
            error: 'Invalid campaign pricing'
          }), {
            status: 500,
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/json'
            }
          });
        }
        // Only charge if CPC > 0 (skip for free campaigns)
        if (bidAmount > 0) {
          const { data: chargeResult, error: budgetError } = await supabase.rpc('charge_click_atomic', {
            p_campaign_id: adUnit.campaign_id,
            p_advertiser_id: adUnit.campaigns.advertiser_id,
            p_amount: bidAmount,
            p_event_id: event_id
          }).single();
          if (budgetError || !chargeResult) {
            console.error('CRITICAL: Failed to charge click atomically:', budgetError);
            return new Response(JSON.stringify({
              error: 'Failed to process click',
              message: 'Budget tracking failed. Please retry.',
              request_id: event_id
            }), {
              status: 500,
              headers: {
                ...corsHeaders,
                'Content-Type': 'application/json'
              }
            });
          }
          // Check charge result
          if (chargeResult.error_code === 'already_processed') {
            // Idempotent request - event already processed
            chargeWasIdempotent = true;
            console.log('Idempotent click request:', event_id);
          } else if (!chargeResult.success) {
            // Charge failed (insufficient funds, etc.)
            const errorCode = chargeResult.error_code;
            let errorMessage = 'Budget tracking failed.';
            if (errorCode === 'insufficient_wallet_balance') {
              errorMessage = 'Insufficient advertiser wallet balance.';
            } else if (errorCode === 'insufficient_campaign_budget') {
              errorMessage = 'Campaign budget exhausted.';
            }
            console.error('Charge failed:', errorCode);
            return new Response(JSON.stringify({
              error: 'Failed to process click',
              message: errorMessage,
              error_code: errorCode,
              request_id: event_id
            }), {
              status: 500,
              headers: {
                ...corsHeaders,
                'Content-Type': 'application/json'
              }
            });
          } else {
            // Charge successful
            chargeSuccessful = true;
            console.log('Click charged atomically:', {
              campaign_id: adUnit.campaign_id,
              amount: bidAmount,
              campaign_remaining: chargeResult.campaign_balance_remaining,
              wallet_remaining: chargeResult.wallet_balance_remaining
            });
            // CREATE DEVELOPER EARNINGS (70% revenue share)
            // Get developer_id from agent_id
            const { data: developer, error: devError } = await supabase.from('developers').select('id, revenue_share_pct').eq('agent_id', agent_id).single();
            if (!devError && developer) {
              const revenueSharePct = developer.revenue_share_pct || 70.0;
              const platformFeePct = 100.0 - revenueSharePct;
              const platformFee = bidAmount * platformFeePct / 100.0;
              const netAmount = bidAmount * revenueSharePct / 100.0;
              // Insert earnings record
              const { data: earningRecord, error: earningError } = await supabase.from('earnings').insert({
                developer_id: developer.id,
                agent_id: agent_id,
                campaign_id: adUnit.campaign_id,
                advertiser_id: adUnit.campaigns.advertiser_id,
                event_id: event_id,
                gross_amount: bidAmount,
                platform_fee: platformFee,
                net_amount: netAmount,
                revenue_share_pct: revenueSharePct,
                status: 'pending',
                occurred_at: occurred_at
              }).select('id').single();
              if (!earningError && earningRecord) {
                // Store earning_id to link to event
                earningId = earningRecord.id;
                // Increment developer's pending earnings
                await supabase.rpc('increment_developer_earnings', {
                  p_developer_id: developer.id,
                  p_amount: netAmount
                });
                console.log('Developer earnings created:', {
                  developer_id: developer.id,
                  earning_id: earningRecord.id,
                  gross: bidAmount,
                  net: netAmount,
                  share_pct: revenueSharePct
                });
              } else {
                console.error('Failed to create earnings record:', earningError);
              }
            } else {
              console.error('Failed to find developer for agent_id:', agent_id, devError);
            }
          }
        }
      }
    }
    // Insert event record (for click events, only if charge was successful OR idempotent)
    if (event_type !== 'click' || chargeSuccessful || chargeWasIdempotent) {
      const { error: insertError } = await supabase.from('events').insert({
        event_id,
        event_type,
        occurred_at,
        agent_id,
        request_id,
        decision_id,
        ad_unit_id: unit_id,
        campaign_id: adUnit?.campaign_id,
        tracking_token,
        metadata,
        earning_id: earningId
      });
      if (insertError) {
        // For non-click events, check idempotency
        if (insertError.code === '23505') {
          console.log('Duplicate event_id (idempotent request):', event_id);
          return new Response(JSON.stringify({
            accepted: true,
            idempotent: true
          }), {
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/json'
            }
          });
        }
        console.error('Error inserting event:', insertError);
        throw insertError;
      }
    }
    // Update ad unit counters (denormalized for performance)
    if (event_type === 'impression') {
      const { error: updateError } = await supabase.rpc('increment_impressions', {
        unit_uuid: unit_id
      });
      if (updateError) console.error('Error incrementing impressions:', updateError);
    } else if (event_type === 'click') {
      const { error: updateError } = await supabase.rpc('increment_clicks', {
        unit_uuid: unit_id
      });
      if (updateError) console.error('Error incrementing clicks:', updateError);
    } else if (event_type === 'conversion') {
      const { error: updateError } = await supabase.rpc('increment_conversions', {
        unit_uuid: unit_id
      });
      if (updateError) console.error('Error incrementing conversions:', updateError);
    }
    // Return success
    return new Response(JSON.stringify({
      accepted: true
    }), {
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in event function:', error);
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
