/**
 * AttentionMarket API - GET /developer-stats
 *
 * Returns impression/click funnel statistics for a developer.
 * Used by the developer dashboard to show CTR, blocked clicks, and conversion metrics.
 *
 * Auth: X-AM-API-Key (developer's API key)
 *
 * Deploy: supabase functions deploy developer-stats
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { validateAPIKey, createAuthErrorResponse } from '../_shared/auth.ts';
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-am-api-key'
};
serve(async (req)=>{
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    // Validate API key and get developer
    const authResult = await validateAPIKey(req);
    if (!authResult.authenticated) {
      return createAuthErrorResponse(authResult, corsHeaders);
    }
    const { agent_id } = authResult;
    // Initialize Supabase with service role key
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const supabase = createClient(supabaseUrl, supabaseKey);
    // Parse optional time_range query param (default: all time)
    const url = new URL(req.url);
    const timeRange = url.searchParams.get('time_range') || 'all';
    let timeFilter = '';
    const now = new Date();
    if (timeRange === '7d') {
      const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      timeFilter = `occurred_at.gte.${sevenDaysAgo.toISOString()}`;
    } else if (timeRange === '30d') {
      const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      timeFilter = `occurred_at.gte.${thirtyDaysAgo.toISOString()}`;
    }
    // Query 1: Count impressions
    let impressionQuery = supabase.from('events').select('event_id', {
      count: 'exact',
      head: true
    }).eq('agent_id', agent_id).eq('event_type', 'impression');
    if (timeFilter) impressionQuery = impressionQuery.filter('occurred_at', 'gte', timeFilter);
    const { count: impressionCount, error: impressionError } = await impressionQuery;
    if (impressionError) {
      console.error('[DeveloperStats] Impression count error:', impressionError);
      throw impressionError;
    }
    // Query 2: Count clicks
    let clickQuery = supabase.from('events').select('event_id', {
      count: 'exact',
      head: true
    }).eq('agent_id', agent_id).eq('event_type', 'click');
    if (timeFilter) clickQuery = clickQuery.filter('occurred_at', 'gte', timeFilter);
    const { count: clickCount, error: clickError } = await clickQuery;
    if (clickError) {
      console.error('[DeveloperStats] Click count error:', clickError);
      throw clickError;
    }
    // Query 3: Sum earnings
    let earningsQuery = supabase.from('earnings').select('net_amount').eq('agent_id', agent_id);
    if (timeFilter) earningsQuery = earningsQuery.filter('occurred_at', 'gte', timeFilter);
    const { data: earningsData, error: earningsError } = await earningsQuery;
    if (earningsError) {
      console.error('[DeveloperStats] Earnings query error:', earningsError);
      throw earningsError;
    }
    const totalEarnings = earningsData?.reduce((sum, row)=>sum + (parseFloat(row.net_amount) || 0), 0) || 0;
    // Query 4: Estimate blocked clicks (clicks without prior impression)
    // Note: This is an approximation. True blocked clicks are logged in track-click warnings.
    // We check for click events that don't have a matching impression event with the same tracking_token.
    let blockedClicksQuery = supabase.rpc('count_blocked_clicks', {
      p_agent_id: agent_id,
      p_time_filter: timeFilter || null
    });
    // Fallback: If RPC doesn't exist, estimate as 0
    let blockedClicksCount = 0;
    try {
      const { data: blockedData, error: blockedError } = await blockedClicksQuery;
      if (!blockedError && blockedData !== null) {
        blockedClicksCount = blockedData;
      }
    } catch (e) {
      console.warn('[DeveloperStats] count_blocked_clicks RPC not available, returning 0');
    }
    // Calculate CTR
    const ctr = impressionCount && impressionCount > 0 ? (clickCount || 0) / impressionCount * 100 : 0;
    // Calculate average earnings per click
    const avgEarningsPerClick = clickCount && clickCount > 0 ? totalEarnings / clickCount : 0;
    // Return stats
    return new Response(JSON.stringify({
      time_range: timeRange,
      impressions: impressionCount || 0,
      clicks: clickCount || 0,
      ctr: parseFloat(ctr.toFixed(2)),
      total_earnings: parseFloat(totalEarnings.toFixed(2)),
      avg_earnings_per_click: parseFloat(avgEarningsPerClick.toFixed(2)),
      blocked_clicks: blockedClicksCount,
      funnel: {
        impressions: impressionCount || 0,
        clicks: clickCount || 0,
        conversion_rate: parseFloat(ctr.toFixed(2)),
        earnings: parseFloat(totalEarnings.toFixed(2))
      }
    }), {
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('[DeveloperStats] Unexpected error:', error);
    return new Response(JSON.stringify({
      error: 'Internal server error'
    }), {
      status: 500,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  }
});
