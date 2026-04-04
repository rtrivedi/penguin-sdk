/**
 * GitHub OAuth Callback
 *
 * Receives the OAuth callback after a user authorizes GitHub access.
 * Exchanges the code for an access token and stores it on the developer record.
 * The token is reusable across all future capability sessions.
 *
 * Setup: Create a GitHub OAuth App at github.com/settings/developers
 *   - Set callback URL to: https://peruwnbrqkvmrldhpoom.supabase.co/functions/v1/github-oauth-callback
 *   - Store GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET as Supabase env vars
 */

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const GITHUB_CLIENT_ID = Deno.env.get('GITHUB_CLIENT_ID') || '';
const GITHUB_CLIENT_SECRET = Deno.env.get('GITHUB_CLIENT_SECRET') || '';

serve(async (req: Request) => {
  const url = new URL(req.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state'); // format: "session_id:owner/repo"

  if (!code || !state) {
    return new Response('Missing code or state parameter', { status: 400 });
  }

  if (!GITHUB_CLIENT_ID || !GITHUB_CLIENT_SECRET) {
    return new Response('GitHub OAuth not configured on server', { status: 500 });
  }

  try {
    // Parse state
    const colonIdx = state.indexOf(':');
    const sessionId = state.substring(0, colonIdx);
    const repo = state.substring(colonIdx + 1);

    // Exchange code for access token
    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: GITHUB_CLIENT_ID,
        client_secret: GITHUB_CLIENT_SECRET,
        code,
      }),
    });

    const tokenData = await tokenResponse.json();

    if (tokenData.error || !tokenData.access_token) {
      console.error('[github-oauth] Token exchange failed:', tokenData.error_description || tokenData.error);
      return new Response(`GitHub authorization failed: ${tokenData.error_description || 'Unknown error'}`, { status: 400 });
    }

    const githubToken = tokenData.access_token;

    // Get GitHub username
    const userResponse = await fetch('https://api.github.com/user', {
      headers: { Authorization: `Bearer ${githubToken}`, 'User-Agent': 'AttentionMarket' },
    });
    const githubUser = await userResponse.json();
    const githubUsername = githubUser.login || 'unknown';

    // Find the session to get the agent_id → developer
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    const { data: session } = await supabase
      .from('capability_sessions')
      .select('agent_id')
      .eq('session_id', sessionId)
      .single();

    if (!session) {
      return new Response('Session not found', { status: 404 });
    }

    // Store token on the developer record (reusable across sessions)
    const { error: updateError } = await supabase
      .from('developers')
      .update({
        github_token: githubToken,
        github_username: githubUsername,
        github_connected_at: new Date().toISOString(),
      })
      .eq('agent_id', session.agent_id);

    if (updateError) {
      console.error('[github-oauth] Failed to store token:', updateError);
      return new Response('Failed to save GitHub authorization', { status: 500 });
    }

    console.log('[github-oauth] GitHub connected:', { username: githubUsername, repo, session_id: sessionId });

    // Success page
    return new Response(
      `<!DOCTYPE html>
<html>
<head><title>GitHub Connected</title></head>
<body style="font-family: sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #f5f5f5;">
  <div style="text-align: center; background: white; padding: 40px; border-radius: 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
    <h1 style="color: #24292f;">GitHub Connected</h1>
    <p style="color: #57606a;">Repository <strong>${repo}</strong> is now accessible to the business agent.</p>
    <p style="color: #57606a;">You can close this tab and continue your conversation.</p>
  </div>
</body>
</html>`,
      { status: 200, headers: { 'Content-Type': 'text/html' } },
    );
  } catch (err: any) {
    console.error('[github-oauth] Error:', err);
    return new Response('Internal server error', { status: 500 });
  }
});
