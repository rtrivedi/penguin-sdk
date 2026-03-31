/**
 * AttentionMarket API - POST /v1/developer-login
 *
 * Login for developers
 *
 * Input: { email, password }
 * Output: { developer_id, agent_id, agent_name, company_name, email, session_token, expires_at }
 *
 * Deploy: supabase functions deploy developer-login
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { getCorsHeaders } from '../_shared/cors.ts';
import { checkRateLimit, RateLimits } from '../_shared/rate-limit.ts';
import { getSupabaseClient, comparePassword, generateToken } from '../_shared/developer-auth.ts';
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
  const rateLimitResponse = await checkRateLimit(req, RateLimits.LOGIN);
  if (rateLimitResponse) {
    return rateLimitResponse;
  }
  try {
    const supabase = getSupabaseClient();
    const body = await req.json();
    const { email, password } = body;
    if (!email || !password) {
      return new Response(JSON.stringify({
        error: 'Missing required fields: email, password'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Find developer by email
    const { data: developer, error: devError } = await supabase.from('developers').select('*').eq('owner_email', email).single();
    if (devError || !developer) {
      return new Response(JSON.stringify({
        error: 'Invalid email or password'
      }), {
        status: 401,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if (!developer.email_verified) {
      return new Response(JSON.stringify({
        error: 'Email not verified',
        message: 'Please verify your email before logging in. Check your inbox for the verification link.'
      }), {
        status: 403,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if (developer.status !== 'active') {
      return new Response(JSON.stringify({
        error: 'Account not active',
        message: 'Your account has been suspended or deleted.'
      }), {
        status: 403,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if (!developer.password_hash) {
      return new Response(JSON.stringify({
        error: 'Password not set',
        message: 'Please set a password by clicking the verification link in your email.'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Compare password
    const passwordMatches = await comparePassword(password, developer.password_hash);
    if (!passwordMatches) {
      return new Response(JSON.stringify({
        error: 'Invalid email or password'
      }), {
        status: 401,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Generate session token
    const sessionToken = generateToken(48);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
    // Store session token
    const { error: tokenError } = await supabase.from('developer_tokens').insert({
      developer_id: developer.id,
      token: sessionToken,
      token_type: 'session',
      expires_at: expiresAt.toISOString(),
      ip_address: req.headers.get('x-forwarded-for') || 'unknown',
      user_agent: req.headers.get('user-agent') || 'unknown'
    });
    if (tokenError) {
      console.error('Error creating session:', tokenError);
      throw tokenError;
    }
    // Update last login
    await supabase.from('developers').update({
      last_login_at: new Date().toISOString()
    }).eq('id', developer.id);
    return new Response(JSON.stringify({
      success: true,
      developer_id: developer.id,
      agent_id: developer.agent_id,
      agent_name: developer.agent_name,
      company_name: developer.company_name,
      email: developer.owner_email,
      session_token: sessionToken,
      expires_at: expiresAt.toISOString()
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in developer-login:', error);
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
