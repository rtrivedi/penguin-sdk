/**
 * Advertiser Signup (with Supabase Auth Integration)
 *
 * Creates both:
 * 1. Advertiser record in database (for campaign data)
 * 2. Supabase Auth user (for JWT authentication)
 *
 * This enables proper JWT-based authentication for campaign creation.
 *
 * Input: { contact_email, password, company_name, contact_name, website?, industry? }
 * Output: { advertiser_id, company_name, status }
 *
 * Deploy: supabase functions deploy advertiser-signup
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};
// Password validation
function validatePassword(password) {
  if (!password || password.length < 8) {
    return {
      valid: false,
      error: 'Password must be at least 8 characters'
    };
  }
  if (password.length > 128) {
    return {
      valid: false,
      error: 'Password must be less than 128 characters'
    };
  }
  const hasLetter = /[a-zA-Z]/.test(password);
  const hasNumber = /[0-9]/.test(password);
  if (!hasLetter || !hasNumber) {
    return {
      valid: false,
      error: 'Password must contain at least one letter and one number'
    };
  }
  return {
    valid: true
  };
}
// Password hashing using PBKDF2
const encoder = new TextEncoder();
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
    'deriveBits'
  ]);
  const hashBuffer = await crypto.subtle.deriveBits({
    name: 'PBKDF2',
    salt,
    iterations: 100000,
    hash: 'SHA-256'
  }, keyMaterial, 256);
  const saltB64 = btoa(String.fromCharCode(...salt));
  const hashB64 = btoa(String.fromCharCode(...new Uint8Array(hashBuffer)));
  return `${saltB64}:${hashB64}`;
}
function generateSecureToken(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b)=>b.toString(16).padStart(2, '0')).join('').substring(0, length);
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
    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    const body = await req.json();
    const { contact_email, company_name, contact_name, password, website, industry } = body;
    // Validate required fields
    if (!contact_email || !company_name || !contact_name || !password) {
      return new Response(JSON.stringify({
        error: 'validation_error',
        message: 'contact_email, company_name, contact_name, and password are required'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Validate email
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(contact_email)) {
      return new Response(JSON.stringify({
        error: 'validation_error',
        message: 'Invalid email format'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Validate password strength
    const passwordValidation = validatePassword(password);
    if (!passwordValidation.valid) {
      return new Response(JSON.stringify({
        error: 'validation_error',
        message: passwordValidation.error
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Check for duplicate advertiser
    const { data: existing } = await supabase.from('advertisers').select('id').eq('contact_email', contact_email).single();
    if (existing) {
      return new Response(JSON.stringify({
        error: 'duplicate_error',
        message: 'Advertiser with this email already exists',
        advertiser_id: existing.id
      }), {
        status: 409,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // STEP 1: Create Supabase Auth user first
    const { data: authUser, error: authError } = await supabase.auth.admin.createUser({
      email: contact_email,
      password: password,
      email_confirm: true,
      user_metadata: {
        company_name,
        contact_name
      }
    });
    if (authError || !authUser.user) {
      console.error('Failed to create Auth user:', authError);
      return new Response(JSON.stringify({
        error: 'auth_error',
        message: 'Failed to create authentication account: ' + (authError?.message || 'Unknown error')
      }), {
        status: 500,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // STEP 2: Create advertiser record in database
    const advertiser_id = crypto.randomUUID();
    const dashboard_api_key = `adv_${generateSecureToken(64)}`;
    const password_hash = await hashPassword(password);
    const { data: advertiser, error: insertError } = await supabase.from('advertisers').insert({
      id: advertiser_id,
      contact_email,
      company_name,
      contact_name,
      password_hash,
      website: website || null,
      industry: industry || null,
      status: 'active',
      api_key: dashboard_api_key
    }).select().single();
    if (insertError) {
      console.error('Failed to create advertiser:', insertError);
      // Rollback: Delete Auth user
      await supabase.auth.admin.deleteUser(authUser.user.id);
      return new Response(JSON.stringify({
        error: 'database_error',
        message: 'Failed to create advertiser account'
      }), {
        status: 500,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Return success
    return new Response(JSON.stringify({
      advertiser_id,
      api_key: dashboard_api_key,
      company_name,
      status: 'active',
      message: 'Account created successfully. You can now log in.'
    }), {
      status: 201,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Advertiser signup error:', error);
    return new Response(JSON.stringify({
      error: 'internal_error',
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
