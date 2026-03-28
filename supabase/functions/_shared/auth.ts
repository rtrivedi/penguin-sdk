/**
 * Shared authentication utilities for Edge Functions (OPTIMIZED VERSION)
 * FIXES: Performance issue - reduced from 2 queries to 1 query
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';

export interface AuthResult {
  authenticated: boolean;
  agent_id?: string;
  environment?: 'test' | 'live';
  error?: string;
  using_previous_key?: boolean; // For monitoring
}

/**
 * Validate AttentionMarket API key from X-AM-API-Key header
 * OPTIMIZED: Single query instead of two sequential queries
 */
export async function validateAPIKey(req: Request): Promise<AuthResult> {
  const apiKey = req.headers.get('X-AM-API-Key');

  if (!apiKey) {
    return {
      authenticated: false,
      error: 'Missing X-AM-API-Key header. Include: X-AM-API-Key: am_live_... or am_test_...',
    };
  }

  if (!apiKey.startsWith('am_live_') && !apiKey.startsWith('am_test_')) {
    return {
      authenticated: false,
      error: 'Invalid API key format. Must start with am_live_ or am_test_',
    };
  }

  const environment = apiKey.startsWith('am_live_') ? 'live' : 'test';

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabase = createClient(supabaseUrl, supabaseKey);

  const currentColumn = environment === 'live' ? 'api_key_live' : 'api_key_test';
  const previousColumn = environment === 'live' ? 'previous_api_key_live' : 'previous_api_key_test';

  // PERFORMANCE FIX: Single query with OR condition instead of two sequential queries
  const { data: developers, error } = await supabase
    .from('developers')
    .select('agent_id, status, previous_keys_expire_at, api_key_test, api_key_live, previous_api_key_test, previous_api_key_live')
    .or(`${currentColumn}.eq.${apiKey},${previousColumn}.eq.${apiKey}`)
    .limit(1);

  if (error || !developers || developers.length === 0) {
    return {
      authenticated: false,
      error: 'Invalid API key. Agent not found.',
    };
  }

  const developer = developers[0];

  // Determine if using current or previous key
  const usingCurrentKey = developer[currentColumn] === apiKey;
  const usingPreviousKey = !usingCurrentKey && developer[previousColumn] === apiKey;

  if (usingPreviousKey) {
    // Check if previous key is still valid (within grace period)
    const now = new Date();
    const expiresAt = developer.previous_keys_expire_at ? new Date(developer.previous_keys_expire_at) : null;

    if (!expiresAt || now > expiresAt) {
      return {
        authenticated: false,
        error: 'API key expired. Keys were rotated more than 1 hour ago. Please use your new key.',
      };
    }

    console.log('⚠️ Using previous API key (grace period):', {
      agent_id: developer.agent_id,
      expires_in_minutes: Math.round((expiresAt.getTime() - now.getTime()) / 1000 / 60),
    });
  }

  if (developer.status !== 'active') {
    return {
      authenticated: false,
      error: `Agent is ${developer.status}. Contact support@attentionmarket.ai`,
    };
  }

  return {
    authenticated: true,
    agent_id: developer.agent_id,
    environment,
    using_previous_key: usingPreviousKey,
  };
}

export function createAuthErrorResponse(authResult: AuthResult, corsHeaders: Record<string, string>) {
  return new Response(
    JSON.stringify({
      error: 'authentication_failed',
      message: authResult.error,
    }),
    {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    }
  );
}
