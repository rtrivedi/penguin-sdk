import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
// CORS headers
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-am-api-key'
};
// Initialize Supabase client
const supabaseUrl = Deno.env.get('SUPABASE_URL');
const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const supabase = createClient(supabaseUrl, supabaseServiceKey);
// Bonus rates for correct predictions
const BONUS_RATES = {
  positive_correct: 0.20,
  negative_correct: 0.05,
  incorrect: 0
};
serve(async (req)=>{
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    console.log('Starting feedback bonus resolution job');
    // Get feedback that's exactly 7 days old (with a 1-hour window for cron timing)
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    const startTime = new Date(sevenDaysAgo);
    startTime.setHours(0, 0, 0, 0);
    const endTime = new Date(sevenDaysAgo);
    endTime.setHours(23, 59, 59, 999);
    // Fetch unresolved feedback from 7 days ago
    const { data: feedbackToResolve, error: feedbackError } = await supabase.from('feedback').select(`
        id,
        tracking_token,
        reaction,
        developer_key,
        unit_id,
        campaign_id,
        created_at
      `).gte('created_at', startTime.toISOString()).lte('created_at', endTime.toISOString()).is('resolved_at', null).is('bonus_awarded', null);
    if (feedbackError) {
      throw new Error(`Failed to fetch feedback: ${feedbackError.message}`);
    }
    if (!feedbackToResolve || feedbackToResolve.length === 0) {
      console.log('No feedback to resolve from 7 days ago');
      return new Response(JSON.stringify({
        message: 'No feedback to resolve',
        date_checked: sevenDaysAgo.toISOString()
      }), {
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    console.log(`Found ${feedbackToResolve.length} feedback entries to resolve`);
    const resolutions = [];
    let totalBonusesAwarded = 0;
    for (const feedback of feedbackToResolve){
      try {
        // Check if user clicked the ad after this feedback
        const { data: clickEvent, error: clickError } = await supabase.from('events').select('id, created_at').eq('tracking_token', feedback.tracking_token).eq('event_type', 'click').gte('created_at', feedback.created_at).order('created_at', {
          ascending: true
        }).limit(1).maybeSingle();
        if (clickError) {
          console.error(`Error checking clicks for token ${feedback.tracking_token}:`, clickError);
          continue;
        }
        // Check if user converted (placeholder - would check conversion pixels in production)
        // For now, we'll consider a click as a conversion for demo purposes
        const userConverted = !!clickEvent;
        // Determine if prediction was correct
        let bonusRate = 0;
        let predictionCorrect = false;
        if (feedback.reaction === 'positive' && userConverted) {
          bonusRate = BONUS_RATES.positive_correct;
          predictionCorrect = true;
        } else if (feedback.reaction === 'negative' && !userConverted) {
          bonusRate = BONUS_RATES.negative_correct;
          predictionCorrect = true;
        }
        // If bonus earned, calculate and award it
        if (bonusRate > 0) {
          // Get the original click payout amount
          const { data: originalEarning, error: earningError } = await supabase.from('earnings').select('amount').eq('tracking_token', feedback.tracking_token).eq('developer_key', feedback.developer_key).limit(1).maybeSingle();
          if (earningError || !originalEarning) {
            console.error(`Could not find original earning for token ${feedback.tracking_token}`);
            continue;
          }
          const bonusAmount = originalEarning.amount * bonusRate;
          // Create bonus earning record
          const { error: bonusError } = await supabase.from('earnings').insert({
            developer_key: feedback.developer_key,
            event_type: 'feedback_bonus',
            amount: bonusAmount,
            currency: 'USD',
            tracking_token: feedback.tracking_token,
            unit_id: feedback.unit_id,
            campaign_id: feedback.campaign_id,
            metadata: {
              feedback_id: feedback.id,
              prediction: feedback.reaction,
              outcome: userConverted ? 'converted' : 'not_converted',
              bonus_rate: bonusRate,
              original_amount: originalEarning.amount
            }
          });
          if (bonusError) {
            console.error(`Failed to create bonus earning:`, bonusError);
            continue;
          }
          // Update developer's pending earnings using the key-based function
          const { error: updateError } = await supabase.rpc('increment_developer_earnings_by_key', {
            dev_key: feedback.developer_key,
            amount_to_add: bonusAmount
          });
          if (updateError) {
            console.error(`Failed to update developer earnings:`, updateError);
            continue;
          }
          totalBonusesAwarded += bonusAmount;
        }
        // Mark feedback as resolved
        const { error: resolveError } = await supabase.from('feedback').update({
          resolved_at: new Date().toISOString(),
          bonus_awarded: bonusRate > 0 ? bonusRate : 0,
          prediction_correct: predictionCorrect,
          user_converted: userConverted
        }).eq('id', feedback.id);
        if (resolveError) {
          console.error(`Failed to mark feedback as resolved:`, resolveError);
          continue;
        }
        resolutions.push({
          feedback_id: feedback.id,
          prediction: feedback.reaction,
          outcome: userConverted ? 'converted' : 'not_converted',
          correct: predictionCorrect,
          bonus_rate: bonusRate
        });
      } catch (error) {
        console.error(`Error processing feedback ${feedback.id}:`, error);
      }
    }
    // Log summary
    const summary = {
      date_processed: sevenDaysAgo.toISOString(),
      feedback_processed: feedbackToResolve.length,
      resolutions_completed: resolutions.length,
      total_bonuses_awarded: totalBonusesAwarded,
      correct_predictions: resolutions.filter((r)=>r.correct).length,
      incorrect_predictions: resolutions.filter((r)=>!r.correct).length,
      details: resolutions
    };
    console.log('Feedback bonus resolution complete:', summary);
    return new Response(JSON.stringify(summary), {
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      },
      status: 200
    });
  } catch (error) {
    console.error('Error in resolve-feedback-bonuses:', error);
    return new Response(JSON.stringify({
      error: 'Internal server error',
      message: error.message
    }), {
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      },
      status: 500
    });
  }
});
