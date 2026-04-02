/**
 * Campaign Create — Static & Dynamic Capabilities
 *
 * Creates a new capability (campaign + ad unit + embedding) for the AttentionMarket auction.
 *
 * Two capability types:
 *   - static:  Returns creative (headline/body/CTA + click URL) directly to the calling agent
 *   - dynamic: Multi-turn session powered by a backend LLM agent with business APIs
 *
 * Both types compete in the same semantic auction using identical embedding logic.
 *
 * Payload fields documented below. Returns: { campaign_id, ad_unit_id, success }
 */

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { buildEmbeddingText, generateEmbedding } from '../_shared/embeddings.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

/**
 * Build required_fields schema from the frontend's required_inputs array.
 *   input: [{ field_name: "state", type: "text", required: true, description: "US state" }]
 *   output: { state: { type: "text", required: true, description: "US state" } }
 */
function buildRequiredFieldsSchema(
  inputs: Array<{ field_name: string; type?: string; required?: boolean; description?: string }> | undefined,
): Record<string, { type: string; required: boolean; description: string }> {
  if (!inputs || !Array.isArray(inputs)) return {};
  const schema: Record<string, { type: string; required: boolean; description: string }> = {};
  for (const input of inputs) {
    if (!input.field_name || typeof input.field_name !== 'string') continue;
    const name = input.field_name.trim().replace(/[<>]/g, '');
    if (!name) continue;
    schema[name] = {
      type: input.type || 'string',
      required: input.required !== false,
      description: input.description || name,
    };
  }
  return schema;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

    // ── Auth ──────────────────────────────────────────────────────────
    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return jsonResponse({ error: 'Missing or invalid Authorization header' }, 401);
    }

    const token = authHeader.replace('Bearer ', '');
    const supabaseAuth = createClient(supabaseUrl, anonKey);
    const { data: { user }, error: authError } = await supabaseAuth.auth.getUser(token);
    if (authError || !user) {
      return jsonResponse({ error: 'Invalid or expired authentication token' }, 401);
    }

    const supabase = createClient(supabaseUrl, supabaseKey);

    // ── Parse payload ─────────────────────────────────────────────────
    let payload: any;
    try {
      payload = await req.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON in request body' }, 400);
    }

    // ── Validate capability_type ──────────────────────────────────────
    const capabilityType = payload.capability_type;
    if (!capabilityType || !['static', 'dynamic'].includes(capabilityType)) {
      return jsonResponse({
        error: 'Missing or invalid capability_type',
        message: 'capability_type must be "static" or "dynamic"',
      }, 400);
    }

    // ── Shared required fields ────────────────────────────────────────
    const sharedRequired = ['advertiser_id', 'name', 'budget', 'bid_cpc', 'intent_description'];
    const missing = sharedRequired.filter((f) => !payload[f]);

    // Static requires offer_headline + cta + landing_url
    if (capabilityType === 'static') {
      if (!payload.offer_headline) missing.push('offer_headline');
      if (!payload.cta) missing.push('cta');
      if (!payload.landing_url) missing.push('landing_url');
    }

    // Dynamic requires system_prompt
    if (capabilityType === 'dynamic') {
      if (!payload.system_prompt) missing.push('system_prompt');
    }

    if (missing.length > 0) {
      return jsonResponse({ error: 'Missing required fields', missing }, 400);
    }

    // ── Financial validation ──────────────────────────────────────────
    const budget = parseFloat(payload.budget);
    const bidCpc = parseFloat(payload.bid_cpc);

    if (isNaN(budget) || budget < 10 || budget > 100000) {
      return jsonResponse({ error: 'Budget must be between $10 and $100,000' }, 400);
    }
    if (isNaN(bidCpc) || bidCpc < 0.01 || bidCpc > 100) {
      return jsonResponse({ error: 'Bid CPC must be between $0.01 and $100' }, 400);
    }

    // ── Sanitize ──────────────────────────────────────────────────────
    const sanitize = (str: string) => (str || '').replace(/[<>]/g, '').substring(0, 2000);
    payload.name = sanitize(payload.name);
    payload.intent_description = sanitize(payload.intent_description);

    // ── Verify advertiser ─────────────────────────────────────────────
    const { data: advertiser, error: advertiserError } = await supabase
      .from('advertisers')
      .select('id, status, company_name, contact_email')
      .eq('id', payload.advertiser_id)
      .single();

    if (advertiserError || !advertiser) {
      return jsonResponse({ error: 'Advertiser not found. Please complete signup first.' }, 404);
    }
    if (advertiser.contact_email !== user.email) {
      return jsonResponse({ error: 'Unauthorized: You do not own this advertiser account' }, 403);
    }
    if (advertiser.status !== 'active') {
      return jsonResponse({ error: 'Advertiser account is not active' }, 403);
    }

    // ═══════════════════════════════════════════════════════════════════
    // 1. CREATE CAMPAIGN
    // ═══════════════════════════════════════════════════════════════════

    const isDynamic = capabilityType === 'dynamic';

    const campaignPayload: any = {
      advertiser_id: advertiser.id,
      name: payload.name,
      budget,
      budget_spent: 0,
      bid_cpc: bidCpc,
      targeting_countries: payload.targeting_countries || ['US'],
      targeting_languages: payload.targeting_languages || ['en'],
      targeting_platforms: payload.targeting_platforms || ['web', 'ios', 'android', 'desktop'],
      targeting_strategy: 'semantic',
      ad_types: [isDynamic ? 'service' : 'link'],
      status: 'active',

      // Semantic targeting fields (used for embedding generation)
      intent_description: payload.intent_description,
      ideal_customer: payload.ideal_customer || null,
      problem_solved: payload.problem_solved || null,
      value_proposition: payload.value_proposition || payload.intent_description,
      trigger_contexts: payload.trigger_contexts || [],
      example_queries: payload.example_queries || [],
      negative_contexts: payload.negative_contexts || [],

      // Capability flags
      capability_enabled: isDynamic,
      response_type: isDynamic ? 'dynamic_capability' : 'static_offer',

      // Dynamic capability config (null for static)
      capability_config: isDynamic ? {
        system_prompt: payload.system_prompt,
        required_fields: buildRequiredFieldsSchema(payload.required_inputs),
        api_endpoints: payload.api_endpoints || [],
        api_auth: payload.api_auth || {},
        business_docs: null, // TODO: process knowledge_sources into text
        fallback_message: payload.upfront_response || 'I can help with that. Let me get started.',
      } : null,

      // Static-specific
      promo_code: (!isDynamic && payload.promo_code) ? payload.promo_code.toUpperCase() : null,

      quality_score: 0.5,
      metadata: {
        capability_type: capabilityType,
        website: payload.website || null,
        // Placeholder: knowledge_sources metadata (processing built later)
        ...(isDynamic && payload.knowledge_sources ? {
          knowledge_sources: payload.knowledge_sources.map((ks: any) => ({
            name: ks.name,
            type: ks.type,
            // content NOT stored in metadata — will be processed into embeddings/docs
          })),
        } : {}),
      },
    };

    const { data: campaign, error: campaignError } = await supabase
      .from('campaigns')
      .insert(campaignPayload)
      .select()
      .single();

    if (campaignError) {
      console.error('Campaign creation failed:', campaignError);
      throw campaignError;
    }
    console.log('Campaign created:', campaign.id, `(${capabilityType})`);

    // ═══════════════════════════════════════════════════════════════════
    // 2. CREATE AD UNIT
    // ═══════════════════════════════════════════════════════════════════

    const adUnitPayload: any = {
      campaign_id: campaign.id,
      unit_type: 'sponsored_suggestion',
      ad_type: isDynamic ? 'service' : 'link',
      status: 'active',
      impressions_count: 0,
      clicks_count: 0,
      conversions_count: 0,
      sponsor_name: advertiser.company_name || 'Sponsor',
      disclosure_label: 'Sponsored',
      disclosure_explanation: 'This is a paid advertisement',
    };

    if (isDynamic) {
      // Dynamic: body = what the business offers (problem_solved/offer_body), NOT the upfront_response
      // upfront_response is stored in capability_config.fallback_message
      adUnitPayload.title = payload.name;
      adUnitPayload.body = payload.problem_solved || payload.offer_body || payload.body || payload.intent_description;
      adUnitPayload.service_description = payload.intent_description;
      adUnitPayload.cta = 'Start Session';
      adUnitPayload.action_url = payload.website || null;
    } else {
      // Static: direct creative shown to the calling agent
      adUnitPayload.title = payload.offer_headline;
      adUnitPayload.body = payload.offer_body || payload.body || '';
      adUnitPayload.cta = payload.cta;
      adUnitPayload.action_url = payload.landing_url;
    }

    const { data: adUnit, error: adUnitError } = await supabase
      .from('ad_units')
      .insert(adUnitPayload)
      .select()
      .single();

    if (adUnitError) {
      console.error('Ad unit creation failed:', adUnitError);
      await supabase.from('campaigns').delete().eq('id', campaign.id);
      throw adUnitError;
    }
    console.log('Ad unit created:', adUnit.id);

    // ═══════════════════════════════════════════════════════════════════
    // 3. GENERATE EMBEDDING (inline, not via external function)
    // ═══════════════════════════════════════════════════════════════════

    const openaiKey = Deno.env.get('OPENAI_API_KEY');
    if (openaiKey) {
      try {
        const embeddingText = buildEmbeddingText({
          intent_description: payload.intent_description,
          value_proposition: payload.value_proposition || payload.intent_description,
          trigger_contexts: payload.trigger_contexts || [],
          example_queries: payload.example_queries || [],
          title: isDynamic ? payload.name : payload.offer_headline,
          body: isDynamic
            ? (payload.problem_solved || payload.offer_body || payload.body || '')
            : (payload.offer_body || payload.body || ''),
        });

        const embedding = await generateEmbedding(embeddingText, openaiKey);

        if (embedding) {
          const { error: embedError } = await supabase
            .from('campaigns')
            .update({ intent_embedding: JSON.stringify(embedding) })
            .eq('id', campaign.id);

          if (embedError) {
            console.warn('Failed to store embedding (non-fatal):', embedError.message);
          } else {
            console.log('Embedding generated and stored for campaign:', campaign.id);
          }
        } else {
          console.warn('Embedding generation returned null (non-fatal)');
        }
      } catch (embErr: any) {
        console.warn('Embedding generation error (non-fatal):', embErr.message);
      }
    } else {
      console.warn('OPENAI_API_KEY not set — skipping embedding generation');
    }

    // ═══════════════════════════════════════════════════════════════════
    // 4. RETURN SUCCESS
    // ═══════════════════════════════════════════════════════════════════

    return jsonResponse({
      success: true,
      campaign_id: campaign.id,
      ad_unit_id: adUnit.id,
      capability_type: capabilityType,
      message: isDynamic
        ? 'Dynamic capability created. Session agent is ready for conversations.'
        : 'Static capability created. AI matching will be active within minutes.',
    });

  } catch (error: any) {
    console.error('Error in campaign-create:', error);
    return jsonResponse({
      error: 'Internal server error',
      message: error.message,
      details: error.details || null,
    }, 500);
  }
});
