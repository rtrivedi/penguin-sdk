/**
 * Shared utilities for advertiser authentication
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';

// Initialize Supabase client
export function getSupabaseClient() {
  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  return createClient(supabaseUrl, supabaseKey);
}

/**
 * Validate advertiser session token
 *
 * Checks advertiser_tokens table for valid session token:
 * - Token must exist and match
 * - Token type must be 'session'
 * - Token must not be expired
 * - Token must not have been used/invalidated
 *
 * @param sessionToken - Session token from Authorization header
 * @returns {valid, advertiserId?, error?}
 */
export async function validateAdvertiserSession(sessionToken: string): Promise<{
  valid: boolean;
  advertiserId?: string;
  error?: string;
}> {
  const supabase = getSupabaseClient();

  const { data: token, error } = await supabase
    .from('advertiser_tokens')
    .select('advertiser_id, expires_at, used_at')
    .eq('token', sessionToken)
    .eq('token_type', 'session')
    .single();

  if (error || !token) {
    return { valid: false, error: 'Invalid session' };
  }

  if (new Date(token.expires_at) < new Date()) {
    return { valid: false, error: 'Session expired' };
  }

  if (token.used_at) {
    return { valid: false, error: 'Session invalidated' };
  }

  return { valid: true, advertiserId: token.advertiser_id };
}
