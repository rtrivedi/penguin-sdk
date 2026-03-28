import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-am-api-key'
};
const supabaseUrl = Deno.env.get('SUPABASE_URL');
const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
serve(async (req)=>{
  // Handle CORS
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    const { advertiser_id, campaign_id, start_date, end_date } = await req.json();
    if (!advertiser_id) {
      return new Response(JSON.stringify({
        error: 'advertiser_id is required'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    // Query auction metrics using the RPC function
    const { data: metrics, error: metricsError } = await supabase.rpc('get_auction_metrics_for_advertiser', {
      p_advertiser_id: advertiser_id,
      p_campaign_id: campaign_id || null,
      p_start_date: start_date || null,
      p_end_date: end_date || null
    });
    if (metricsError) {
      console.error('Error fetching metrics:', metricsError);
      // Fallback to direct queries if RPC doesn't exist
      // Get all campaigns for this advertiser
      const { data: campaigns, error: campaignsError } = await supabase.from('campaigns').select('id, name').eq('advertiser_id', advertiser_id);
      if (campaignsError) {
        throw campaignsError;
      }
      const campaignIds = campaigns?.map((c)=>c.id) || [];
      // Get impression events (these represent auction wins)
      let impressionQuery = supabase.from('events').select('*').eq('event_type', 'impression').in('campaign_id', campaignIds);
      if (start_date) {
        impressionQuery = impressionQuery.gte('occurred_at', start_date);
      }
      if (end_date) {
        impressionQuery = impressionQuery.lte('occurred_at', end_date);
      }
      if (campaign_id) {
        impressionQuery = impressionQuery.eq('campaign_id', campaign_id);
      }
      const { data: impressions, error: impressionsError } = await impressionQuery;
      if (impressionsError) {
        throw impressionsError;
      }
      // Get ad unit IDs for these campaigns (decisions stores ad_unit_ids, not campaign_ids)
      const { data: adUnits } = await supabase.from('ad_units').select('id').in('campaign_id', campaignIds);
      const adUnitIds = adUnits?.map((a)=>a.id) || [];
      // Get decisions to understand total auctions entered
      let decisionsQuery = supabase.from('decisions').select('*').overlaps('ad_unit_ids', adUnitIds);
      if (start_date) {
        decisionsQuery = decisionsQuery.gte('created_at', start_date);
      }
      if (end_date) {
        decisionsQuery = decisionsQuery.lte('created_at', end_date);
      }
      const { data: decisions, error: decisionsError } = await decisionsQuery;
      if (decisionsError) {
        throw decisionsError;
      }
      // Calculate metrics
      const totalAuctionsWon = impressions?.length || 0;
      const totalSpent = impressions?.reduce((sum, imp)=>{
        const clearingPrice = imp.metadata?.clearing_price_cents || 0;
        return sum + clearingPrice / 100;
      }, 0) || 0;
      // Group by position
      const positionBreakdown = impressions?.reduce((acc, imp)=>{
        const position = imp.metadata?.position || 1;
        if (!acc[position]) {
          acc[position] = {
            wins: 0,
            spent: 0,
            avgClearingPrice: 0
          };
        }
        acc[position].wins++;
        const clearingPrice = (imp.metadata?.clearing_price_cents || 0) / 100;
        acc[position].spent += clearingPrice;
        return acc;
      }, {}) || {};
      // Calculate averages
      Object.keys(positionBreakdown).forEach((pos)=>{
        const data = positionBreakdown[pos];
        data.avgClearingPrice = data.wins > 0 ? (data.spent / data.wins).toFixed(2) : 0;
      });
      // Group by campaign
      const campaignBreakdown = impressions?.reduce((acc, imp)=>{
        const campaignId = imp.campaign_id;
        if (!acc[campaignId]) {
          const campaign = campaigns?.find((c)=>c.id === campaignId);
          acc[campaignId] = {
            campaign_id: campaignId,
            campaign_name: campaign?.name || 'Unknown',
            wins: 0,
            spent: 0,
            positions: {}
          };
        }
        acc[campaignId].wins++;
        const clearingPrice = (imp.metadata?.clearing_price_cents || 0) / 100;
        acc[campaignId].spent += clearingPrice;
        // Track positions
        const position = imp.metadata?.position || 1;
        if (!acc[campaignId].positions[position]) {
          acc[campaignId].positions[position] = 0;
        }
        acc[campaignId].positions[position]++;
        return acc;
      }, {}) || {};
      // Calculate win rate (approximation based on decisions containing our ads)
      const auctionsEntered = decisions?.length || 0;
      const winRate = auctionsEntered > 0 ? (totalAuctionsWon / auctionsEntered * 100).toFixed(2) : 0;
      return new Response(JSON.stringify({
        summary: {
          total_auctions_won: totalAuctionsWon,
          total_spent: totalSpent.toFixed(2),
          average_clearing_price: totalAuctionsWon > 0 ? (totalSpent / totalAuctionsWon).toFixed(2) : 0,
          win_rate_percent: winRate,
          auctions_entered_estimate: auctionsEntered
        },
        by_position: positionBreakdown,
        by_campaign: Object.values(campaignBreakdown),
        recent_wins: impressions?.slice(0, 10).map((imp)=>({
            timestamp: imp.occurred_at,
            campaign_id: imp.campaign_id,
            position: imp.metadata?.position || 1,
            clearing_price: ((imp.metadata?.clearing_price_cents || 0) / 100).toFixed(2),
            query: imp.metadata?.query || ''
          }))
      }), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // If RPC exists and succeeds, return the results
    return new Response(JSON.stringify(metrics), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in get-auction-metrics:', error);
    return new Response(JSON.stringify({
      error: error.message
    }), {
      status: 500,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  }
});
