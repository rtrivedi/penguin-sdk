/**
 * AttentionMarket API - POST /v1/agent-signup
 *
 * Secure developer signup with email verification
 *
 * Input: { agent_name, owner_email, sdk_type, use_case, company_name }
 * Output: { message: "Check your email to verify", success: true }
 *
 * Deploy: supabase functions deploy agent-signup-v2
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { checkRateLimit, RateLimits } from '../_shared/rate-limit.ts';
import { getCorsHeaders } from '../_shared/cors.ts';
import { getSupabaseClient, generateAgentId, generateToken, isValidEmail, sendEmail, getVerificationEmailHtml, buildVerificationUrl } from '../_shared/developer-auth.ts';
serve(async (req)=>{
  const corsHeaders = getCorsHeaders(req);
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  const rateLimitResponse = await checkRateLimit(req, RateLimits.SIGNUP);
  if (rateLimitResponse) {
    return rateLimitResponse;
  }
  try {
    const supabase = getSupabaseClient();
    const body = await req.json();
    const { agent_name, owner_email, sdk_type, use_case, company_name } = body;
    // Validate required fields
    if (!owner_email || !agent_name) {
      return new Response(JSON.stringify({
        error: 'Missing required fields: owner_email, agent_name'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Validate email
    if (!isValidEmail(owner_email)) {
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
    if (owner_email.length > 254) {
      return new Response(JSON.stringify({
        error: 'Email address too long (max 254 characters)'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Validate agent_name
    const trimmedName = agent_name.trim();
    if (trimmedName.length < 1 || trimmedName.length > 100) {
      return new Response(JSON.stringify({
        error: 'Agent name must be 1-100 characters'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    const sanitizedName = trimmedName.replace(/[<>]/g, '');
    // Generate agent_id
    const agentId = generateAgentId();
    // Insert developer record
    const { data: developer, error: insertError } = await supabase.from('developers').insert({
      agent_id: agentId,
      agent_name: sanitizedName,
      owner_email,
      sdk_type: sdk_type || 'typescript',
      use_case,
      company_name,
      status: 'pending_verification',
      email_verified: false
    }).select().single();
    if (insertError) {
      console.error('Error creating developer:', insertError);
      // Handle duplicate email (unique constraint violation)
      if (insertError.code === '23505') {
        // Return generic success message (don't reveal if email is registered - security best practice)
        return new Response(JSON.stringify({
          success: true,
          message: 'If this email is not already registered, a verification link has been sent.'
        }), {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json'
          }
        });
      }
      throw insertError;
    }
    // Generate verification token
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
      to: owner_email,
      subject: 'Verify your AttentionMarket account',
      html: getVerificationEmailHtml({
        agentName: sanitizedName,
        verificationUrl
      })
    });
    if (!emailResult.success) {
      return new Response(JSON.stringify({
        error: 'Failed to send verification email'
      }), {
        status: 500,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    return new Response(JSON.stringify({
      success: true,
      message: 'Check your email to verify your account'
    }), {
      status: 201,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in agent-signup:', error);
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
