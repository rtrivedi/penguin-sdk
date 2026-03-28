/**
 * AttentionMarket API - POST /v1/validate-reset-token
 *
 * Validate password reset token (before showing reset form)
 *
 * Input: { token }
 * Output: { valid: true }
 *
 * Deploy: supabase functions deploy validate-reset-token
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { getCorsHeaders } from '../_shared/cors.ts';
import { getSupabaseClient } from '../_shared/developer-auth.ts';
// // const corsHeaders = {
//   'Access-Control-Allow-Origin': '*',
//   'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
// };
serve(async (req)=>{
  const corsHeaders = getCorsHeaders(req);
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    const supabase = getSupabaseClient();
    const body = await req.json();
    const { token } = body;
    if (!token) {
      return new Response(JSON.stringify({
        error: 'Missing required field: token'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Find and validate token
    const { data: tokenData, error: tokenError } = await supabase.from('developer_tokens').select('expires_at, used_at').eq('token', token).eq('token_type', 'password_reset').single();
    if (tokenError || !tokenData) {
      return new Response(JSON.stringify({
        valid: false,
        error: 'Invalid reset token'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if (new Date(tokenData.expires_at) < new Date()) {
      return new Response(JSON.stringify({
        valid: false,
        error: 'Reset token expired'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if (tokenData.used_at) {
      return new Response(JSON.stringify({
        valid: false,
        error: 'Reset token already used'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    return new Response(JSON.stringify({
      valid: true
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in validate-reset-token:', error);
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
