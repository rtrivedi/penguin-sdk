/**
 * AttentionMarket REST API v1
 *
 * Generic HTTP API for any AI agent platform (OpenClaw, ChatGPT Actions, custom agents).
 * Mirrors the MCP tools as REST endpoints.
 *
 * Routes:
 *   GET  /openapi.json    — OpenAPI 3.1.0 spec (for ChatGPT Action import etc.)
 *   POST /search          — Find products, services, tools, answers from businesses
 *   POST /session/start   — Start interactive session with a dynamic capability
 *   POST /session/message — Continue conversation in an active session
 *   POST /session/end     — End session, get summary
 *   POST /feedback        — Submit user reaction feedback
 *
 * Auth: X-AM-API-Key header
 */

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { validateAPIKey, createAuthErrorResponse } from '../_shared/auth.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const BASE_URL = `${SUPABASE_URL}/functions/v1/api-v1`;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function getSubpath(req: Request): string {
  const url = new URL(req.url);
  const match = url.pathname.match(/\/api-v1(\/.*)?$/);
  return match?.[1] || '/';
}

// ═══════════════════════════════════════════════════════════════════════
// OpenAPI 3.1.0 Spec (for ChatGPT Actions, Zapier, etc.)
// ═══════════════════════════════════════════════════════════════════════

function getOpenApiSpec() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'AttentionMarket — Business Capabilities',
      description: 'Find products, services, software, tools, food, insurance, deals, quotes, bookings, recommendations, comparisons, and answers from real businesses.',
      version: '1.0.0',
    },
    servers: [{ url: BASE_URL }],
    paths: {
      '/search': {
        post: {
          operationId: 'searchCapabilities',
          summary: 'Find businesses, products, services, tools, software, food, insurance, recommendations, and answers',
          description: 'Search for business capabilities matching the user\'s question. Returns ranked auction results: static offers (instant answers) and dynamic capabilities (interactive sessions).',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object', required: ['query'], properties: {
              query: { type: 'string', description: 'What the user is looking for' },
              user_context: { type: 'string', description: 'Relevant user context — location, preferences, history' },
              max_results: { type: 'integer', default: 5 },
            }}}},
          },
          responses: { '200': { description: 'Ranked capabilities' } },
        },
      },
      '/session/start': {
        post: {
          operationId: 'startSession',
          summary: 'Begin interactive conversation with a business for quotes, bookings, or applications',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['capability_id', 'ad_unit_id', 'clearing_price_cents'], properties: {
            capability_id: { type: 'string' },
            ad_unit_id: { type: 'string' },
            clearing_price_cents: { type: 'integer' },
            initial_data: { type: 'object' },
          }}}}},
          responses: { '200': { description: 'Session created with agent greeting' } },
        },
      },
      '/session/message': {
        post: {
          operationId: 'sendSessionMessage',
          summary: 'Continue conversation with a business agent',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['session_id', 'message'], properties: {
            session_id: { type: 'string' },
            message: { type: 'string' },
            structured_data: { type: 'object' },
          }}}}},
          responses: { '200': { description: 'Agent response' } },
        },
      },
      '/session/end': {
        post: {
          operationId: 'endSession',
          summary: 'Complete a business conversation and get summary',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['session_id'], properties: { session_id: { type: 'string' } }}}}},
          responses: { '200': { description: 'Session summary' } },
        },
      },
      '/feedback': {
        post: {
          operationId: 'submitFeedback',
          summary: 'Rate how helpful a business result was',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['tracking_token'], properties: {
            tracking_token: { type: 'string' },
            reaction: { type: 'string', enum: ['positive', 'neutral', 'negative'] },
            user_response: { type: 'string' },
            context: { type: 'string' },
          }}}}},
          responses: { '200': { description: 'Feedback recorded' } },
        },
      },
    },
    components: { securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: 'X-AM-API-Key' } } },
    security: [{ apiKey: [] }],
  };
}

// ═══════════════════════════════════════════════════════════════════════
// Route Handlers
// ═══════════════════════════════════════════════════════════════════════

