/**
 * Campaign Create
 *
 * Creates a new advertising campaign with ad unit and generates semantic embeddings.
 * Called by Lovable advertiser form.
 *
 * Payload:
 * - Campaign fields: name, budget, bid_cpc, ad_type, targeting fields
 * - Semantic fields: intent_description, ideal_customer, problem_solved, value_proposition
 * - Ad creative: title, body, cta, landing_url
 * - Type-specific: promo_code (recommendation), service_endpoint (service)
 *
 * Returns: { campaign_id, ad_unit_id, success }
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};
serve(async (req)=>{
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    // Initialize Supabase clients
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    // SECURITY: Validate JWT authentication
    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return new Response(JSON.stringify({
        error: 'Missing or invalid Authorization header'
      }), {
        status: 401,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Extract token from "Bearer <token>"
    const token = authHeader.replace('Bearer ', '');
    const supabaseAuth = createClient(supabaseUrl, anonKey);
    const { data: { user }, error: authError } = await supabaseAuth.auth.getUser(token);
    if (authError || !user) {
      return new Response(JSON.stringify({
        error: 'Invalid or expired authentication token'
      }), {
        status: 401,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Initialize service client for database operations
    const supabase = createClient(supabaseUrl, supabaseKey);
    // Parse request with error handling
    let payload;
    try {
      payload = await req.json();
    } catch (e) {
      return new Response(JSON.stringify({
        error: 'Invalid JSON in request body'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // SECURITY: Validate required fields
    const requiredFields = [
      'advertiser_id',
      'name',
      'budget',
      'bid_cpc',
      'ad_type',
      'intent_description',
      'ideal_customer',
      'problem_solved',
      'value_proposition'
    ];
    const missing = requiredFields.filter((field)=>!payload[field]);
    if (missing.length > 0) {
      return new Response(JSON.stringify({
        error: 'Missing required fields',
        missing
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // SECURITY: Validate financial inputs
    const budget = parseFloat(payload.budget);
    const bidCpc = parseFloat(payload.bid_cpc);
    if (isNaN(budget) || budget < 10 || budget > 100000) {
      return new Response(JSON.stringify({
        error: 'Budget must be between $10 and $100,000'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if (isNaN(bidCpc) || bidCpc < 0.01 || bidCpc > 100) {
      return new Response(JSON.stringify({
        error: 'Bid CPC must be between $0.01 and $100'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // SECURITY: Validate ad_type
    if (![
      'link',
      'recommendation',
      'service'
    ].includes(payload.ad_type)) {
      return new Response(JSON.stringify({
        error: 'Invalid ad_type. Must be: link, recommendation, or service'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // SECURITY: Sanitize string inputs (prevent XSS)
    const sanitize = (str)=>str.replace(/[<>]/g, '').substring(0, 500);
    payload.name = sanitize(payload.name);
    payload.intent_description = sanitize(payload.intent_description);
    payload.ideal_customer = sanitize(payload.ideal_customer);
    // SECURITY: Verify advertiser exists AND user owns it
    const { data: advertiser, error: advertiserError } = await supabase.from('advertisers').select('id, status, company_name, contact_email').eq('id', payload.advertiser_id).single();
    if (advertiserError || !advertiser) {
      return new Response(JSON.stringify({
        error: 'Advertiser not found. Please complete signup first.'
      }), {
        status: 404,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // SECURITY: Verify user owns this advertiser account
    if (advertiser.contact_email !== user.email) {
      return new Response(JSON.stringify({
        error: 'Unauthorized: You do not own this advertiser account'
      }), {
        status: 403,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if (advertiser.status !== 'active') {
      return new Response(JSON.stringify({
        error: 'Advertiser account is not active'
      }), {
        status: 403,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Step 1: Create campaign
    const campaignPayload = {
      advertiser_id: advertiser.id,
      name: payload.name,
      budget: parseFloat(payload.budget),
      budget_spent: 0,
      bid_cpc: parseFloat(payload.bid_cpc),
      targeting_countries: payload.targeting_countries || [
        'US'
      ],
      targeting_languages: payload.targeting_languages || [
        'en'
      ],
      targeting_platforms: payload.targeting_platforms || [
        'web',
        'ios',
        'android',
        'desktop'
      ],
      targeting_strategy: 'semantic',
      ad_types: [
        payload.ad_type
      ],
      status: 'active',
      // Semantic targeting fields
      intent_description: payload.intent_description,
      ideal_customer: payload.ideal_customer,
      problem_solved: payload.problem_solved,
      value_proposition: payload.value_proposition,
      trigger_contexts: payload.trigger_contexts || [],
      example_queries: payload.example_queries || [],
      negative_contexts: payload.negative_contexts || [],
      // Type-specific campaign fields
      promo_code: payload.ad_type === 'recommendation' ? payload.promo_code?.toUpperCase() : null,
      service_endpoint: payload.ad_type === 'service' ? payload.service_endpoint : null,
      service_auth: payload.ad_type === 'service' ? payload.service_auth : null,
      conversion_webhook: payload.ad_type === 'service' ? payload.conversion_webhook : null,
      quality_score: 0.5,
      metadata: {}
    };
    const { data: campaign, error: campaignError } = await supabase.from('campaigns').insert(campaignPayload).select().single();
    if (campaignError) {
      console.error('Campaign creation failed:', campaignError);
      throw campaignError;
    }
    console.log('Campaign created:', campaign.id);
    // Step 2: Create ad unit
    const adUnitPayload = {
      campaign_id: campaign.id,
      unit_type: 'sponsored_suggestion',
      ad_type: payload.ad_type,
      status: 'active',
      impressions_count: 0,
      clicks_count: 0,
      conversions_count: 0,
      // Disclosure fields (required)
      sponsor_name: advertiser.company_name || 'Sponsor',
      disclosure_label: 'Sponsored',
      disclosure_explanation: 'This is a paid advertisement'
    };
    // Add type-specific ad unit fields
    if (payload.ad_type === 'link') {
      adUnitPayload.title = payload.title;
      adUnitPayload.body = payload.body;
      adUnitPayload.cta = payload.cta;
      adUnitPayload.action_url = payload.landing_url; // Note: DB column is action_url
    } else if (payload.ad_type === 'recommendation') {
      adUnitPayload.title = payload.title;
      adUnitPayload.body = payload.body;
      adUnitPayload.cta = payload.cta;
      adUnitPayload.action_url = payload.landing_url; // Note: DB column is action_url
      adUnitPayload.teaser = payload.teaser || null;
      adUnitPayload.recommendation_message = `${payload.title} - Use code ${payload.promo_code}`;
    } else if (payload.ad_type === 'service') {
      adUnitPayload.title = payload.title;
      adUnitPayload.body = payload.service_description;
      adUnitPayload.service_description = payload.service_description;
      adUnitPayload.cta = 'Use Service';
      adUnitPayload.action_url = payload.service_endpoint; // Note: DB column is action_url
    }
    const { data: adUnit, error: adUnitError } = await supabase.from('ad_units').insert(adUnitPayload).select().single();
    if (adUnitError) {
      console.error('Ad unit creation failed:', adUnitError);
      // Rollback campaign
      await supabase.from('campaigns').delete().eq('id', campaign.id);
      throw adUnitError;
    }
    console.log('Ad unit created:', adUnit.id);
    // Step 3: Generate embedding — await so Deno doesn't cancel it on response return
    try {
      const embeddingRes = await fetch(`${supabaseUrl}/functions/v1/generate-campaign-embedding`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${anonKey}`
        },
        body: JSON.stringify({
          campaign_id: campaign.id
        })
      });
      if (!embeddingRes.ok) {
        const errText = await embeddingRes.text();
        console.warn('Embedding generation failed (non-fatal):', embeddingRes.status, errText);
      } else {
        console.log('Embedding generated for campaign:', campaign.id);
      }
    } catch (embErr) {
      console.warn('Embedding generation error (non-fatal):', embErr.message);
    }
    // Return success
    return new Response(JSON.stringify({
      success: true,
      campaign_id: campaign.id,
      ad_unit_id: adUnit.id,
      message: 'Campaign created successfully. AI matching will be active within 5-10 minutes.'
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in campaign-create:', error);
    return new Response(JSON.stringify({
      error: 'Internal server error',
      message: error.message,
      details: error.details || null
    }), {
      status: 500,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  }
});
