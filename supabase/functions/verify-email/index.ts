/**
 * AttentionMarket API - POST /v1/verify-email
 *
 * Verify email address and activate developer account
 *
 * Input: { token }
 * Output: { api_key_test, api_key_live, agent_id, agent_name, password_already_set: boolean }
 *
 * Deploy: supabase functions deploy verify-email
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { getCorsHeaders } from '../_shared/cors.ts';
import { getSupabaseClient, generateApiKey, sendEmail, getApiKeysEmailHtml } from '../_shared/developer-auth.ts';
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
    // Find and validate token (don't check used_at yet - will do atomically)
    const { data: tokenData, error: tokenError } = await supabase.from('developer_tokens').select('developer_id, expires_at').eq('token', token).eq('token_type', 'email_verification').single();
    if (tokenError || !tokenData) {
      return new Response(JSON.stringify({
        error: 'Invalid verification token'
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
        error: 'Verification token expired'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Don't mark token as used yet - user still needs it to set password
    // Token will be marked as used by set-password endpoint
    // Get developer
    const { data: developer, error: devError } = await supabase.from('developers').select('*').eq('id', tokenData.developer_id).single();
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
    // Generate API keys if not already generated
    let apiKeyTest = developer.api_key_test;
    let apiKeyLive = developer.api_key_live;
    if (!apiKeyTest || !apiKeyLive) {
      apiKeyTest = generateApiKey('test');
      apiKeyLive = generateApiKey('live');
    }
    // Update developer: mark as verified, activate, set API keys
    const { error: updateError } = await supabase.from('developers').update({
      email_verified: true,
      email_verified_at: new Date().toISOString(),
      status: 'active',
      api_key_test: apiKeyTest,
      api_key_live: apiKeyLive
    }).eq('id', tokenData.developer_id);
    if (updateError) {
      console.error('Error updating developer:', updateError);
      throw updateError;
    }
    // Email API keys to developer (Bug #1 fix - provides backup if user loses keys)
    await sendEmail({
      to: developer.owner_email,
      subject: 'Your AttentionMarket API Keys',
      html: getApiKeysEmailHtml({
        agentName: developer.agent_name,
        apiKeyTest,
        apiKeyLive
      })
    });
    // Note: We don't fail the request if email fails - user still has keys in response
    return new Response(JSON.stringify({
      success: true,
      developer_id: developer.id,
      api_key_test: apiKeyTest,
      api_key_live: apiKeyLive,
      agent_id: developer.agent_id,
      agent_name: developer.agent_name,
      password_already_set: !!developer.password_hash
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in verify-email:', error);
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
