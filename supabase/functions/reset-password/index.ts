/**
 * AttentionMarket API - POST /v1/reset-password
 *
 * Reset password using reset token
 *
 * Input: { token, password }
 * Output: { success: true }
 *
 * Deploy: supabase functions deploy reset-password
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
    // Find and validate token (don't check used_at yet - will do atomically)
    const { data: tokenData, error: tokenError } = await supabase.from('developer_tokens').select('developer_id, expires_at').eq('token', token).eq('token_type', 'password_reset').single();
    if (tokenError || !tokenData) {
      return new Response(JSON.stringify({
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
        error: 'Reset token expired'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Atomically mark token as used (prevents race condition)
    const { data: updateResult, error: tokenUpdateError } = await supabase.from('developer_tokens').update({
      used_at: new Date().toISOString()
    }).eq('token', token).is('used_at', null) // Only update if not already used
    .select();
    if (tokenUpdateError) {
      console.error('Error marking token as used:', tokenUpdateError);
      throw tokenUpdateError;
    }
    // If no rows updated, token was already used by another request
    if (!updateResult || updateResult.length === 0) {
      return new Response(JSON.stringify({
        error: 'Reset token already used'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Hash new password
    const passwordHash = await hashPassword(password);
    // Update developer password
    const { error: updateError } = await supabase.from('developers').update({
      password_hash: passwordHash
    }).eq('id', tokenData.developer_id);
    if (updateError) {
      console.error('Error updating password:', updateError);
      throw updateError;
    }
    // Invalidate all existing sessions for security
    await supabase.from('developer_tokens').update({
      used_at: new Date().toISOString()
    }).eq('developer_id', tokenData.developer_id).eq('token_type', 'session').is('used_at', null);
    return new Response(JSON.stringify({
      success: true,
      message: 'Password reset successfully. Please log in with your new password.'
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in reset-password:', error);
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
