/**
 * AttentionMarket API - POST /advertiser-analytics
 *
 * Returns comprehensive analytics data for advertiser dashboard.
 * Provides campaign performance, audience insights, budget pacing, and optimization metrics.
 *
 * Auth: session_token (advertiser session from advertiser-login)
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
 *   "campaign_summary": {
 *     "total_campaigns": 5,
 *     "active_campaigns": 3,
 *     "total_budget": 10000,       // cents
 *     "total_spent": 3500,          // cents
 *     "total_impressions": 5000,
 *     "total_clicks": 250,
 *     "avg_ctr": 0.05
 *   },
 *   "performance_by_campaign": [
 *     {
 *       "campaign_id": "uuid",
 *       "campaign_name": "Wedding Planning",
 *       "status": "active",
 *       "budget": 2000,
 *       "spent": 1200,
 *       "impressions": 2000,
 *       "clicks": 100,
 *       "ctr": 0.05,
 *       "avg_cpc": 12,
 *       "conversions": 5,
 *       "conversion_rate": 0.05
 *     }
 *   ],
 *   "performance_by_day": [
 *     { "date": "2026-02-20", "impressions": 200, "clicks": 10, "spent": 120 }
 *   ],
 *   "audience_breakdown": {
 *     "by_country": [{ "country": "US", "impressions": 3000, "clicks": 150 }],
 *     "by_platform": [{ "platform": "web", "impressions": 2500, "clicks": 120 }]
 *   },
 *   "traffic_quality": {
 *     "avg_relevance_score": 0.75,
 *     "top_agents": [
 *       { "agent_id": "agt_...", "agent_name": "WeddingBot", "impressions": 500, "clicks": 30, "ctr": 0.06 }
 *     ]
 *   }
 * }
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { validateAdvertiserSession } from '../_shared/advertiser-auth.ts';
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
    const sessionResult = await validateAdvertiserSession(session_token);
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
    const advertiserId = sessionResult.advertiserId;
    // Initialize Supabase client
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const supabase = createClient(supabaseUrl, supabaseKey);
    // 1. Get all campaigns for this advertiser
    const { data: campaigns, error: campaignsError } = await supabase.from('campaigns').select('id, name, status, budget, budget_spent, quality_score, created_at').eq('advertiser_id', advertiserId);
    if (campaignsError) {
      throw campaignsError;
    }
    if (!campaigns || campaigns.length === 0) {
      // Return empty analytics for advertisers with no campaigns
      return new Response(JSON.stringify({
        campaign_summary: {
          total_campaigns: 0,
          active_campaigns: 0,
          total_budget: 0,
          total_spent: 0,
          total_impressions: 0,
          total_clicks: 0,
          avg_ctr: 0
        },
        performance_by_campaign: [],
        performance_by_day: [],
        audience_breakdown: {
          by_country: [],
          by_platform: []
        },
        traffic_quality: {
          avg_relevance_score: 0,
          top_agents: []
        }
      }), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    const campaignIds = campaigns.map((c)=>c.id);
    // 2. Campaign Summary
    const totalCampaigns = campaigns.length;
    const activeCampaigns = campaigns.filter((c)=>c.status === 'active').length;
    const totalBudget = campaigns.reduce((sum, c)=>sum + (c.budget ?? 0), 0);
    const totalSpent = campaigns.reduce((sum, c)=>sum + (c.budget_spent ?? 0), 0);
    // 3. Get events for all campaigns (with date filtering)
    let eventsQuery = supabase.from('events').select('campaign_id, event_type, occurred_at, agent_id, metadata').in('campaign_id', campaignIds);
    if (start_date) eventsQuery = eventsQuery.gte('occurred_at', start_date);
    if (end_date) eventsQuery = eventsQuery.lte('occurred_at', end_date);
    const { data: events, error: eventsError } = await eventsQuery;
    if (eventsError) {
      throw eventsError;
    }
    const totalImpressions = events?.filter((e)=>e.event_type === 'impression').length ?? 0;
    const totalClicks = events?.filter((e)=>e.event_type === 'click').length ?? 0;
    const avgCtr = totalImpressions > 0 ? totalClicks / totalImpressions : 0;
    const campaignSummary = {
      total_campaigns: totalCampaigns,
      active_campaigns: activeCampaigns,
      total_budget: totalBudget,
      total_spent: totalSpent,
      total_impressions: totalImpressions,
      total_clicks: totalClicks,
      avg_ctr: avgCtr
    };
    // 4. Build data aggregation maps
    const campaignPerformanceMap = new Map();
    const dayMap = new Map();
    const countryMap = new Map();
    const platformMap = new Map();
    const agentMap = new Map();
    if (events) {
      for (const event of events){
        const metadata = event.metadata ?? {};
        // Performance by Campaign
        if (event.campaign_id) {
          const campaignMetrics = campaignPerformanceMap.get(event.campaign_id) ?? {
            impressions: 0,
            clicks: 0,
            conversions: 0
          };
          if (event.event_type === 'impression') campaignMetrics.impressions += 1;
          if (event.event_type === 'click') campaignMetrics.clicks += 1;
          if (event.event_type === 'conversion') campaignMetrics.conversions += 1;
          campaignPerformanceMap.set(event.campaign_id, campaignMetrics);
        }
        // Performance by Day
        const date = event.occurred_at.split('T')[0];
        const dayMetrics = dayMap.get(date) ?? {
          impressions: 0,
          clicks: 0,
          spent: 0
        };
        if (event.event_type === 'impression') dayMetrics.impressions += 1;
        if (event.event_type === 'click') {
          dayMetrics.clicks += 1;
          dayMetrics.spent += metadata.clearing_price_cents ?? 0;
        }
        dayMap.set(date, dayMetrics);
        // Audience Breakdown
        const country = metadata.country ?? 'unknown';
        const platform = metadata.platform ?? 'unknown';
        const countryMetrics = countryMap.get(country) ?? {
          impressions: 0,
          clicks: 0
        };
        if (event.event_type === 'impression') countryMetrics.impressions += 1;
        if (event.event_type === 'click') countryMetrics.clicks += 1;
        countryMap.set(country, countryMetrics);
        const platformMetrics = platformMap.get(platform) ?? {
          impressions: 0,
          clicks: 0
        };
        if (event.event_type === 'impression') platformMetrics.impressions += 1;
        if (event.event_type === 'click') platformMetrics.clicks += 1;
        platformMap.set(platform, platformMetrics);
        // Traffic Quality
        if (event.agent_id) {
          const agentMetrics = agentMap.get(event.agent_id) ?? {
            impressions: 0,
            clicks: 0,
            relevanceScores: []
          };
          if (event.event_type === 'impression') {
            agentMetrics.impressions += 1;
            const relevance = metadata.relevance_score;
            if (typeof relevance === 'number') {
              agentMetrics.relevanceScores.push(relevance);
            }
          }
          if (event.event_type === 'click') agentMetrics.clicks += 1;
          agentMap.set(event.agent_id, agentMetrics);
        }
      }
    }
    // 5. Build performance by campaign response
    const performanceByCampaign = [];
    for (const campaign of campaigns){
      const metrics = campaignPerformanceMap.get(campaign.id) ?? {
        impressions: 0,
        clicks: 0,
        conversions: 0
      };
      performanceByCampaign.push({
        campaign_id: campaign.id,
        campaign_name: campaign.name,
        status: campaign.status,
        budget: campaign.budget ?? 0,
        spent: campaign.budget_spent ?? 0,
        quality_score: campaign.quality_score ?? 0.5,
        impressions: metrics.impressions,
        clicks: metrics.clicks,
        ctr: metrics.impressions > 0 ? metrics.clicks / metrics.impressions : 0,
        avg_cpc: metrics.clicks > 0 ? (campaign.budget_spent ?? 0) / metrics.clicks : 0,
        conversions: metrics.conversions,
        conversion_rate: metrics.clicks > 0 ? metrics.conversions / metrics.clicks : 0
      });
    }
    // 6. Build performance by day response
    const performanceByDay = Array.from(dayMap.entries()).map(([date, metrics])=>({
        date,
        ...metrics
      })).sort((a, b)=>a.date.localeCompare(b.date));
    // 7. Build audience breakdown
    const audienceBreakdown = {
      by_country: Array.from(countryMap.entries()).map(([country, metrics])=>({
          country,
          ...metrics
        })),
      by_platform: Array.from(platformMap.entries()).map(([platform, metrics])=>({
          platform,
          ...metrics
        }))
    };
    // 8. Batch fetch agent names (fix N+1 query)
    const agentIds = Array.from(agentMap.keys());
    const agentNamesMap = new Map();
    if (agentIds.length > 0) {
      const { data: developers, error: developersError } = await supabase.from('developers').select('agent_id, agent_name').in('agent_id', agentIds);
      if (developersError) {
        throw developersError;
      }
      if (developers) {
        for (const dev of developers){
          agentNamesMap.set(dev.agent_id, dev.agent_name);
        }
      }
    }
    // 9. Build traffic quality response
    const topAgents = [];
    for (const [agentId, metrics] of agentMap.entries()){
      topAgents.push({
        agent_id: agentId,
        agent_name: agentNamesMap.get(agentId) ?? 'Unknown',
        impressions: metrics.impressions,
        clicks: metrics.clicks,
        ctr: metrics.impressions > 0 ? metrics.clicks / metrics.impressions : 0
      });
    }
    topAgents.sort((a, b)=>b.impressions - a.impressions);
    const allRelevanceScores = Array.from(agentMap.values()).flatMap((m)=>m.relevanceScores);
    const avgRelevanceScore = allRelevanceScores.length > 0 ? allRelevanceScores.reduce((sum, s)=>sum + s, 0) / allRelevanceScores.length : 0;
    const trafficQuality = {
      avg_relevance_score: avgRelevanceScore,
      top_agents: topAgents.slice(0, 10)
    };
    const response = {
      campaign_summary: campaignSummary,
      performance_by_campaign: performanceByCampaign,
      performance_by_day: performanceByDay,
      audience_breakdown: audienceBreakdown,
      traffic_quality: trafficQuality
    };
    return new Response(JSON.stringify(response), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('[advertiser-analytics] Error:', error);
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
