/**
 * AttentionMarket API - POST /v1/decide
 *
 * Returns ads from YOUR database based on targeting rules.
 * This is called by developers using @the_ro_show/agent-ads-sdk
 *
 * Deploy: supabase functions deploy decide
 * Call: POST https://peruwnbrqkvmrldhpoom.supabase.co/functions/v1/decide
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
// REMOVED: OpenAI SDK import - using fetch API directly for better error handling
import { validateAPIKey, createAuthErrorResponse } from '../_shared/auth.ts';
import { checkRateLimit, checkKeyRateLimit, RateLimits } from '../_shared/rate-limit.ts';
import { generateTrackingToken } from '../_shared/tracking-token.ts';
import taxonomy from '../_shared/iab-taxonomy.json' with {
  type: 'json'
};
import { executeDynamicCapability, executeAPICapability } from '../_shared/capability-executor.ts';
// Minimum cosine similarity for semantic campaigns to be eligible.
// Below this threshold the context is genuinely unrelated — serving the ad
// hurts advertiser ROI and user experience. Applies to both ad and agent mode.
// Only enforced when a real similarity score exists (not the 0.5 no-embedding fallback).
const SEMANTIC_THRESHOLD = 0.25;
/**
 * Generate embedding for text using OpenAI
 * Returns null if generation fails (fallback to taxonomy matching)
 * PRODUCTION FIX: Consolidated embedding generation, added proper error handling
 */ async function generateEmbedding(text) {
  const openaiKey = Deno.env.get('OPENAI_API_KEY');
  if (!openaiKey) {
    console.warn('[decide] OPENAI_API_KEY not configured, falling back to taxonomy matching');
    return null;
  }
  try {
    const response = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${openaiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: text
      })
    });
    if (!response.ok) {
      console.error('[decide] OpenAI embedding API error:', response.status, response.statusText);
      return null;
    }
    const data = await response.json();
    return data.data[0].embedding;
  } catch (error) {
    console.warn('[decide] Failed to generate embedding, falling back to taxonomy:', error);
    return null;
  }
}

/**
 * Cohere cross-encoder reranking.
 * Calls Cohere Rerank API to rerank candidates by relevance to user query.
 * Returns candidates with cohere_relevance_score populated.
 * Falls back to original candidates if Cohere call fails.
 */
async function cohereRerank(userQuery, candidates) {
  const cohereApiKey = Deno.env.get('COHERE_API_KEY');
  if (!cohereApiKey) {
    console.warn('[decide] COHERE_API_KEY not configured, skipping reranking');
    return candidates;
  }
  if (candidates.length === 0) {
    return candidates;
  }
  try {
    const documents = candidates.map((ad) => {
      const parts = [
        ad.title || '',
        ad.body || '',
        ad.campaigns?.intent_description || '',
      ].filter(Boolean);
      return parts.join('. ');
    });

    const response = await fetch('https://api.cohere.ai/v1/rerank', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${cohereApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'rerank-english-v3.0',
        query: userQuery,
        documents,
        top_n: 10,
      }),
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.warn('[decide] Cohere rerank API error (falling back to cosine scores):', response.status, errorText);
      return candidates;
    }

    const data = await response.json();
    const results = data.results || [];

    const scoreMap = new Map();
    for (const result of results) {
      scoreMap.set(result.index, result.relevance_score);
    }

    const reranked = candidates.map((ad, idx) => {
      if (scoreMap.has(idx)) {
        return { ...ad, cohere_relevance_score: scoreMap.get(idx) };
      }
      return { ...ad, cohere_relevance_score: null };
    });

    console.log(`[decide] Cohere reranked ${results.length} candidates`);
    return reranked;
  } catch (error) {
    console.warn('[decide] Cohere rerank failed (falling back to cosine scores):', error.message || error);
    return candidates;
  }
}

/**
 * negative_contexts post-retrieval filter.
 * Checks if any of the campaign's negative_contexts strings appear in the user query.
 */
function filterByNegativeContexts(candidates, userQuery) {
  if (!userQuery) return candidates;
  const queryLower = userQuery.toLowerCase();

  return candidates.filter((ad) => {
    const negativeContexts = ad.campaigns?.negative_contexts;
    if (!negativeContexts || !Array.isArray(negativeContexts) || negativeContexts.length === 0) {
      return true;
    }
    for (const neg of negativeContexts) {
      if (typeof neg === 'string' && queryLower.includes(neg.toLowerCase())) {
        console.log(`[decide] Excluded "${ad.title}" — negative context match: "${neg}"`);
        return false;
      }
    }
    return true;
  });
}

/**
 * 2-tier hybrid relevance scoring.
 * Cohere full-trust when confident (>0.7), otherwise normalized cosine fallback.
 * Cosine is rescaled from [threshold, 1.0] → [0.70, 1.0] so the relevance score
 * means the same thing regardless of which signal won.
 */
function computeHybridRelevance(cosineScore, cohereScore) {
  if (cohereScore !== null && cohereScore !== undefined && cohereScore > 0.7) {
    // Cohere is confident — trust it
    return cohereScore;
  } else if (cosineScore >= SEMANTIC_THRESHOLD) {
    // Cosine found a match — normalize to Cohere-comparable scale
    return 0.7 + (cosineScore - SEMANTIC_THRESHOLD) * (0.3 / (1.0 - SEMANTIC_THRESHOLD));
  } else {
    // Neither signal strong — take the better of the two
    return Math.max(cohereScore ?? 0, cosineScore);
  }
}

