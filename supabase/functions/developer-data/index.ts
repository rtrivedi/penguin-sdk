/**
 * AttentionMarket API - POST /v1/developer-data
 *
 * Get developer account data (requires session token)
 *
 * Input: { session_token }
 * Output: { api_key_test, api_key_live, agent_name, company_name, platform, created_at }
 *
 * Deploy: supabase functions deploy developer-data
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { getCorsHeaders } from '../_shared/cors.ts';
import { getSupabaseClient, validateSession } from '../_shared/developer-auth.ts';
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
    const { session_token } = body; // Don't accept developer_id from client
    if (!session_token) {
      return new Response(JSON.stringify({
        error: 'Missing required field: session_token'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Validate session and extract developer_id from it
    const sessionValidation = await validateSession(session_token);
    if (!sessionValidation.valid) {
      return new Response(JSON.stringify({
        error: sessionValidation.error || 'Invalid session'
      }), {
        status: 401,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    const developer_id = sessionValidation.developerId; // Use ID from session token
    // Get developer data
    const { data: developer, error: devError } = await supabase.from('developers').select('api_key_test, api_key_live, agent_name, agent_id, company_name, sdk_type, use_case, created_at, owner_email, status').eq('id', developer_id).single();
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
    // Check if account is active (Bug #17 fix)
    if (developer.status !== 'active') {
      return new Response(JSON.stringify({
        error: 'Account suspended',
        message: 'Your account has been suspended. Contact support.'
      }), {
        status: 403,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    return new Response(JSON.stringify({
      api_key_test: developer.api_key_test,
      api_key_live: developer.api_key_live,
      agent_id: developer.agent_id,
      agent_name: developer.agent_name,
      company_name: developer.company_name,
      platform: developer.sdk_type,
      use_case: developer.use_case,
      email: developer.owner_email,
      status: developer.status,
      created_at: developer.created_at
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in developer-data:', error);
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
