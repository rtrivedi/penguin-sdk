/**
 * AttentionMarket API - POST /v1/resend-verification
 *
 * Resend verification email for pending accounts
 *
 * Input: { email }
 * Output: { success: true, message: "..." }
 *
 * Deploy: supabase functions deploy resend-verification
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { getCorsHeaders } from '../_shared/cors.ts';
import { checkRateLimit, RateLimits } from '../_shared/rate-limit.ts';
import { getSupabaseClient, generateToken, isValidEmail, sendEmail, getVerificationEmailHtml, buildVerificationUrl } from '../_shared/developer-auth.ts';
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
    // Rate limiting (now distributed across all instances)
    const rateLimitResponse = await checkRateLimit(req, RateLimits.SIGNUP, supabase);
    if (rateLimitResponse) {
      return rateLimitResponse;
    }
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
    // Validate email
    if (!isValidEmail(email)) {
      return new Response(JSON.stringify({
        error: 'Invalid email format'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Find developer by email
    const { data: developer, error: devError } = await supabase.from('developers').select('id, agent_name, email_verified, status').eq('owner_email', email).single();
    // Security: Return generic success even if email not found or already verified
    // This prevents email enumeration attacks
    if (devError || !developer) {
      return new Response(JSON.stringify({
        success: true,
        message: 'If your account exists and is not verified, a verification email has been sent.'
      }), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // If already verified, return generic success (don't reveal)
    if (developer.email_verified) {
      return new Response(JSON.stringify({
        success: true,
        message: 'If your account exists and is not verified, a verification email has been sent.'
      }), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Account exists and not verified - send new verification email
    // Invalidate old verification tokens (optional but good practice)
    await supabase.from('developer_tokens').update({
      used_at: new Date().toISOString()
    }).eq('developer_id', developer.id).eq('token_type', 'email_verification').is('used_at', null);
    // Generate new verification token
    const verificationToken = generateToken();
    const expiresAt = new Date(Date.now() + 6 * 60 * 60 * 1000); // 6 hours
    const { error: tokenError } = await supabase.from('developer_tokens').insert({
      developer_id: developer.id,
      token: verificationToken,
      token_type: 'email_verification',
      expires_at: expiresAt.toISOString()
    });
    if (tokenError) {
      console.error('Error creating verification token:', tokenError);
      throw tokenError;
    }
    // Send verification email
    const verificationUrl = buildVerificationUrl(verificationToken);
    const emailResult = await sendEmail({
      to: email,
      subject: 'Verify your AttentionMarket account',
      html: getVerificationEmailHtml({
        agentName: developer.agent_name,
        verificationUrl
      })
    });
    if (!emailResult.success) {
      // Email failed but we don't want to reveal this to prevent enumeration
      console.error('Failed to send verification email to:', email);
      return new Response(JSON.stringify({
        success: true,
        message: 'If your account exists and is not verified, a verification email has been sent.'
      }), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    return new Response(JSON.stringify({
      success: true,
      message: 'Verification email sent. Please check your inbox.'
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in resend-verification:', error);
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
