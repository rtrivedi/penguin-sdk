/**
 * AttentionMarket API - POST /v1/set-password
 *
 * Set password for developer account (during email verification flow)
 *
 * Input: { token, password }
 * Output: { success: true }
 *
 * Deploy: supabase functions deploy set-password
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { getCorsHeaders } from '../_shared/cors.ts';
import { getSupabaseClient, hashPassword, isValidPassword } from '../_shared/developer-auth.ts';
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
    const { token, password } = body;
    if (!token || !password) {
      return new Response(JSON.stringify({
        error: 'Missing required fields: token, password'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Validate password strength
    const passwordValidation = isValidPassword(password);
    if (!passwordValidation.valid) {
      return new Response(JSON.stringify({
        error: passwordValidation.error
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Find and validate token (allow already-used tokens since verify-email marks it as used)
    const { data: tokenData, error: tokenError } = await supabase.from('developer_tokens').select('developer_id, expires_at').eq('token', token).eq('token_type', 'email_verification').single();
    if (tokenError || !tokenData) {
      return new Response(JSON.stringify({
        error: 'Invalid token'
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
        error: 'Token expired'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Get developer and check if password already set (prevent race condition)
    const { data: developer, error: devError } = await supabase.from('developers').select('password_hash').eq('id', tokenData.developer_id).single();
    if (devError || !developer) {
      return new Response(JSON.stringify({
        error: 'Developer not found'
      }), {
        status: 404,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if (developer.password_hash) {
      return new Response(JSON.stringify({
        error: 'Password already set. Please use password reset if you need to change it.'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Hash password
    const passwordHash = await hashPassword(password);
    // Atomically update developer with password hash (only if not already set)
    const { data: updateResult, error: updateError } = await supabase.from('developers').update({
      password_hash: passwordHash
    }).eq('id', tokenData.developer_id).is('password_hash', null) // Only update if password not already set
    .select();
    if (updateError) {
      console.error('Error updating password:', updateError);
      throw updateError;
    }
    // If no rows updated, password was already set by another request
    if (!updateResult || updateResult.length === 0) {
      return new Response(JSON.stringify({
        error: 'Password already set by another request'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // NOW mark the verification token as used (after password successfully set)
    await supabase.from('developer_tokens').update({
      used_at: new Date().toISOString()
    }).eq('token', token).eq('token_type', 'email_verification');
    return new Response(JSON.stringify({
      success: true
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in set-password:', error);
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
