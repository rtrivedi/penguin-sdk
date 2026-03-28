/**
 * AttentionMarket API - POST /v1/service-result
 *
 * Tracks completion of agent-to-agent service transactions and triggers payment on success.
 * Part of pay-per-engagement billing model.
 *
 * Deploy: supabase functions deploy service-result
 * Call: POST https://peruwnbrqkvmrldhpoom.supabase.co/functions/v1/service-result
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
    // Initialize Supabase client first (needed for distributed rate limiting)
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const supabase = createClient(supabaseUrl, supabaseKey);
    // Rate limiting: 500 requests per minute per IP (now distributed across all instances)
    const rateLimitResponse = await checkRateLimit(req, RateLimits.EVENT, supabase);
    if (rateLimitResponse) {
      return rateLimitResponse;
    }
    // Validate API key
    const authResult = await validateAPIKey(req);
    if (!authResult.authenticated) {
      return createAuthErrorResponse(authResult, corsHeaders);
    }
    // Parse request
    const requestBody = await req.json();
    const { transaction_id, success, metadata } = requestBody;
    // Validate required fields
    if (!transaction_id || success === undefined) {
      return new Response(JSON.stringify({
        error: 'Missing required fields',
        required: [
          'transaction_id',
          'success'
        ]
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Lookup service transaction record
    const { data: transaction, error: lookupError } = await supabase.from('service_transactions').select('*, campaigns!inner(budget, budget_spent, quality_score)').eq('id', transaction_id).single();
    if (lookupError || !transaction) {
      return new Response(JSON.stringify({
        error: 'Service transaction not found',
        transaction_id
      }), {
        status: 404,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Check if already completed
    if (transaction.completed_at) {
      return new Response(JSON.stringify({
        error: 'Service transaction already completed',
        completed_at: transaction.completed_at,
        existing_success: transaction.success
      }), {
        status: 409,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Determine if payment should be triggered
    // Trigger payment only on successful completion
    const paymentTriggered = success === true;
    // Get clearing price from auction_results
    let clearingPrice = 0.01; // Default minimum
    if (paymentTriggered) {
      const { data: auctionResult, error: auctionError } = await supabase.from('auction_results').select('clearing_price').eq('decision_id', transaction.decision_id).single();
      if (auctionError) {
        console.warn('Failed to fetch auction results:', auctionError);
      // Fall back to minimum price
      } else if (auctionResult) {
        clearingPrice = auctionResult.clearing_price;
      }
    }
    const finalPaymentAmount = paymentTriggered ? clearingPrice : 0;
    // Update service transaction record
    const { error: updateError } = await supabase.from('service_transactions').update({
      success,
      result_metadata: metadata || {},
      payment_triggered: paymentTriggered,
      payment_amount: finalPaymentAmount,
      completed_at: new Date().toISOString()
    }).eq('id', transaction_id);
    if (updateError) {
      console.error('Failed to update service transaction:', updateError);
      throw updateError;
    }
    // If payment triggered, update campaign budget_spent
    if (paymentTriggered) {
      const campaignId = transaction.campaign_id;
      const campaign = transaction.campaigns;
      // ATOMIC UPDATE: Prevent race condition with concurrent requests
      // Use PostgreSQL increment to avoid read-modify-write issues
      const { data: updatedCampaign, error: budgetError } = await supabase.rpc('increment_campaign_budget', {
        p_campaign_id: campaignId,
        p_amount: finalPaymentAmount
      }).single();
      if (budgetError) {
        console.error('Failed to update campaign budget:', budgetError);
      // Continue anyway - payment was logged in service_transactions
      } else if (updatedCampaign && updatedCampaign.budget_spent >= updatedCampaign.budget) {
        // Campaign is now out of budget - update status
        await supabase.from('campaigns').update({
          status: 'out_of_budget'
        }).eq('id', campaignId);
      }
      // Optional: Call advertiser's conversion webhook
      if (campaign.conversion_webhook) {
        try {
          await fetch(campaign.conversion_webhook, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              event: 'service_completed',
              transaction_id,
              campaign_id: campaignId,
              success,
              payment_amount: finalPaymentAmount,
              metadata: metadata || {},
              timestamp: new Date().toISOString()
            })
          });
        } catch (webhookError) {
          console.warn('Failed to call conversion webhook:', webhookError);
        // Don't fail the request if webhook fails
        }
      }
    }
    // Return response
    return new Response(JSON.stringify({
      transaction_id,
      success,
      payment_triggered: paymentTriggered,
      payment_amount: finalPaymentAmount,
      message: paymentTriggered ? 'Service completed successfully. Payment triggered.' : 'Service result recorded. No payment triggered (unsuccessful completion).'
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in service-result function:', error);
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