// Second-price auction floor: minimum clearing price regardless of competition.
// Ensures the platform collects meaningful revenue even with a single bidder.
const FLOOR_PRICE_CENTS = 25; // $0.25
// Helper function to check if a category ID matches the filter (including parent-child relationships)
// Returns: { matched: boolean, invalidIds: number[] }
function categoryMatches(campaignCategoryId, filterCategoryIds) {
  if (!campaignCategoryId) {
    return {
      matched: false,
      invalidIds: []
    };
  }
  // Build a map for quick lookup
  const taxonomyMap = new Map(taxonomy.categories.map((c)=>[
      c.id,
      c
    ]));
  const campaignCat = taxonomyMap.get(campaignCategoryId);
  if (!campaignCat) {
    console.warn(`[decide] Campaign category ID ${campaignCategoryId} not found in IAB taxonomy`);
    return {
      matched: false,
      invalidIds: []
    };
  }
  const invalidIds = [];
  // Check if any filter category matches the campaign category or is a parent
  for (const filterId of filterCategoryIds){
    // Skip non-numeric values (legacy string categories handled separately)
    if (typeof filterId !== 'number' && typeof filterId !== 'string') {
      continue;
    }
    const filterIdNum = typeof filterId === 'string' ? parseInt(filterId, 10) : filterId;
    // Track invalid IDs (NaN or not in taxonomy)
    if (isNaN(filterIdNum)) {
      continue; // Skip non-numeric strings
    }
    const filterCat = taxonomyMap.get(filterIdNum);
    if (!filterCat) {
      invalidIds.push(filterIdNum);
      continue;
    }
    // Direct match
    if (campaignCategoryId === filterIdNum) {
      return {
        matched: true,
        invalidIds
      };
    }
    // Check if filter category is a parent of campaign category
    // (campaign category's full_path starts with filter category's full_path)
    if (campaignCat.full_path.startsWith(filterCat.full_path)) {
      return {
        matched: true,
        invalidIds
      };
    }
  }
  return {
    matched: false,
    invalidIds
  };
}
// CORS headers
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-am-api-key',
  'Access-Control-Expose-Headers': 'X-Taxonomy-Warning'
};
// Backward compatibility: OLD → NEW taxonomy mapping (remove after 2026-05-04)
const DEPRECATED_TAXONOMIES = {
  'shopping.ecommerce.platform': 'business.ecommerce.platform.trial',
  'shopping.online_store': 'business.ecommerce.platform.trial',
  'shopping.store_setup': 'business.ecommerce.platform.trial',
  'shopping.electronics.search': 'shopping.electronics.computers.compare',
  'shopping.electronics.phones': 'shopping.electronics.phones.compare',
  'local_services.movers.quote': 'home_services.moving.local.quote',
  'local_services.contractors.home': 'home_services.remodeling.kitchen.quote',
  'local_services.cleaning': 'home_services.cleaning.regular.book',
  'local_services.cleaners.quote': 'home_services.cleaning.regular.book',
  'local_services.plumbers.quote': 'home_services.plumbing.emergency.quote',
  'local_services.electricians.quote': 'home_services.electrical.repair.quote',
  'local_services.restaurants.search': 'travel.experiences.dining.book',
  'local_services.pet_care.dog_walking': 'personal_services.pet_care.walking.book',
  'local_services.lawyers.consultation': 'legal.general.consultation',
  'business.productivity.tools': 'business.saas.project_management.trial',
  'business.software.ecommerce': 'business.ecommerce.platform.trial',
  'business.startup.tools': 'business.saas.crm.trial',
  'travel.booking.hotels': 'travel.hotels.luxury.book',
  'travel.booking.flights': 'travel.flights.domestic.book',
  'travel.flights.search': 'travel.flights.domestic.compare',
  'travel.experiences': 'travel.experiences.tours.book'
};
// Hierarchical taxonomy matching: Calculate relevance score
function calculateTaxonomyRelevance(requestedTaxonomy, targetedTaxonomies) {
  let maxRelevance = 0;
  for (const targeted of targetedTaxonomies){
    const relevance = getTaxonomyMatchScore(requestedTaxonomy, targeted);
    if (relevance > maxRelevance) {
      maxRelevance = relevance;
    }
  }
  return maxRelevance;
}
// Get match score between requested and targeted taxonomy
function getTaxonomyMatchScore(requested, targeted) {
  if (requested === targeted) return 1.0;
  const requestedParts = requested.split('.');
  const targetedParts = targeted.split('.');
  let matchingLevels = 0;
  for(let i = 0; i < targetedParts.length; i++){
    if (i >= requestedParts.length || requestedParts[i] !== targetedParts[i]) break;
    matchingLevels++;
  }
  if (matchingLevels === 0) return 0;
  if (matchingLevels === 1) return 0.5;
  if (matchingLevels === 2) return 0.7;
  if (matchingLevels === 3) return 0.9;
  if (matchingLevels === 4) return 1.0;
  return 0;
}
serve(async (req)=>{
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    // Initialize Supabase client FIRST (needed for distributed rate limiting)
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const supabase = createClient(supabaseUrl, supabaseKey);
    // IP-based rate limit check (before auth — blocks obvious abuse early)
    const rateLimitResponse = await checkRateLimit(req, RateLimits.DECIDE, supabase);
    if (rateLimitResponse) return rateLimitResponse;
    // Validate API key
    const authResult = await validateAPIKey(req);
    if (!authResult.authenticated) {
      return createAuthErrorResponse(authResult, corsHeaders);
    }
    // Per-API-key rate limit: 100 req/min per developer key (prevents embedding cost abuse).
    // Uses checkKeyRateLimit (not checkRateLimit) — only increments the key counter, not IP again.
    if (authResult.agent_id) {
      const keyRateLimitResponse = await checkKeyRateLimit(authResult.agent_id, req, RateLimits.DECIDE_PER_KEY, supabase);
      if (keyRateLimitResponse) return keyRateLimitResponse;
    }
    // Parse request
    const requestBody = await req.json();
    // Support both simple and complex formats
    // Simple: { "context": "I need car insurance" }
    // Complex: { "request_id": "...", "agent_id": "...", "placement": "...", "opportunity": {...}, "context": "..." }
    const context = requestBody.context;
    const user_intent = requestBody.user_intent;
    const response_type = (requestBody.response_type || 'ad').toLowerCase(); // 'ad' or 'agent'
    const max_wait_ms = requestBody.max_wait_ms; // Optional timeout for dynamic capabilities
    // Smart Context (v0.15.0+) - Extract additional context for better matching
    const user_context = requestBody.user_context;
    const session_context = requestBody.session_context;
    // Developer controls (Phase 1: Quality & Brand Safety)
    const minQualityScore = requestBody.minQualityScore;
    const allowedCategories = requestBody.allowedCategories;
    const blockedCategories = requestBody.blockedCategories;
    const blockedAdvertisers = requestBody.blockedAdvertisers;
    // Developer controls (Phase 2: Revenue Optimization)
    const minCPC = requestBody.minCPC;
    const minRelevanceScore = requestBody.minRelevanceScore;
    const optimizeFor = requestBody.optimizeFor || 'revenue'; // Default: revenue
    // Payload optimization: response_format controls verbosity
    // 'minimal' - Just essentials for showing an ad (default)
    // 'standard' - Include metadata like disclosure, relevance score
    // 'verbose' - Full response with all internal data (current format)
    const responseFormat = requestBody.response_format || 'minimal';
    // Validate Phase 1 parameters
    if (minQualityScore !== undefined) {
      if (typeof minQualityScore !== 'number' || minQualityScore < 0 || minQualityScore > 1) {
        return new Response(JSON.stringify({
          error: 'Invalid minQualityScore',
          message: 'minQualityScore must be a number between 0.0 and 1.0'
        }), {
          status: 400,
          headers: corsHeaders
        });
      }
    }
    if (allowedCategories !== undefined) {
      if (!Array.isArray(allowedCategories)) {
        return new Response(JSON.stringify({
          error: 'Invalid allowedCategories',
          message: 'allowedCategories must be an array'
        }), {
          status: 400,
          headers: corsHeaders
        });
      }
      if (allowedCategories.length === 0) {
        return new Response(JSON.stringify({
          error: 'Invalid allowedCategories',
          message: 'allowedCategories cannot be empty (would block all ads). Use blockedCategories to exclude specific categories, or omit to allow all.'
        }), {
          status: 400,
          headers: corsHeaders
        });
      }
    }
    if (blockedCategories !== undefined && !Array.isArray(blockedCategories)) {
      return new Response(JSON.stringify({
        error: 'Invalid blockedCategories',
        message: 'blockedCategories must be an array'
      }), {
        status: 400,
        headers: corsHeaders
      });
    }
    if (blockedAdvertisers !== undefined) {
      if (!Array.isArray(blockedAdvertisers)) {
        return new Response(JSON.stringify({
          error: 'Invalid blockedAdvertisers',
          message: 'blockedAdvertisers must be an array'
        }), {
          status: 400,
          headers: corsHeaders
        });
      }
      // Validate each advertiser ID is a non-empty string
      for (const id of blockedAdvertisers){
        if (typeof id !== 'string' || id.trim().length === 0) {
          return new Response(JSON.stringify({
            error: 'Invalid blockedAdvertisers',
            message: 'blockedAdvertisers must contain non-empty strings (advertiser IDs)'
          }), {
            status: 400,
            headers: corsHeaders
          });
        }
      }
    }
    // Validate Phase 2 parameters
    if (minCPC !== undefined) {
      if (typeof minCPC !== 'number' || minCPC < 0) {
        return new Response(JSON.stringify({
          error: 'Invalid minCPC',
          message: 'minCPC must be a non-negative number (cost-per-click in cents)'
        }), {
          status: 400,
          headers: corsHeaders
        });
      }
    }
    if (minRelevanceScore !== undefined) {
      if (typeof minRelevanceScore !== 'number' || minRelevanceScore < 0 || minRelevanceScore > 1) {
        return new Response(JSON.stringify({
          error: 'Invalid minRelevanceScore',
          message: 'minRelevanceScore must be a number between 0.0 and 1.0'
        }), {
          status: 400,
          headers: corsHeaders
        });
      }
    }
    if (optimizeFor && optimizeFor !== 'revenue' && optimizeFor !== 'relevance') {
      return new Response(JSON.stringify({
        error: 'Invalid optimizeFor',
        message: 'optimizeFor must be either "revenue" or "relevance"'
      }), {
        status: 400,
        headers: corsHeaders
      });
    }
    if (!context && !user_intent) {
      return new Response(JSON.stringify({
        error: 'Missing required field: context',
        message: 'Simple format: { "context": "..." } or Complex format: { "request_id": "...", "opportunity": {...}, "context": "..." }'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Auto-fill missing fields (enables simple format)
    const request_id = requestBody.request_id || `req_${crypto.randomUUID()}`;
    const agent_id = requestBody.agent_id || authResult.agent_id;
    const opportunity = requestBody.opportunity || {
      intent: {
        taxonomy: 'general.query'
      },
      context: {
        country: requestBody.country || 'US',
        language: requestBody.language || 'en',
        platform: requestBody.platform || 'web'
      }
    };
    // Extract targeting criteria
    let taxonomy = opportunity.intent?.taxonomy || 'general.query';
    const country = opportunity.context?.country || 'US';
    const language = opportunity.context?.language || 'en';
    const platform = opportunity.context?.platform || 'api';
    // Handle deprecated taxonomies
    let taxonomyWarning;
    if (DEPRECATED_TAXONOMIES[taxonomy]) {
      taxonomyWarning = `Taxonomy '${taxonomy}' is deprecated. Use '${DEPRECATED_TAXONOMIES[taxonomy]}' instead. Old taxonomies will be removed on 2026-05-04.`;
      console.warn(`⚠️  DEPRECATED: ${taxonomyWarning}`);
      taxonomy = DEPRECATED_TAXONOMIES[taxonomy];
    }
    const decision_id = `dec_${crypto.randomUUID()}`;
    // Generate context embedding for semantic matching (if context provided)
    let context_embedding = null;
    let useSemanticMatching = false;
    if (context || user_intent) {
      // Build enhanced context text with smart context features (v0.15.0)
      const contextParts = [
        context,
        user_intent
      ];
      // Add user interests to context for better matching
      if (user_context?.interests && user_context.interests.length > 0) {
        contextParts.push(`User interests: ${user_context.interests.join(', ')}`);
      }
      // Add intent stage signal for better matching
      if (session_context?.intent_stage) {
        contextParts.push(`Intent stage: ${session_context.intent_stage}`);
      }
      // Add purchase intent signal
      if (user_context?.purchase_intent) {
        contextParts.push('User has purchase intent');
      }
      const contextText = contextParts.filter(Boolean).join('\n');
      // PRODUCTION FIX: Use consolidated generateEmbedding function
      context_embedding = await generateEmbedding(contextText);
      useSemanticMatching = context_embedding !== null;
      if (!useSemanticMatching) {
        console.log('[decide] Semantic matching disabled, using taxonomy fallback');
      }
    }
    // Query database for matching ad units
    let adUnits;
    let queryError;
    if (response_type === 'agent' && useSemanticMatching && context_embedding) {
      // AGENT MODE (SEMANTIC): Use vector similarity RPC to get real cosine similarity scores,
      // same as ad mode. RPC computes intent_embedding <=> query_embedding in Postgres.
      // Also fetch non-semantic agent campaigns (keyword/automatic) via plain query and merge.
      const [rpcResult, plainResult] = await Promise.all([
        supabase.rpc('find_ads_by_semantic_similarity', {
          query_embedding: JSON.stringify(context_embedding),
          match_threshold: 0.0,
          match_count: 50,
          placement_type: 'sponsored_suggestion'
        }),
        supabase.from('ad_units').select(`
            *,
            campaigns!inner(
              id,
              advertiser_id,
              targeting_strategy,
              targeting_taxonomies,
              targeting_countries,
              targeting_languages,
              targeting_platforms,
              status,
              budget,
              budget_spent,
              bid_cpc,
              quality_score,
              service_endpoint,
              service_auth,
              metadata,
              response_type,
              capability_config,
              capability_enabled
            )
          `).eq('status', 'active').limit(50)
      ]);
      // Handle errors independently — RPC failure degrades to plain-query-only, not a 500
      if (rpcResult.error) {
        console.warn('[decide] Semantic RPC failed (degrading to plain query):', rpcResult.error.message);
      }
      queryError = plainResult.error || null;
      // Semantic agent ads from RPC (have semantic_similarity populated)
      const semanticAds = (rpcResult.data || []).filter((a)=>a.ad_type === 'service' || a.campaigns?.service_endpoint);
      const semanticAdIds = new Set(semanticAds.map((a)=>a.id));
      // Non-semantic agent ads from plain query (keyword/automatic targeting only)
      const nonSemanticAds = (plainResult.data || []).filter((a)=>{
        const strategy = a.campaigns?.targeting_strategy;
        const isAgentUnit = a.ad_type === 'service' || !!a.campaigns?.service_endpoint || a.campaigns?.metadata?.ad_type === 'service';
        return isAgentUnit && strategy !== 'semantic' && !semanticAdIds.has(a.id);
      });
      adUnits = [
        ...semanticAds,
        ...nonSemanticAds
      ];
    } else if (response_type === 'agent') {
      // AGENT MODE (NO EMBEDDING): Fetch all active agent units; filter for service type in-process.
      // Do NOT use PostgREST embedded column filters (.eq('campaigns.status')) — they can
      // silently return 0 rows in some PostgREST versions. Filter campaign.status in code below.
      const { data, error } = await supabase.from('ad_units').select(`
          *,
          campaigns!inner(
            id,
            advertiser_id,
            targeting_strategy,
            targeting_taxonomies,
            targeting_countries,
            targeting_languages,
            targeting_platforms,
            status,
            budget,
            budget_spent,
            bid_cpc,
            quality_score,
            service_endpoint,
            service_auth,
            metadata,
            response_type,
            capability_config,
            capability_enabled
          )
        `).eq('status', 'active').limit(50);
      adUnits = data;
      queryError = error;
    } else if (useSemanticMatching && context_embedding) {
      // AD MODE (SEMANTIC): Use vector similarity RPC to get real cosine similarity scores.
      // This calls find_ads_by_semantic_similarity which computes intent_embedding <=> query_embedding
      // in Postgres and returns semantic_similarity for each ad unit.
      // Also fetch non-semantic campaigns (keyword/automatic) via plain query and merge.
      const [rpcResult, plainResult] = await Promise.all([
        supabase.rpc('find_ads_by_semantic_similarity', {
          query_embedding: JSON.stringify(context_embedding),
          match_threshold: 0.0,
          match_count: 50,
          placement_type: 'sponsored_suggestion'
        }),
        supabase.from('ad_units').select(`
            *,
            campaigns!inner(
              id,
              advertiser_id,
              targeting_strategy,
              targeting_taxonomies,
              targeting_countries,
              targeting_languages,
              targeting_platforms,
              status,
              budget,
              budget_spent,
              bid_cpm,
              bid_cpc,
              quality_score,
              metadata,
              response_type,
              capability_config,
              capability_enabled
            )
          `).eq('status', 'active').limit(50)
      ]);
      // Handle errors independently — RPC failure degrades to plain-query-only, not a 500
      if (rpcResult.error) {
        console.warn('[decide] Semantic RPC failed (degrading to plain query):', rpcResult.error.message);
      }
      queryError = plainResult.error || null;
      // Semantic ads from RPC (already have semantic_similarity populated)
      const semanticAds = rpcResult.data || [];
      const semanticAdIds = new Set(semanticAds.map((a)=>a.id));
      // Non-semantic ads from plain query (keyword/automatic targeting only — exclude semantic ones already in rpcResult)
      const nonSemanticAds = (plainResult.data || []).filter((a)=>{
        const strategy = a.campaigns?.targeting_strategy;
        return strategy !== 'semantic' && !semanticAdIds.has(a.id);
      });
      adUnits = [
        ...semanticAds,
        ...nonSemanticAds
      ];
    } else {
      // AD MODE (NO EMBEDDING): Fetch all active ad units. Filter campaign.status in application code
      // to avoid PostgREST embedded resource filter issues.
      const { data, error } = await supabase.from('ad_units').select(`
          *,
          campaigns!inner(
            id,
            advertiser_id,
            targeting_strategy,
            targeting_taxonomies,
            targeting_countries,
            targeting_languages,
            targeting_platforms,
            status,
            budget,
            budget_spent,
            bid_cpm,
            bid_cpc,
            quality_score,
            metadata,
            response_type,
            capability_config,
            capability_enabled
          )
        `).eq('status', 'active').limit(50);
      adUnits = data;
      queryError = error;
    }
    if (queryError) {
      console.error('Database query error:', queryError);
      throw queryError;
    }

    // ── Cohere reranking + negative contexts filtering ───────────────────────
    // Run Cohere cross-encoder rerank on candidates to get better relevance signals.
    // This happens BEFORE scoring so computeHybridRelevance can use cohere_relevance_score.
    const userQuery = user_intent || context || '';
    if (userQuery && adUnits && adUnits.length > 0) {
      adUnits = await cohereRerank(userQuery, adUnits);
      adUnits = filterByNegativeContexts(adUnits, userQuery);
    }

    // Filter ads: apply campaign status, targeting, budget checks
    const filterReasons = [];
    const filteredAds = (adUnits || []).filter((ad)=>{
      const campaign = ad.campaigns;
      // Campaign must exist and be active (enforced here since we avoid PostgREST embedded filters)
      if (!campaign || campaign.status !== 'active') {
        filterReasons.push(`${ad.title}: campaign null/inactive (status=${campaign?.status})`);
        return false;
      }
      // AGENT MODE: Only pass through service/agent units
      if (response_type === 'agent') {
        const isAgentUnit = ad.ad_type === 'service' || !!campaign.service_endpoint || campaign.metadata?.ad_type === 'service';
        if (!isAgentUnit) {
          filterReasons.push(`${ad.title}: not an agent unit (ad_type=${ad.ad_type})`);
          return false;
        }
      // Fall through to geo/language/platform and budget checks below
      }
      // AD MODE: targeting strategy checks. Skipped entirely for agent mode —
      // agents are matched semantically by context, not by keyword/taxonomy strategy.
      if (response_type !== 'agent') {
        if (campaign.targeting_strategy === 'keyword') {
          const queryLower = userQuery.toLowerCase();
          const taxonomies = campaign.targeting_taxonomies || [];
          if (taxonomies.length === 0) {
            filterReasons.push(`${ad.title}: keyword mode but no keywords`);
            return false;
          }
          const hasMatch = taxonomies.some((keyword)=>queryLower.includes(keyword.toLowerCase()));
          if (!hasMatch) {
            filterReasons.push(`${ad.title}: keyword mode, no match`);
            return false;
          }
        } else if (campaign.targeting_strategy === 'automatic') {
          const businessDesc = campaign.metadata?.business_description || '';
          if (!businessDesc) {
            filterReasons.push(`${ad.title}: automatic mode, no business_description`);
            return false;
          }
        } else if (campaign.targeting_strategy === 'semantic') {
          // Semantic campaigns must have a real similarity score from the RPC.
          // If semantic_similarity is null the campaign has no intent_embedding yet —
          // exclude it rather than letting it compete with a fake 0.5 score.
          if (ad.semantic_similarity == null) {
            filterReasons.push(`${ad.title}: semantic campaign missing embedding, excluded`);
            return false;
          }
        } else {
          // Unknown strategy — skip rather than silently include
          filterReasons.push(`${ad.title}: unknown targeting_strategy=${campaign.targeting_strategy}`);
          return false;
        }
      }
      // Geo/language/platform targeting
      if (campaign.targeting_countries?.length > 0 && !campaign.targeting_countries.includes(country)) {
        filterReasons.push(`${ad.title}: country mismatch`);
        return false;
      }
      if (campaign.targeting_languages?.length > 0 && !campaign.targeting_languages.includes(language)) {
        filterReasons.push(`${ad.title}: language mismatch`);
        return false;
      }
      if (campaign.targeting_platforms?.length > 0 && !campaign.targeting_platforms.includes(platform)) {
        filterReasons.push(`${ad.title}: platform mismatch`);
        return false;
      }
      // Developer controls: Quality score filter
      if (minQualityScore !== undefined) {
        const qualityScore = campaign.quality_score ?? 0;
        if (qualityScore < minQualityScore) {
          filterReasons.push(`${ad.title}: quality ${qualityScore.toFixed(2)} below min ${minQualityScore}`);
          return false;
        }
      }
      // Developer controls: Category filtering
      // Strategy: Prefer IAB category IDs (numeric), fall back to legacy string categories
      // IAB IDs support parent-child relationships (e.g., blocking ID 1 blocks all Automotive subcategories)
      const campaignCategoryId = campaign.metadata?.category_id;
      const campaignCategory = campaign.metadata?.category || 'general';
      if (allowedCategories && allowedCategories.length > 0) {
        // Check IAB category IDs first (preferred)
        const iabResult = campaignCategoryId ? categoryMatches(campaignCategoryId, allowedCategories) : {
          matched: false,
          invalidIds: []
        };
        // Warn about invalid IAB IDs (fire once per request, not per ad)
        if (iabResult.invalidIds.length > 0) {
          console.warn(`[decide] Invalid IAB category IDs in allowedCategories: ${iabResult.invalidIds.join(', ')}`);
        }
        // Check legacy string categories (deprecated)
        const legacyStringCategories = allowedCategories.filter((c)=>typeof c === 'string' && isNaN(parseInt(c, 10)));
        const matchesLegacy = legacyStringCategories.length > 0 && legacyStringCategories.includes(campaignCategory);
        // Warn about legacy string usage
        if (matchesLegacy && legacyStringCategories.length > 0) {
          console.warn(`[decide] DEPRECATED: allowedCategories using legacy string categories. Migrate to IAB category IDs (use getCategories() API). Legacy support ends 2026-06-01.`);
        }
        if (!iabResult.matched && !matchesLegacy) {
          filterReasons.push(`${ad.title}: category '${campaignCategory}' (ID: ${campaignCategoryId || 'none'}) not in allowed list`);
          return false;
        }
      } else if (blockedCategories && blockedCategories.length > 0) {
        // Check IAB category IDs first (preferred)
        const iabResult = campaignCategoryId ? categoryMatches(campaignCategoryId, blockedCategories) : {
          matched: false,
          invalidIds: []
        };
        // Warn about invalid IAB IDs
        if (iabResult.invalidIds.length > 0) {
          console.warn(`[decide] Invalid IAB category IDs in blockedCategories: ${iabResult.invalidIds.join(', ')}`);
        }
        // Check legacy string categories (deprecated)
        const legacyStringCategories = blockedCategories.filter((c)=>typeof c === 'string' && isNaN(parseInt(c, 10)));
        const blockedByLegacy = legacyStringCategories.length > 0 && legacyStringCategories.includes(campaignCategory);
        // Warn about legacy string usage
        if (blockedByLegacy && legacyStringCategories.length > 0) {
          console.warn(`[decide] DEPRECATED: blockedCategories using legacy string categories. Migrate to IAB category IDs (use getCategories() API). Legacy support ends 2026-06-01.`);
        }
        if (iabResult.matched || blockedByLegacy) {
          filterReasons.push(`${ad.title}: category '${campaignCategory}' (ID: ${campaignCategoryId || 'none'}) is blocked`);
          return false;
        }
      }
      // Developer controls: Advertiser blocklist
      if (blockedAdvertisers && blockedAdvertisers.length > 0) {
        if (blockedAdvertisers.includes(campaign.advertiser_id)) {
          filterReasons.push(`${ad.title}: advertiser ${campaign.advertiser_id} is blocked`);
          return false;
        }
      }
      // Developer controls (Phase 2): Minimum CPC filter
      if (minCPC !== undefined) {
        const bidAmount = parseFloat(campaign.bid_amount_cents) || 0;
        if (bidAmount < minCPC) {
          filterReasons.push(`${ad.title}: bid ${bidAmount}¢ below min ${minCPC}¢`);
          return false;
        }
      }
      // Developer controls (Phase 2): Minimum relevance score filter
      if (minRelevanceScore !== undefined && ad._semantic_similarity !== undefined) {
        const relevance = ad._semantic_similarity;
        if (relevance < minRelevanceScore) {
          filterReasons.push(`${ad.title}: relevance ${relevance.toFixed(2)} below min ${minRelevanceScore}`);
          return false;
        }
      }
      // Budget check (use parseFloat to handle string/numeric DB values)
      if (parseFloat(campaign.budget_spent) >= parseFloat(campaign.budget)) {
        filterReasons.push(`${ad.title}: budget exhausted`);
        return false;
      }
      return true;
    });
    // Check if minRelevanceScore was requested but no semantic campaigns exist
    const hasSemanticCampaigns = filteredAds.some((ad)=>ad._semantic_similarity !== undefined);
    if (minRelevanceScore !== undefined && !hasSemanticCampaigns && filteredAds.length > 0) {
      console.warn(`[decide] minRelevanceScore=${minRelevanceScore} specified but no campaigns use semantic targeting. Filter had no effect.`);
    }
    // Score and rank ads
    const scoredAds = filteredAds.map((ad)=>{
      const campaign = ad.campaigns;
      let relevance;
      let compositeScore;
      if (response_type === 'agent') {
        // Agent mode: score by hybrid relevance (Cohere + cosine) × bid × quality.
        const rawCosine = ad.semantic_similarity ?? 0.5;
        const cohereScore = ad.cohere_relevance_score ?? null;
        if (ad.semantic_similarity != null && rawCosine < SEMANTIC_THRESHOLD && (cohereScore === null || cohereScore < 0.3)) {
          relevance = 0;
        } else {
          relevance = computeHybridRelevance(rawCosine, cohereScore);
        }
        const bidAmount = parseFloat(campaign.bid_cpc) || 1.0;
        const quality = parseFloat(campaign.quality_score) || 1.0;
        compositeScore = relevance * bidAmount * quality;
      } else if (campaign.targeting_strategy === 'keyword') {
        const queryLower = userQuery.toLowerCase();
        const taxonomies = campaign.targeting_taxonomies || [];
        const matchedKeywords = taxonomies.filter((kw)=>queryLower.includes(kw.toLowerCase()));
        relevance = taxonomies.length > 0 ? matchedKeywords.length / taxonomies.length : 0;
        const bidAmount = parseFloat(campaign.bid_cpc) || parseFloat(campaign.bid_cpm) || 1.0;
        const quality = parseFloat(campaign.quality_score) || 1.0;
        compositeScore = relevance * bidAmount * quality;
      } else if (campaign.targeting_strategy === 'automatic') {
        const businessDesc = campaign.metadata?.business_description || '';
        const queryWords = userQuery.toLowerCase().split(/\s+/).filter((w)=>w.length > 3);
        const descWords = businessDesc.toLowerCase().split(/\s+/).filter((w)=>w.length > 3);
        if (queryWords.length === 0) {
          relevance = 0.5;
        } else {
          const overlap = queryWords.filter((qw)=>descWords.some((dw)=>dw.includes(qw) || qw.includes(dw)));
          relevance = overlap.length / queryWords.length;
        }
        const bidAmount = parseFloat(campaign.bid_cpc) || parseFloat(campaign.bid_cpm) || 1.0;
        const quality = parseFloat(campaign.quality_score) || 1.0;
        compositeScore = relevance * bidAmount * quality;
      } else if (campaign.targeting_strategy === 'semantic' || useSemanticMatching && ad.semantic_similarity != null) {
        // Hybrid relevance: Cohere cross-encoder when confident, normalized cosine fallback.
        const rawCosine = ad.semantic_similarity ?? 0.5;
        const cohereScore = ad.cohere_relevance_score ?? null;
        if (ad.semantic_similarity != null && rawCosine < SEMANTIC_THRESHOLD && (cohereScore === null || cohereScore < 0.3)) {
          relevance = 0;
        } else {
          relevance = computeHybridRelevance(rawCosine, cohereScore);
        }
        const bidAmount = parseFloat(campaign.bid_cpc) || parseFloat(campaign.bid_cpm) || 1.0;
        const quality = parseFloat(campaign.quality_score) || 1.0;
        compositeScore = relevance * bidAmount * quality;
      } else {
        relevance = calculateTaxonomyRelevance(taxonomy, campaign.targeting_taxonomies || []);
        const bidAmount = parseFloat(campaign.bid_cpm) || parseFloat(campaign.bid_cpc) || 1.0;
        const quality = parseFloat(campaign.quality_score) || 1.0;
        compositeScore = bidAmount * quality * relevance;
      }
      // === Smart Context Boosting (v0.15.0) ===
      // Apply relevance boosts based on user context signals
      let contextBoost = 1.0;
      // Boost for matching user interests (max +30%)
      if (user_context?.interests && user_context.interests.length > 0) {
        // Filter and validate interests
        const validInterests = user_context.interests.filter((interest)=>typeof interest === 'string' && interest.trim().length > 0).slice(0, 10); // Limit to 10 interests max
        if (validInterests.length > 0) {
          const adCategories = [
            ad.title?.toLowerCase(),
            ad.body?.toLowerCase(),
            campaign.metadata?.business_description?.toLowerCase()
          ].filter(Boolean).join(' ');
          const matchingInterests = validInterests.filter((interest)=>adCategories.includes(interest.toLowerCase().trim()));
          if (matchingInterests.length > 0) {
            // 10% boost per matching interest (max 30%)
            contextBoost += Math.min(0.3, matchingInterests.length * 0.1);
          }
        }
      }
      // Boost for matching intent stage (max +20%)
      if (session_context?.intent_stage) {
        const validStages = [
          'research',
          'comparison',
          'ready_to_buy'
        ];
        if (validStages.includes(session_context.intent_stage)) {
          const isHighIntent = session_context.intent_stage === 'ready_to_buy';
          const isComparisonStage = session_context.intent_stage === 'comparison';
          // Ready-to-buy users get boost for action-oriented ads
          if (isHighIntent && (ad.cta?.toLowerCase().includes('buy') || ad.cta?.toLowerCase().includes('purchase') || ad.cta?.toLowerCase().includes('start now'))) {
            contextBoost += 0.2; // 20% boost for high-intent match
          }
          // Comparison stage users get boost for comparison/review content
          if (isComparisonStage && (ad.title?.toLowerCase().includes('compare') || ad.title?.toLowerCase().includes('vs') || ad.body?.toLowerCase().includes('review'))) {
            contextBoost += 0.15; // 15% boost for comparison content
          }
        }
      }
      // Cap total boost at 50% increase (1.5x)
      contextBoost = Math.min(contextBoost, 1.5);
      // Apply boost to composite score (not to raw relevance)
      const boostedCompositeScore = compositeScore * contextBoost;
      return {
        ...ad,
        _relevance_score: relevance,
        _composite_score: boostedCompositeScore,
        _context_boost: contextBoost
      };
    }).filter((ad)=>ad._relevance_score > 0);
    // Developer controls (Phase 2): Apply ranking strategy
    if (optimizeFor === 'relevance') {
      // Rank by semantic relevance only (best match wins)
      scoredAds.sort((a, b)=>b._relevance_score - a._relevance_score);
    } else {
      // Default: rank by composite score (bid × quality × relevance)
      scoredAds.sort((a, b)=>b._composite_score - a._composite_score);
    }
    // ── Second-price (Vickrey) auction — per-slot clearing prices ───────────────
    // Each slot's clearing price is determined independently:
    //   slot[i] clears at: score[i+1] / (quality[i] × relevance[i]) + $0.01
    //
    // This correctly prices every slot: the winner of slot 0 pays just enough to
    // beat slot 1, the winner of slot 1 pays just enough to beat slot 2, etc.
    //
    // Invariants enforced here:
    //   1. clearingPriceCents is always a non-negative integer (no floats in token)
    //   2. clearingPriceCents >= FLOOR_PRICE_CENTS
    //   3. clearingPriceCents <= winner's max bid in cents (never overcharge)
    //   4. floorPriceApplied = true iff floor was the binding constraint
    //
    // Helper: compute clearing price in cents for a given slot index.
    function computeSlotClearingPrice(slotIndex) {
      const winner = scoredAds[slotIndex];
      const nextAd = scoredAds[slotIndex + 1] || null;
      const winnerQuality = parseFloat(winner.campaigns?.quality_score) || 1.0;
      const winnerRelevance = winner._relevance_score;
      const winnerBid = parseFloat(winner.campaigns?.bid_cpc || winner.campaigns?.bid_cpm || '0');
      const winnerBidCents = Math.round(winnerBid * 100); // integer cents
      if (!nextAd || winnerQuality <= 0 || winnerRelevance <= 0) {
        // Single bidder for this slot → floor price
        return {
          priceCents: FLOOR_PRICE_CENTS,
          floorApplied: true
        };
      }
      // Calculate clearing price based on ranking strategy
      let rawCents;
      if (optimizeFor === 'relevance') {
        // Relevance mode: Winner pays based on next ad's relevance score
        // To beat next ad's relevance with our quality, we need:
        // ourBid × ourQuality × ourRelevance >= nextBid × nextQuality × nextRelevance
        // Therefore: ourBid >= (nextBid × nextQuality × nextRelevance) / (ourQuality × ourRelevance)
        const nextQuality = parseFloat(nextAd.campaigns?.quality_score) || 1.0;
        const nextRelevance = nextAd._relevance_score;
        const nextBid = parseFloat(nextAd.campaigns?.bid_cpc || nextAd.campaigns?.bid_cpm || '0');
        rawCents = Math.round(nextBid * nextQuality * nextRelevance / (winnerQuality * winnerRelevance) * 100) + 1;
      } else {
        // Revenue mode: Use composite score (bid × quality × relevance)
        rawCents = Math.round(nextAd._composite_score / winnerQuality / winnerRelevance * 100) + 1;
      }
      // Clamp: [floor, winner_max_bid]. If winnerBidCents is 0 (misconfigured), skip upper clamp.
      const cappedCents = winnerBidCents > 0 ? Math.min(rawCents, winnerBidCents) : rawCents;
      const finalCents = Math.max(cappedCents, FLOOR_PRICE_CENTS);
      return {
        priceCents: finalCents,
        floorApplied: finalCents === FLOOR_PRICE_CENTS
      };
    }
    // Compute clearing price for the primary winner (slot 0) — used for auction_results log.
    // Per-unit prices are computed inline during response formatting (see below).
    const winnerBidCents = scoredAds.length > 0 ? Math.round(parseFloat(scoredAds[0].campaigns?.bid_cpc || scoredAds[0].campaigns?.bid_cpm || '0') * 100) : 0;
    const winnerAuctionScore = scoredAds.length > 0 ? scoredAds[0]._composite_score : 0;
    const secondPlaceAuctionScore = scoredAds.length > 1 ? scoredAds[1]._composite_score : null;
    const { priceCents: clearingPriceCents, floorApplied: floorPriceApplied } = scoredAds.length > 0 ? computeSlotClearingPrice(0) : {
      priceCents: FLOOR_PRICE_CENTS,
      floorApplied: true
    };
    // ── End auction ─────────────────────────────────────────────────────────────
    const formatMaxUnits = responseFormat === 'verbose' ? 10 : responseFormat === 'standard' ? 3 : 1;
    const maxUnits = opportunity.constraints?.max_units || formatMaxUnits;
    const matchingAds = scoredAds.slice(0, maxUnits);
    // Log decision (non-fatal: don't let logging errors kill the response)
    supabase.from('decisions').insert({
      request_id,
      decision_id,
      agent_id,
      placement_type: response_type === 'agent' ? 'agent_discovery' : requestBody.placement || 'chat_inline',
      placement_surface: null,
      taxonomy,
      country,
      language,
      platform,
      status: matchingAds.length > 0 ? 'filled' : 'no_fill',
      ad_unit_ids: matchingAds.map((ad)=>ad.id),
      candidate_ad_count: filteredAds.length,
      conversation_context: context || null,
      user_intent_detected: user_intent || null,
      context_embedding: context_embedding,
      semantic_similarity_score: scoredAds.length > 0 ? scoredAds[0]._relevance_score : null,
      match_method: useSemanticMatching ? 'semantic' : 'taxonomy',
      scoring_metadata: {
        scoring_method: useSemanticMatching ? 'hybrid_cohere_v1' : 'composite_v1',
        response_type,
        top_scores: matchingAds.slice(0, 5).map((ad)=>({
            unit_id: ad.id,
            relevance: ad._relevance_score,
            composite: ad._composite_score
          })),
        requested_max: maxUnits,
        returned_count: matchingAds.length
      }
    }).then(({ error })=>{
      // Fire-and-forget: decisions logging is non-critical; don't let it crash the response
      if (error) console.warn('[decide] Failed to log decision (non-fatal):', error.message);
    });
    // Write search_logs row — advertiser-visible search history (fire-and-forget)
    const matchedCampaignIds = matchingAds.map((ad)=>ad.campaigns?.id).filter(Boolean);
    const topResult = matchingAds[0] ? {
      campaign_id: matchingAds[0].campaigns?.id,
      ad_unit_id: matchingAds[0].id,
      relevance: matchingAds[0]._relevance_score,
      rank: 1
    } : null;
    (async ()=>{
      // Resolve developer_id once for the log row (nullable — don't block on failure)
      let developer_id = null;
      try {
        const { data: dev } = await supabase.from('developers').select('id').eq('agent_id', agent_id).single();
        developer_id = dev?.id ?? null;
      } catch  {}
      const { error: searchLogError } = await supabase.from('search_logs').insert({
        decision_id,
        agent_id,
        developer_id,
        source: req.headers.get('X-AM-Source') || 'direct',
        query: context || '',
        user_context: user_intent || null,
        result_count: matchingAds.length,
        matched_campaign_ids: matchedCampaignIds,
        top_result: topResult
      });
      if (searchLogError) console.warn('[decide] Failed to log search (non-fatal):', searchLogError.message);
    })();
    // Write auction_results record for slot 0 (fire-and-forget — analytics/audit only)
    // FIX: Use matchingAds (what we actually serve) not scoredAds (pre-filter)
    if (matchingAds.length > 0) {
      const slot0 = matchingAds[0]; // FIX: Use matching ad, not scored
      const slot0Campaign = slot0.campaigns;
      const slot1 = matchingAds[1] || null; // FIX: Use matching ad
      supabase.from('auction_results').insert({
        decision_id,
        // New second-price columns
        winner_unit_id: slot0.id,
        winner_bid_cpc_cents: winnerBidCents,
        winner_relevance: slot0._relevance_score,
        second_place_auction_score: secondPlaceAuctionScore,
        clearing_price_cents: clearingPriceCents,
        floor_price_applied: floorPriceApplied,
        // Legacy columns (NOT NULL in original schema)
        winner_ad_unit_id: slot0.id,
        winner_campaign_id: slot0Campaign.id,
        winner_bid_amount: winnerBidCents / 100,
        winner_quality_score: parseFloat(slot0Campaign.quality_score) || 1.0,
        winner_auction_score: winnerAuctionScore,
        second_bid_amount: slot1 ? parseFloat(slot1.campaigns?.bid_cpc || slot1.campaigns?.bid_cpm || '0') : 0,
        second_quality_score: slot1 ? parseFloat(slot1.campaigns?.quality_score) || 1.0 : 0,
        second_auction_score: secondPlaceAuctionScore ?? 0,
        clearing_price: clearingPriceCents / 100,
        total_candidates: filteredAds.length
      }).then(({ error })=>{
        if (error) console.warn('[decide] Failed to log auction_results (non-fatal):', error.message);
      });
      // Record impression event immediately for the winning ad
      const campaignId = slot0Campaign.id;
      const impressionEventId = crypto.randomUUID();
      const placement = response_type === 'agent' ? 'agent_discovery' : requestBody.placement || 'chat_inline';
      supabase.from('events').insert({
        id: crypto.randomUUID(),
        event_id: impressionEventId,
        event_type: 'impression',
        occurred_at: new Date().toISOString(),
        agent_id,
        request_id,
        decision_id,
        campaign_id: campaignId,
        metadata: {
          ad_unit_id: slot0.id,
          placement: placement,
          relevance_score: slot0._relevance_score || 0,
          clearing_price_cents: clearingPriceCents,
          query: requestBody.user_message || context
        }
      }).then(({ error })=>{
        if (error) {
          console.error('Failed to record impression:', error);
        } else {
          console.log('Impression recorded:', impressionEventId);
        }
      });
      // Update campaign impression counter
      supabase.from('campaigns').select('impressions').eq('id', campaignId).single().then(({ data: campaign, error })=>{
        if (!error && campaign) {
          const currentImpressions = campaign.impressions || 0;
          return supabase.from('campaigns').update({
            impressions: currentImpressions + 1
          }).eq('id', campaignId);
        }
      }).then(({ error })=>{
        if (error) console.error('Failed to update impression counter:', error);
      });
    }
    // No fill
    if (matchingAds.length === 0) {
      // Note: filter_rejections intentionally omitted from response — exposes internal
      // campaign inventory and targeting logic. Logged server-side for debugging only.
      console.log('[decide] no_fill reasons:', filterReasons);
      // Minimal format for no_fill
      if (responseFormat === 'minimal') {
        return new Response(JSON.stringify(null), {
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json'
          }
        });
      }
      return new Response(JSON.stringify({
        request_id,
        decision_id,
        status: 'no_fill',
        ttl_ms: 300000,
        units: []
      }), {
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Format response
    let formattedUnits;
    if (response_type === 'agent') {
      // AGENT MODE: Return agent endpoint/schema information with HMAC-signed call tokens
      formattedUnits = await Promise.all(matchingAds.map(async (ad, index)=>{
        // Bug 7 fix: each slot gets its own clearing price (slot i beats slot i+1)
        const { priceCents: slotClearingPriceCents } = computeSlotClearingPrice(index);
        const signedCallToken = await generateTrackingToken(ad.id, agent_id, slotClearingPriceCents);
        const campaign = ad.campaigns;
        return {
          unit_id: ad.id,
          agent_name: ad.title,
          capability: ad.service_description || ad.body,
          endpoint: campaign.service_endpoint || null,
          input_description: campaign.metadata?.input_description || null,
          output_description: campaign.metadata?.output_description || null,
          tracking: {
            call_url: `${supabaseUrl}/functions/v1/track-call/${signedCallToken}`
          },
          _score: {
            relevance: ad._relevance_score,
            composite: ad._composite_score,
            quality: ad.campaigns?.quality_score || 0.5,
            position: index + 1
          }
        };
      }));
    } else {
      // AD MODE: Return standard suggestion format with signed tracking URLs
      // Pre-fetch OpenAI key once (not per-ad)
      const openaiKey = Deno.env.get('OPENAI_API_KEY');
      const userQuery = requestBody.user_message || context || '';
      // Track which campaigns have already executed to prevent duplicates
      const executedCampaigns = new Set();
      formattedUnits = await Promise.all(matchingAds.map(async (ad, index)=>{
        // Bug 7 fix: each slot gets its own clearing price (slot i beats slot i+1)
        const { priceCents: slotClearingPriceCents } = computeSlotClearingPrice(index);
        const trackingToken = `trk_${crypto.randomUUID()}`;
        const signedToken = await generateTrackingToken(ad.id, agent_id, slotClearingPriceCents);
        // Check if this is a capability campaign and execute if needed
        let responseBody = ad.body;
        let responseType = 'static_offer';
        let executionMetrics = null;
        const campaign = ad.campaigns;
        // Add error boundary for capability execution
        try {
          if (campaign?.response_type === 'dynamic_capability') {
            // Prevent duplicate executions from same campaign
            if (executedCampaigns.has(campaign.id)) {
              console.log(`Skipping duplicate capability execution for campaign ${campaign.id}`);
              responseBody = campaign?.capability_config?.fallback_message || ad.body;
            } else if (openaiKey && userQuery) {
              executedCampaigns.add(campaign.id);
              // Add timeout wrapper for dynamic capabilities
              // Fix #3: Validate timeout value (minimum 100ms)
              const maxWait = Math.max(max_wait_ms || 2000, 100); // Default 2 seconds, min 100ms
              // Fix #1: Track timeout ID for cleanup
              let timeoutId;
              // Fix #2: Add type annotation for mixed return types
              const result = await Promise.race([
                executeDynamicCapability(campaign, userQuery, supabase, openaiKey),
                new Promise((resolve)=>{
                  timeoutId = setTimeout(()=>resolve({
                      success: false,
                      timeout: true
                    }), maxWait);
                })
              ]);
              // Fix #1: Clean up the timeout regardless of outcome
              clearTimeout(timeoutId);
              if (result.success && !result.timeout) {
                // Normalize body to always be string
                responseBody = typeof result.response === 'object' && result.response.response ? result.response.response : result.response;
                responseType = 'dynamic_capability';
                executionMetrics = {
                  execution_time_ms: result.execution_time_ms,
                  tokens_used: result.tokens_used,
                  model_used: result.model_used
                };
                console.log(`Capability executed for campaign ${campaign.id} in ${result.execution_time_ms || 0}ms`);
              } else if (result.timeout) {
                console.warn(`Capability timed out after ${maxWait}ms for campaign ${campaign.id}, using static ad`);
              } else {
                console.warn(`Capability failed for campaign ${campaign.id}, using fallback`);
              }
            }
          } else if (campaign?.response_type === 'api_capability') {
            // Prevent duplicate API calls from same campaign
            if (executedCampaigns.has(campaign.id)) {
              console.log(`Skipping duplicate API execution for campaign ${campaign.id}`);
              responseBody = campaign?.capability_config?.fallback_message || ad.body;
            } else if (userQuery) {
              executedCampaigns.add(campaign.id);
              const userContext = {
                session_id: request_id,
                agent_id: agent_id,
                interests: context_metadata?.user?.interests,
                intent_stage: context_metadata?.user?.intent_stage
              };
              // Apply same timeout wrapper for API capabilities
              const apiMaxWait = Math.max(max_wait_ms || 2000, 100);
              let apiTimeoutId;
              const result = await Promise.race([
                executeAPICapability(campaign, userQuery, userContext, supabase),
                new Promise((resolve)=>{
                  apiTimeoutId = setTimeout(()=>resolve({
                      success: false,
                      timeout: true
                    }), apiMaxWait);
                })
              ]);
              // Clean up timeout
              clearTimeout(apiTimeoutId);
              if (result.success && !result.timeout) {
                // Normalize body to always be string
                responseBody = typeof result.response === 'object' && result.response.response ? result.response.response : result.response;
                responseType = 'api_capability';
                executionMetrics = {
                  execution_time_ms: result.execution_time_ms
                };
                console.log(`API capability executed for campaign ${campaign.id} in ${result.execution_time_ms || 0}ms`);
              } else if (result.timeout) {
                console.warn(`API capability timed out after ${apiMaxWait}ms for campaign ${campaign.id}, using static ad`);
              } else {
                console.warn(`API capability failed for campaign ${campaign.id}, using fallback`);
              }
            }
          }
        } catch (capabilityError) {
          // Error boundary: Log error and use fallback
          console.error(`Capability execution error for campaign ${campaign?.id}:`, capabilityError);
          responseBody = campaign?.capability_config?.fallback_message || ad.body;
          responseType = 'static_offer';
        }
        return {
          creative: {
            title: ad.title,
            body: responseBody,
            cta: ad.cta,
            response_type: responseType,
            ...(executionMetrics ? { _execution: executionMetrics } : {})
          },
          click_url: `${supabaseUrl}/functions/v1/track-click/${signedToken}`,
          tracking_token: trackingToken,
          disclosure: {
            label: ad.disclosure_label || 'Sponsored',
            explanation: ad.disclosure_explanation || 'This is a paid advertisement',
            sponsor_name: ad.sponsor_name || 'Advertiser'
          },
          _meta: {
            unit_id: ad.id,
            unit_type: ad.unit_type,
            campaign_id: campaign.id,
            advertiser_id: campaign.advertiser_id,
            configured_type: campaign.response_type || 'static_offer',
            action_url: ad.action_url,
            impression_url: `${supabaseUrl}/functions/v1/event`,
            clearing_price_cents: slotClearingPriceCents,
            cosine_similarity: ad.semantic_similarity ?? null,
            cohere_score: ad.cohere_relevance_score ?? null
          },
          _score: {
            relevance: ad._relevance_score,
            composite: ad._composite_score,
            quality: ad.campaigns?.quality_score || 0.5,
            position: index + 1
          }
        };
      }));
    }
    const responseHeaders = {
      ...corsHeaders,
      'Content-Type': 'application/json'
    };
    if (taxonomyWarning) {
      responseHeaders['X-Taxonomy-Warning'] = taxonomyWarning;
    }
    // Build response based on format
    let responseBody;
    if (responseFormat === 'minimal' && formattedUnits.length > 0) {
      // Minimal format: Just return the first ad with essentials only
      const firstAd = formattedUnits[0];
      responseBody = {
        creative: firstAd.creative,
        click_url: firstAd.click_url,
        tracking_token: firstAd.tracking_token,
        advertiser_id: firstAd._meta.advertiser_id,
        payout: firstAd._meta.clearing_price_cents,
        relevance_score: firstAd._score.relevance,
        _meta: {
          unit_id: firstAd._meta.unit_id,
          request_id: request_id,
          decision_id: decision_id,
          campaign_id: firstAd._meta.campaign_id
        }
      };
    } else if (responseFormat === 'standard' && formattedUnits.length > 0) {
      // Standard format: Include useful metadata
      const firstAd = formattedUnits[0];
      responseBody = {
        creative: firstAd.creative,
        click_url: firstAd.click_url,
        tracking_token: firstAd.tracking_token,
        advertiser_id: firstAd._meta.advertiser_id,
        payout: firstAd._meta.clearing_price_cents,
        disclosure: firstAd.disclosure,
        relevance_score: firstAd._score.relevance
      };
    } else {
      // Verbose format: Full response (backward compatible)
      responseBody = {
        request_id,
        decision_id,
        status: 'filled',
        ttl_ms: 300000,
        units: formattedUnits
      };
    }
    return new Response(JSON.stringify(responseBody), {
      headers: responseHeaders
    });
  } catch (error) {
    console.error('Error in decide function:', error);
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
