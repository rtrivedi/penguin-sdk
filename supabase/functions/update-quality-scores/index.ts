/**
 * AttentionMarket API - POST /v1/update-quality-scores
 *
 * Updates quality scores for all campaigns based on performance metrics.
 * This function should be run periodically (e.g., daily via cron job).
 *
 * Quality Score Formula (agent-ad model):
 * - Starts at 0.5 for new campaigns
 * - Needs 10+ impressions to move score (avoids noise)
 * - CTR component: baseline 15% for agent-served ads
 * - Position component: rewards campaigns winning top auction positions
 * - Clamped to 0.1-1.0
 *
 * NOTE: Works identically for static_offer and dynamic_capability campaigns.
 * Quality is based on CTR performance, not response generation method.
 *
 * Deploy: supabase functions deploy update-quality-scores
 * Cron: Run daily at midnight UTC
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
// CORS headers
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};
// ── Thresholds (set to 0 for immediate scoring, raise to reduce noise) ──
const MIN_IMPRESSIONS_STATIC = 0;   // min impressions before CTR scoring activates
const MIN_SESSIONS_DYNAMIC = 0;     // min sessions before engagement scoring activates
const MIN_IMPRESSIONS_DYNAMIC = 0;  // min impressions before initiation rate scoring activates

/**
 * Calculate new quality score based on performance metrics.
 * Uses agent-ad baselines (15% CTR) instead of display-ad baselines (2% CTR).
 */ function calculateQualityScore(adType, metrics) {
  let score = 0.5; // Starting value
  if (adType === 'link' || adType === 'recommendation') {
    const impressions = metrics.impressions || 0;
    const clicks = metrics.clicks || 0;
    // CTR component
    if (impressions >= MIN_IMPRESSIONS_STATIC) {
      const ctr = clicks / impressions;
      score += (ctr - 0.15) * 3;
      // 25% CTR → +0.30, 15% → +0.00, 5% → -0.30
      // Position component — reward campaigns that win top positions
      if (metrics.position1Rate !== undefined) {
        score += (metrics.position1Rate - 0.33) * 0.2;
      // 80% pos-1 rate → +0.094, 33% → +0.00, requires 3+ auction candidates
      }
    }
  } else if (adType === 'service') {
    // Dynamic capabilities: score based on session engagement
    const sessionsInitiated = metrics.sessions_initiated || 0;
    const sessionsCompleted = metrics.sessions_completed || 0;

    if (sessionsInitiated >= MIN_SESSIONS_DYNAMIC) {
      // Session initiation rate: impressions → sessions (user found it worth starting)
      const impressions = metrics.impressions || 0;
      if (impressions >= MIN_IMPRESSIONS_DYNAMIC) {
        const initiationRate = sessionsInitiated / impressions;
        // Baseline: 20% of impressions lead to session starts
        score += (initiationRate - 0.20) * 2;
        // 10% → -0.20, 20% → 0.00, 40% → +0.40
      }

      // Completion rate: sessions started → sessions completed (user found it valuable enough to finish)
      const completionRate = sessionsCompleted / sessionsInitiated;
      // Baseline: 30% completion (many users explore then leave)
      score += (completionRate - 0.30) * 1.5;
      // 10% → -0.30, 30% → 0.00, 60% → +0.45, 90% → +0.90
    }
    // Below 3 sessions: stay at 0.5 (not enough data)
  }
  // Rating component — requires ≥5 unique raters to activate.
  // Applied to ALL ad types (link, recommendation, service).
  if (metrics.uniqueRaters !== undefined && metrics.uniqueRaters >= 5 && metrics.avgRating !== undefined) {
    score += (metrics.avgRating - 3.0) / 3.0 * 1.5;
  // 5.0 avg → +1.0, 4.0 → +0.5, 3.0 → +0.0, 2.0 → -0.5, 1.0 → -1.0
  }
  // Clamp to 0.1 - 1.0
  return Math.max(0.1, Math.min(1.0, score));
}
serve(async (req)=>{
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    // Initialize Supabase client
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const supabase = createClient(supabaseUrl, supabaseKey);
    // Get all active campaigns with their performance data directly
    const { data: campaigns, error: campaignsError } = await supabase.from('campaigns').select('id, quality_score, response_type, impressions, clicks, ad_types').in('status', [
      'active',
      'paused'
    ]);
    if (campaignsError) {
      throw campaignsError;
    }
    const updates = [];
    // Process each campaign
    for (const campaign of campaigns || []){
      try {
        const adType = Array.isArray(campaign.ad_types) ? campaign.ad_types[0] : (campaign.ad_types || 'link');
        const impressions = campaign.impressions || 0;
        const clicks = campaign.clicks || 0;
        const metrics = {
          impressions,
          clicks
        };
        if (adType === 'link' || adType === 'recommendation') {
          metrics.ctr = impressions > 0 ? clicks / impressions : 0;
          // Get position stats from auction_results for this campaign's ad units
          const { data: adUnits } = await supabase.from('ad_units').select('id').eq('campaign_id', campaign.id).eq('status', 'active');
          if (adUnits && adUnits.length > 0) {
            const adUnitIds = adUnits.map((u)=>u.id);
            const { data: auctionResults } = await supabase.from('auction_results').select('position, total_candidates').in('winner_unit_id', adUnitIds);
            if (auctionResults && auctionResults.length > 0) {
              // Only count auctions with 3+ candidates (position boost meaningless without competition)
              const competitiveAuctions = auctionResults.filter((r)=> (r.total_candidates || 0) >= 3);
              if (competitiveAuctions.length > 0) {
                const totalWins = competitiveAuctions.length;
                const pos1Wins = competitiveAuctions.filter((r)=>r.position === 1).length;
                metrics.position1Rate = pos1Wins / totalWins;
              }
            }
          }
        } else if (adType === 'service') {
          // Get session engagement metrics from capability_sessions
          const { data: sessions } = await supabase
            .from('capability_sessions')
            .select('status')
            .eq('capability_id', campaign.id);

          const totalSessions = sessions?.length || 0;
          const completedSessions = sessions?.filter((s)=> s.status === 'completed').length || 0;
          metrics.sessions_initiated = totalSessions;
          metrics.sessions_completed = completedSessions;
        }
        // Fetch business ratings for this campaign (last 30 days)
        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
        const { data: ratings } = await supabase.from('business_ratings').select('rating, agent_id').eq('campaign_id', campaign.id).gte('created_at', thirtyDaysAgo);
        if (ratings && ratings.length > 0) {
          const uniqueRaters = new Set(ratings.map((r)=>r.agent_id)).size;
          const avgRating = ratings.reduce((sum, r)=>sum + r.rating, 0) / ratings.length;
          metrics.uniqueRaters = uniqueRaters;
          metrics.avgRating = avgRating;
          metrics.ratingCount = ratings.length;
        }
        // Calculate new quality score
        const oldScore = campaign.quality_score || 0.5;
        const newScore = calculateQualityScore(adType, metrics);
        // Only update if score changed significantly (>0.05 difference)
        if (Math.abs(newScore - oldScore) >= 0.05) {
          // Update campaign
          await supabase.from('campaigns').update({
            quality_score: newScore
          }).eq('id', campaign.id);
          // Log to quality_score_history
          await supabase.from('quality_score_history').insert({
            campaign_id: campaign.id,
            old_score: oldScore,
            new_score: newScore,
            ctr: metrics.ctr,
            success_rate: metrics.success_rate,
            reason: `Quality score update: ${impressions} impressions, ${clicks} clicks, CTR=${metrics.ctr?.toFixed(3) || 'N/A'}${metrics.ratingCount ? `, ${metrics.ratingCount} ratings (avg=${metrics.avgRating?.toFixed(2)}, ${metrics.uniqueRaters} raters)` : ''}`
          });
          updates.push({
            campaign_id: campaign.id,
            response_type: campaign.response_type || 'static_offer',
            old_score: oldScore,
            new_score: newScore,
            metrics
          });
        }
      } catch (error) {
        console.error(`Error processing campaign ${campaign.id}:`, error);
      // Continue with next campaign
      }
    }
    // Return summary
    return new Response(JSON.stringify({
      success: true,
      campaigns_processed: campaigns?.length || 0,
      campaigns_updated: updates.length,
      updates
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in update-quality-scores function:', error);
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
