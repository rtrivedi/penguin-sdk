/**
 * AttentionMarket API - POST /v1/request-password-reset
 *
 * Request password reset email
 *
 * Input: { email }
 * Output: { message: "Reset link sent to email" }
 *
 * Deploy: supabase functions deploy request-password-reset
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { getCorsHeaders } from '../_shared/cors.ts';
import { checkRateLimit, RateLimits } from '../_shared/rate-limit.ts';
import { getSupabaseClient, generateToken, sendEmail, getPasswordResetEmailHtml } from '../_shared/developer-auth.ts';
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
  const rateLimitResponse = await checkRateLimit(req, RateLimits.PASSWORD_RESET);
  if (rateLimitResponse) {
    return rateLimitResponse;
  }
  try {
    const supabase = getSupabaseClient();
    const body = await req.json();
    const { email } = body;
    if (!email) {
      return new Response(JSON.stringify({
        error: 'Missing required field: email'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Find developer by email
    const { data: developer } = await supabase.from('developers').select('id, agent_name, status, email_verified').eq('owner_email', email).single();
    // Don't reveal if email exists or not (security best practice)
    // Always return success even if email not found
    if (!developer || developer.status !== 'active' || !developer.email_verified) {
      return new Response(JSON.stringify({
        success: true,
        message: 'If this email is registered, a password reset link has been sent.'
      }), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Generate password reset token
    const resetToken = generateToken();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
    const { error: tokenError } = await supabase.from('developer_tokens').insert({
      developer_id: developer.id,
      token: resetToken,
      token_type: 'password_reset',
      expires_at: expiresAt.toISOString()
    });
    if (tokenError) {
      console.error('Error creating reset token:', tokenError);
      throw tokenError;
    }
    // Send reset email
    const resetUrl = `https://api.attentionmarket.ai/reset-password?token=${resetToken}`;
    const emailResult = await sendEmail({
      to: email,
      subject: 'Reset your AttentionMarket password',
      html: getPasswordResetEmailHtml({
        agentName: developer.agent_name,
        resetUrl
      })
    });
    if (!emailResult.success) {
      console.error('Failed to send reset email');
    // Don't fail the request - still return success to user
    }
    return new Response(JSON.stringify({
      success: true,
      message: 'If this email is registered, a password reset link has been sent.'
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in request-password-reset:', error);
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
