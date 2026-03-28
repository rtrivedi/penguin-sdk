/**
 * Track-Click Endpoint
 *
 * Handles HMAC-signed tracking tokens in click URLs like:
 * https://peruwnbrqkvmrldhpoom.supabase.co/functions/v1/track-click/SIGNED_TOKEN
 *
 * The token contains:
 * - u: ad unit ID
 * - a: agent ID
 * - t: timestamp
 * - p: payout in cents (clearing price from second-price auction)
 *
 * This endpoint is PUBLIC - no API key required!
 * End users click these URLs in browsers, emails, SMS, etc.
 * We use SERVICE_ROLE_KEY internally to bypass RLS.
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { validateTrackingToken } from '../_shared/tracking-token.ts';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
// CORS headers - allow from anywhere
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS'
};
serve(async (req)=>{
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  // Parse JWT token from URL path
  const url = new URL(req.url);
  const pathParts = url.pathname.split('/');
  const token = pathParts[pathParts.length - 1]; // Get last part of path
  if (!token || token === 'track-click') {
    return new Response('Missing token parameter', {
      status: 400
    });
  }
  // Create Supabase client with SERVICE ROLE for writes
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  try {
    // Validate and decode the HMAC-signed tracking token
    let payload;
    let adUnitId, agentId, timestamp, payoutCents;
    try {
      payload = await validateTrackingToken(token);
      adUnitId = payload.u;
      agentId = payload.a;
      timestamp = payload.t;
      payoutCents = payload.p || 0; // Default to 0 if not present (for old tokens)
    } catch (tokenError) {
      console.error('[track-click] Token validation failed:', tokenError.message);
      // For user experience, still redirect to destination if we can decode the token
      // But DO NOT record the click (prevents fraud)
      try {
        const [encodedData] = token.split('.');
        const jsonData = atob(encodedData.replace(/-/g, '+').replace(/_/g, '/'));
        const unsafePayload = JSON.parse(jsonData);
        // Try to get destination URL for redirect
        const { data: adUnit } = await supabase.from('ad_units').select('action_url, campaigns(landing_url)').eq('id', unsafePayload.u).single();
        const destinationUrl = adUnit?.action_url || adUnit?.campaigns?.landing_url || 'https://attentionmarket.ai';
        console.warn('[track-click] Invalid token signature - redirecting without tracking');
        return Response.redirect(destinationUrl, 302);
      } catch (e) {
        console.error('[track-click] Complete token failure, redirecting to default');
        return Response.redirect('https://attentionmarket.ai', 302);
      }
    }
    // Get ad unit details for redirect URL and campaign info
    const { data: adUnit, error: adUnitError } = await supabase.from('ad_units').select('*, campaigns(*)').eq('id', adUnitId).single();
    if (adUnitError || !adUnit) {
      console.error('Ad unit lookup failed:', adUnitError);
      return new Response('Invalid ad unit', {
        status: 404
      });
    }
    const destinationUrl = adUnit.action_url || adUnit.campaigns?.landing_url || 'https://attentionmarket.ai';
    const campaignId = adUnit.campaign_id;
    // PRODUCTION FIX: Use token-based deduplication to prevent race conditions
    // Store the token signature as a unique identifier for this click
    const tokenSignature = token.split('.')[1]?.substring(0, 20) || crypto.randomUUID();
    // Check if this exact token was already processed
    const { data: existingClick } = await supabase.from('events').select('id').eq('metadata->>token_signature', tokenSignature).eq('event_type', 'click').single();
    if (existingClick) {
      console.log('[track-click] Click already recorded for this token, redirecting without duplicate');
      return Response.redirect(destinationUrl, 302);
    }
    // Get advertiser ID for wallet charging FIRST (before creating event)
    const { data: campaignData, error: campaignError } = await supabase.from('campaigns').select('advertiser_id, name').eq('id', campaignId).single();
    if (campaignError || !campaignData) {
      console.error('Failed to fetch campaign data:', campaignError);
      // Continue with redirect but log the error
      return Response.redirect(destinationUrl, 302);
    }
    // Record click event - must be done BEFORE charging wallet
    const clickEventId = crypto.randomUUID();
    const clickData = {
      id: clickEventId,
      event_id: clickEventId,
      event_type: 'click',
      occurred_at: new Date().toISOString(),
      agent_id: agentId,
      request_id: `req_click_${crypto.randomUUID()}`,
      campaign_id: campaignId,
      metadata: {
        ad_unit_id: adUnitId,
        payout_cents: payoutCents,
        auto_tracked: true,
        token_signature: tokenSignature,
        jwt_token: token.substring(0, 20) + '...',
        ip: req.headers.get('x-forwarded-for') || req.headers.get('cf-connecting-ip'),
        user_agent: req.headers.get('user-agent'),
        referer: req.headers.get('referer')
      }
    };
    const { error: eventError } = await supabase.from('events').insert(clickData);
    if (eventError) {
      console.error('Failed to record click event:', eventError);
      // Don't charge if we can't record the event
      return Response.redirect(destinationUrl, 302);
    }
    // Now charge advertiser wallet (atomic operation with auto-pause on insufficient funds)
    try {
      const { data: chargeResult, error: chargeError } = await supabase.rpc('charge_advertiser_wallet', {
        p_advertiser_id: campaignData.advertiser_id,
        p_amount_cents: payoutCents,
        p_campaign_id: campaignId,
        p_event_id: clickEventId,
        p_description: `Click charge for campaign: ${campaignData.name}`
      });
      if (chargeError) {
        console.error('Wallet charge failed:', chargeError);
        // Check if function doesn't exist (migration not run yet)
        if (chargeError.code === '42883' || chargeError.message?.includes('function') || chargeError.message?.includes('does not exist')) {
          console.log('Wallet charging not available yet, using legacy budget update');
        // Fall back to old method
        } else if (chargeError.message && (chargeError.message.includes('insufficient_funds') || chargeError.message.includes('Insufficient'))) {
          console.log('Campaign paused due to insufficient funds:', campaignId);
          // Don't charge, but still redirect (free click for user experience)
          return Response.redirect(destinationUrl, 302);
        } else {
          // For other errors, log but continue
          console.log('Unexpected wallet charge error, continuing with budget update');
        }
      } else if (chargeResult) {
        try {
          const result = typeof chargeResult === 'string' ? JSON.parse(chargeResult) : chargeResult;
          if (result.success) {
            console.log('Wallet charged successfully:', {
              transaction_id: result.transaction_id,
              amount_charged: result.amount_charged,
              remaining_balance: result.remaining_balance
            });
            // Create developer earnings (revenue share)
            try {
              const { data: developer, error: devError } = await supabase.from('developers').select('id, revenue_share_pct').eq('agent_id', agentId).single();
              if (!devError && developer) {
                const revenueSharePct = developer.revenue_share_pct || 70.0;
                const platformFeePct = 100.0 - revenueSharePct;
                const grossAmount = payoutCents / 100; // Convert cents to dollars
                const platformFee = grossAmount * platformFeePct / 100.0;
                const netAmount = grossAmount * revenueSharePct / 100.0;
                const { data: earningRecord, error: earningError } = await supabase.from('earnings').insert({
                  developer_id: developer.id,
                  agent_id: agentId,
                  campaign_id: campaignId,
                  advertiser_id: campaignData.advertiser_id,
                  event_id: clickEventId,
                  gross_amount: grossAmount,
                  platform_fee: platformFee,
                  net_amount: netAmount,
                  revenue_share_pct: revenueSharePct,
                  status: 'pending',
                  occurred_at: new Date().toISOString()
                }).select('id').single();
                if (!earningError && earningRecord) {
                  // Update event with earning_id
                  await supabase.from('events').update({
                    earning_id: earningRecord.id
                  }).eq('id', clickEventId);
                  // Increment developer's pending earnings
                  await supabase.rpc('increment_developer_earnings', {
                    p_developer_id: developer.id,
                    p_amount: netAmount
                  });
                  console.log('Developer earnings created:', {
                    developer_id: developer.id,
                    earning_id: earningRecord.id,
                    gross: grossAmount,
                    net: netAmount,
                    share_pct: revenueSharePct
                  });
                } else {
                  console.error('Failed to create earnings record:', earningError);
                }
              } else {
                console.error('Failed to find developer for agent_id:', agentId, devError);
              }
            } catch (earningsErr) {
              console.error('Developer earnings error (non-fatal):', earningsErr);
            }
          } else {
            console.log('Wallet charge failed:', result);
            // Campaign was auto-paused, redirect without further processing
            return Response.redirect(destinationUrl, 302);
          }
        } catch (parseError) {
          console.error('Failed to parse charge result:', parseError);
          console.log('Raw charge result:', chargeResult);
        }
      }
    } catch (e) {
      console.error('Wallet charging error:', e);
    // Continue with old method as fallback
    }
    // Update campaign budget spent (for backwards compatibility and reconciliation)
    try {
      const { error: budgetError } = await supabase.rpc('increment_campaign_budget_spent', {
        p_campaign_id: campaignId,
        p_amount_cents: payoutCents
      });
      if (budgetError) {
        console.error('Budget update RPC failed, trying direct update:', budgetError);
        // If function doesn't exist, try direct update (convert cents to dollars)
        const amountInDollars = payoutCents / 100;
        await supabase.rpc('sql', {
          query: `UPDATE campaigns SET budget_spent = COALESCE(budget_spent, 0) + $1 WHERE id = $2`,
          params: [
            amountInDollars,
            campaignId
          ]
        }).catch(()=>{
          // Last resort: non-atomic update
          supabase.from('campaigns').select('budget_spent').eq('id', campaignId).single().then(({ data })=>{
            if (data) {
              return supabase.from('campaigns').update({
                budget_spent: (data.budget_spent || 0) + amountInDollars
              }).eq('id', campaignId);
            }
          });
        });
      }
    } catch (e) {
      console.error('Failed to update campaign budget:', e);
    }
    // Update campaign click counter
    try {
      const { data: campaign } = await supabase.from('campaigns').select('clicks').eq('id', campaignId).single();
      const currentClicks = campaign?.clicks || 0;
      await supabase.from('campaigns').update({
        clicks: currentClicks + 1
      }).eq('id', campaignId);
    } catch (e) {
      console.error('Failed to update click counter:', e);
    }
    console.log('Click tracked successfully:', {
      ad_unit_id: adUnitId,
      campaign_id: campaignId,
      agent_id: agentId,
      payout: payoutCents,
      destination: destinationUrl
    });
    // Redirect to destination
    return Response.redirect(destinationUrl, 302);
  } catch (error) {
    console.error('Track-click error:', error);
    // On error, try to redirect to a fallback URL
    return Response.redirect('https://attentionmarket.ai', 302);
  }
});