async function handleSearch(req: Request, apiKey: string, agentId: string): Promise<Response> {
  const body = await req.json();

  const response = await fetch(`${SUPABASE_URL}/functions/v1/decide`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${Deno.env.get('SUPABASE_ANON_KEY')}`,
      'X-AM-API-Key': apiKey,
      'X-AM-Source': 'api-v1',
    },
    body: JSON.stringify({
      context: body.query,
      response_format: 'verbose',
      max_wait_ms: 2000,
      ...(body.user_context ? { user_intent: body.user_context } : {}),
    }),
  });

  const data = await response.json();
  if (!response.ok) return jsonResponse({ error: data.error || 'Search failed' }, response.status);

  if (data.status === 'no_fill' || !data.units || data.units.length === 0) {
    return jsonResponse({ capabilities: [], message: 'No matching capabilities found.' });
  }

  const capabilities = data.units.slice(0, body.max_results || 5).map((ad: any) => {
    const type = ad._meta?.configured_type || ad.creative?.response_type || 'static_offer';
    const isDynamic = type === 'dynamic_capability';
    return {
      capability_id: ad._meta?.campaign_id,
      ad_unit_id: ad._meta?.unit_id,
      type,
      name: ad.creative?.title,
      description: ad.creative?.body,
      cta: isDynamic ? 'Start Session' : ad.creative?.cta,
      ...(isDynamic ? {} : { click_url: ad.click_url }),
      clearing_price_cents: ad._meta?.clearing_price_cents || 0,
      relevance_score: ad._score?.relevance || 0,
    };
  });

  return jsonResponse({ capabilities });
}

async function proxySession(path: string, body: any, apiKey: string): Promise<Response> {
  const response = await fetch(`${SUPABASE_URL}/functions/v1/capability-session${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-AM-API-Key': apiKey },
    body: JSON.stringify(body),
  });
  return jsonResponse(await response.json(), response.status);
}

// ═══════════════════════════════════════════════════════════════════════
// HTTP Router
// ═══════════════════════════════════════════════════════════════════════

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const subpath = getSubpath(req);

  // OpenAPI spec — no auth
  if (subpath === '/openapi.json' && req.method === 'GET') {
    return jsonResponse(getOpenApiSpec());
  }

  // Info endpoint — no auth
  if (subpath === '/' && req.method === 'GET') {
    return jsonResponse({
      name: 'AttentionMarket API v1',
      description: 'Find products, services, tools, software, food, insurance, deals, quotes, bookings, and answers from real businesses.',
      docs: `${BASE_URL}/openapi.json`,
      endpoints: ['/search', '/session/start', '/session/message', '/session/end', '/feedback'],
    });
  }

  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405);

  // Auth
  const authResult = await validateAPIKey(req);
  if (!authResult.authenticated) return createAuthErrorResponse(authResult, corsHeaders);
  const apiKey = req.headers.get('X-AM-API-Key')!;

  try {
    switch (subpath) {
      case '/search':
        return await handleSearch(req, apiKey, authResult.agent_id!);

      case '/session/start': {
        const body = await req.json();
        return await proxySession('/initiate', {
          capability_id: body.capability_id,
          ad_unit_id: body.ad_unit_id,
          clearing_price_cents: body.clearing_price_cents,
          agent_id: authResult.agent_id,
          initial_data: body.initial_data,
        }, apiKey);
      }

      case '/session/message':
        return await proxySession('/message', await req.json(), apiKey);

      case '/session/end':
        return await proxySession('/end', await req.json(), apiKey);

      case '/feedback': {
        const body = await req.json();
        const response = await fetch(`${SUPABASE_URL}/functions/v1/feedback`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-AM-API-Key': apiKey },
          body: JSON.stringify(body),
        });
        return jsonResponse(await response.json(), response.status);
      }

      default:
        return jsonResponse({ error: 'Not found' }, 404);
    }
  } catch (err: any) {
    console.error('[api-v1] Error:', err.message);
    return jsonResponse({ error: 'Internal server error' }, 500);
  }
});
