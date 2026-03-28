/**
 * Advertiser Login (Backward Compatible + JWT Auth)
 *
 * SIMPLIFIED APPROACH:
 * 1. Validates password against database password_hash (backward compatible)
 * 2. Gets/creates Supabase Auth account
 * 3. Generates JWT using admin API (no password needed since we already verified)
 *
 * Input: { contact_email, password } (backward compatible with Lovable)
 * Output: { access_token, advertiser_id, company_name, expires_in }
 *
 * Deploy: supabase functions deploy advertiser-login
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};
// Password verification using PBKDF2 (matches advertiser-signup hash format)
const encoder = new TextEncoder();
async function verifyPassword(password, storedHash) {
  try {
    const [saltB64, hashB64] = storedHash.split(':');
    if (!saltB64 || !hashB64) return false;
    const salt = Uint8Array.from(atob(saltB64), (c)=>c.charCodeAt(0));
    const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
      'deriveBits'
    ]);
    const hashBuffer = await crypto.subtle.deriveBits({
      name: 'PBKDF2',
      salt,
      iterations: 100000,
      hash: 'SHA-256'
    }, keyMaterial, 256);
    const newHashB64 = btoa(String.fromCharCode(...new Uint8Array(hashBuffer)));
    if (newHashB64.length !== hashB64.length) return false;
    let mismatch = 0;
    for(let i = 0; i < newHashB64.length; i++){
      mismatch |= newHashB64.charCodeAt(i) ^ hashB64.charCodeAt(i);
    }
    return mismatch === 0;
  } catch (error) {
    console.error('Password verification error:', error);
    return false;
  }
}
serve(async (req)=>{
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const body = await req.json();
    const email = body.contact_email || body.email;
    const password = body.password;
    if (!email || !password) {
      return new Response(JSON.stringify({
        error: 'validation_error',
        message: 'contact_email/email and password are required'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // STEP 1: Verify password against database
    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    const { data: advertiser, error: advertiserError } = await supabase.from('advertisers').select('id, company_name, contact_email, status, password_hash').eq('contact_email', email).single();
    if (advertiserError || !advertiser) {
      return new Response(JSON.stringify({
        error: 'invalid_credentials',
        message: 'Invalid email or password'
      }), {
        status: 401,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if (advertiser.status !== 'active') {
      return new Response(JSON.stringify({
        error: 'account_suspended',
        message: `Account is ${advertiser.status}`
      }), {
        status: 403,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if (!advertiser.password_hash) {
      return new Response(JSON.stringify({
        error: 'password_not_set',
        message: 'Password not set'
      }), {
        status: 401,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    const isValidPassword = await verifyPassword(password, advertiser.password_hash);
    if (!isValidPassword) {
      return new Response(JSON.stringify({
        error: 'invalid_credentials',
        message: 'Invalid email or password'
      }), {
        status: 401,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // STEP 2: Get or create Supabase Auth user
    // Try to get user by email (more efficient than listing all)
    let userId = null;
    try {
      const { data: userData } = await supabase.auth.admin.getUserByEmail(email);
      userId = userData?.user?.id || null;
    } catch (e) {
      // User doesn't exist, will create below
      console.log('User not found, will create:', email);
    }
    if (!userId) {
      // Create Auth user with same password (migration path)
      console.log('Creating Supabase Auth user for:', email);
      const { data: newUser, error: createError } = await supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true
      });
      if (createError || !newUser.user) {
        console.error('Failed to create Auth user:', createError);
        // Fallback: Return without JWT
        return new Response(JSON.stringify({
          advertiser_id: advertiser.id,
          company_name: advertiser.company_name,
          status: advertiser.status,
          warning: 'Login succeeded but JWT unavailable'
        }), {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json'
          }
        });
      }
      userId = newUser.user.id;
    } else {
      // User exists - update password to match database (keep Auth in sync)
      await supabase.auth.admin.updateUserById(userId, {
        password
      });
    }
    // STEP 3: Sign in with Supabase Auth to get real JWT
    const supabaseAnonClient = createClient(supabaseUrl, Deno.env.get('SUPABASE_ANON_KEY'));
    const { data: sessionData, error: signInError } = await supabaseAnonClient.auth.signInWithPassword({
      email,
      password
    });
    if (signInError || !sessionData.session) {
      console.error('Failed to create session:', signInError);
      // Fallback: Return without JWT
      return new Response(JSON.stringify({
        advertiser_id: advertiser.id,
        company_name: advertiser.company_name,
        status: advertiser.status,
        warning: 'Login succeeded but JWT generation failed'
      }), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Return JWT + advertiser info
    return new Response(JSON.stringify({
      success: true,
      access_token: sessionData.session.access_token,
      refresh_token: sessionData.session.refresh_token,
      expires_in: sessionData.session.expires_in,
      advertiser_id: advertiser.id,
      company_name: advertiser.company_name,
      status: advertiser.status
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in advertiser-login:', error);
    const isProduction = Deno.env.get('ENVIRONMENT') === 'production';
    return new Response(JSON.stringify({
      error: 'internal_server_error',
      message: isProduction ? 'An unexpected error occurred' : error.message
    }), {
      status: 500,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  }
});
