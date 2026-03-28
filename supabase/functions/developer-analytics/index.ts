/**
 * AttentionMarket API - POST /developer-analytics
 *
 * Returns comprehensive analytics data for developer dashboard.
 * Provides earnings, performance, traffic, and optimization metrics.
 *
 * Auth: session_token (developer session from developer-login)
 *
 * Request body:
 * {
 *   "session_token": "string",
 *   "start_date": "2026-01-01T00:00:00Z",  // Optional
 *   "end_date": "2026-02-25T23:59:59Z"     // Optional
 * }
 *
 * Response:
 * {
 *   "earnings_summary": {
 *     "pending_earnings": 1250,    // cents
 *     "available_balance": 500,    // cents
 *     "lifetime_earnings": 5000,   // cents
 *     "total_clicks": 150,
 *     "total_impressions": 2000,
 *     "total_decisions": 2500
 *   },
 *   "revenue_by_day": [
 *     { "date": "2026-02-20", "earnings": 100, "clicks": 5, "impressions": 80 }
 *   ],
 *   "performance_by_campaign": [
 *     {
 *       "campaign_id": "uuid",
 *       "campaign_name": "Wedding Planning",
 *       "impressions": 500,
 *       "clicks": 25,
 *       "ctr": 0.05,
 *       "earnings": 500,
 *       "avg_cpc": 20
 *     }
 *   ],
 *   "traffic_breakdown": {
 *     "by_country": [{ "country": "US", "impressions": 1500, "clicks": 100 }],
 *     "by_platform": [{ "platform": "web", "impressions": 1000, "clicks": 80 }]
 *   }
 * }
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { validateSession } from '../_shared/developer-auth.ts';
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};
serve(async (req)=>{
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({
      error: 'Method not allowed'
    }), {
      status: 405,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  }
  try {
    // Parse request body
    const body = await req.json();
    const { session_token, start_date, end_date } = body;
    if (!session_token) {
      return new Response(JSON.stringify({
        error: 'Missing session_token'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Validate session
    const sessionResult = await validateSession(session_token);
    if (!sessionResult.valid) {
      return new Response(JSON.stringify({
        error: sessionResult.error || 'Invalid session'
      }), {
        status: 401,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    const developerId = sessionResult.developerId;
    // Initialize Supabase client
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const supabase = createClient(supabaseUrl, supabaseKey);
    // Get developer record for agent_id
    const { data: developer, error: devError } = await supabase.from('developers').select('agent_id, pending_earnings, available_balance, lifetime_earnings').eq('id', developerId).single();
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
    const agentId = developer.agent_id;
    // 1. Earnings Summary (from developer record + event counts with date filtering)
    let clickQuery = supabase.from('events').select('id', {
      count: 'exact',
      head: true
    }).eq('agent_id', agentId).eq('event_type', 'click');
    if (start_date) clickQuery = clickQuery.gte('occurred_at', start_date);
    if (end_date) clickQuery = clickQuery.lte('occurred_at', end_date);
    const { count: clickCount, error: clickError } = await clickQuery;
    if (clickError) {
      throw clickError;
    }
    let impressionQuery = supabase.from('events').select('id', {
      count: 'exact',
      head: true
    }).eq('agent_id', agentId).eq('event_type', 'impression');
    if (start_date) impressionQuery = impressionQuery.gte('occurred_at', start_date);
    if (end_date) impressionQuery = impressionQuery.lte('occurred_at', end_date);
    const { count: impressionCount, error: impError } = await impressionQuery;
    if (impError) {
      throw impError;
    }
    let decisionQuery = supabase.from('decisions').select('id', {
      count: 'exact',
      head: true
    }).eq('agent_id', agentId);
    if (start_date) decisionQuery = decisionQuery.gte('created_at', start_date);
    if (end_date) decisionQuery = decisionQuery.lte('created_at', end_date);
    const { count: decisionCount, error: decError } = await decisionQuery;
    if (decError) {
      throw decError;
    }
    const earningsSummary = {
      pending_earnings: developer.pending_earnings ?? 0,
      available_balance: developer.available_balance ?? 0,
      lifetime_earnings: developer.lifetime_earnings ?? 0,
      total_clicks: clickCount ?? 0,
      total_impressions: impressionCount ?? 0,
      total_decisions: decisionCount ?? 0
    };
    // 2. Get all events for this agent (with date filtering)
    let eventsQuery = supabase.from('events').select('campaign_id, event_type, occurred_at, metadata').eq('agent_id', agentId);
    if (start_date) eventsQuery = eventsQuery.gte('occurred_at', start_date);
    if (end_date) eventsQuery = eventsQuery.lte('occurred_at', end_date);
    const { data: eventsByCampaign, error: eventsError } = await eventsQuery;
    if (eventsError) {
      throw eventsError;
    }
    // 3. Build campaign performance map
    const campaignMap = new Map();
    const dayMap = new Map();
    const trafficByCountry = new Map();
    const trafficByPlatform = new Map();
    if (eventsByCampaign) {
      for (const event of eventsByCampaign){
        const metadata = event.metadata ?? {};
        // Performance by Campaign
        if (event.campaign_id) {
          const existing = campaignMap.get(event.campaign_id) ?? {
            campaign_id: event.campaign_id,
            impressions: 0,
            clicks: 0,
            earnings: 0
          };
          if (event.event_type === 'impression') {
            existing.impressions += 1;
          } else if (event.event_type === 'click') {
            existing.clicks += 1;
            existing.earnings += metadata.clearing_price_cents ?? 0;
          }
          campaignMap.set(event.campaign_id, existing);
        }
        // Revenue by Day
        const date = event.occurred_at.split('T')[0];
        const dayMetrics = dayMap.get(date) ?? {
          earnings: 0,
          clicks: 0,
          impressions: 0
        };
        if (event.event_type === 'impression') {
          dayMetrics.impressions += 1;
        } else if (event.event_type === 'click') {
          dayMetrics.clicks += 1;
          dayMetrics.earnings += metadata.clearing_price_cents ?? 0;
        }
        dayMap.set(date, dayMetrics);
        // Traffic Breakdown
        const country = metadata.country ?? 'unknown';
        const platform = metadata.platform ?? 'unknown';
        const countryMetrics = trafficByCountry.get(country) ?? {
          impressions: 0,
          clicks: 0
        };
        if (event.event_type === 'impression') countryMetrics.impressions += 1;
        if (event.event_type === 'click') countryMetrics.clicks += 1;
        trafficByCountry.set(country, countryMetrics);
        const platformMetrics = trafficByPlatform.get(platform) ?? {
          impressions: 0,
          clicks: 0
        };
        if (event.event_type === 'impression') platformMetrics.impressions += 1;
        if (event.event_type === 'click') platformMetrics.clicks += 1;
        trafficByPlatform.set(platform, platformMetrics);
      }
    }
    // 4. Batch fetch all campaign names (fix N+1 query)
    const campaignIds = Array.from(campaignMap.keys());
    const campaignNamesMap = new Map();
    if (campaignIds.length > 0) {
      const { data: campaigns, error: campaignsError } = await supabase.from('campaigns').select('id, name').in('id', campaignIds);
      if (campaignsError) {
        throw campaignsError;
      }
      if (campaigns) {
        for (const campaign of campaigns){
          campaignNamesMap.set(campaign.id, campaign.name);
        }
      }
    }
    // 5. Build performance by campaign response
    const performanceByCampaign = [];
    for (const metrics of campaignMap.values()){
      performanceByCampaign.push({
        campaign_id: metrics.campaign_id,
        campaign_name: campaignNamesMap.get(metrics.campaign_id) ?? 'Unknown',
        impressions: metrics.impressions,
        clicks: metrics.clicks,
        ctr: metrics.impressions > 0 ? metrics.clicks / metrics.impressions : 0,
        earnings: metrics.earnings,
        avg_cpc: metrics.clicks > 0 ? metrics.earnings / metrics.clicks : 0
      });
    }
    // 6. Build revenue by day response
    const revenueByDay = Array.from(dayMap.entries()).map(([date, metrics])=>({
        date,
        ...metrics
      })).sort((a, b)=>a.date.localeCompare(b.date));
    const response = {
      earnings_summary: earningsSummary,
      revenue_by_day: revenueByDay,
      performance_by_campaign: performanceByCampaign,
      traffic_breakdown: {
        by_country: Array.from(trafficByCountry.entries()).map(([country, metrics])=>({
            country,
            ...metrics
          })),
        by_platform: Array.from(trafficByPlatform.entries()).map(([platform, metrics])=>({
            platform,
            ...metrics
          }))
      }
    };
    return new Response(JSON.stringify(response), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('[developer-analytics] Error:', error);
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
