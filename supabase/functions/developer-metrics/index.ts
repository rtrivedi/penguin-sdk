import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
import { validateAPIKey } from '../_shared/auth.ts';
// CORS headers
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-am-api-key'
};
serve(async (req)=>{
  // Initialize Supabase client inside the handler
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const supabase = createClient(supabaseUrl, supabaseServiceKey);
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    // Validate API key
    const apiKey = req.headers.get('x-am-api-key');
    if (!apiKey) {
      return new Response(JSON.stringify({
        error: 'missing_api_key',
        message: 'x-am-api-key header is required'
      }), {
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        },
        status: 401
      });
    }
    const validation = await validateAPIKey(apiKey);
    if (!validation.isValid || !validation.developerKey) {
      return new Response(JSON.stringify({
        error: 'invalid_api_key',
        message: 'Invalid API key'
      }), {
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        },
        status: 401
      });
    }
    const developerKey = validation.developerKey;
    // Parse query parameters
    const url = new URL(req.url);
    const period = url.searchParams.get('period') || '30d'; // Default to 30 days
    const includeDetails = url.searchParams.get('include_details') === 'true';
    // Calculate date range
    let startDate;
    const endDate = new Date();
    switch(period){
      case '7d':
        startDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        break;
      case '30d':
        startDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        break;
      case '90d':
        startDate = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
        break;
      case 'all':
        startDate = new Date('2024-01-01'); // Beginning of service
        break;
      default:
        startDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    }
    // Fetch developer prediction accuracy from view
    const { data: accuracyData, error: accuracyError } = await supabase.from('developer_prediction_accuracy').select('*').eq('developer_key', developerKey).single();
    if (accuracyError && accuracyError.code !== 'PGRST116') {
      throw accuracyError;
    }
    // Fetch feedback stats for the period
    const { data: feedbackStats, error: feedbackError } = await supabase.from('feedback').select('reaction, resolved_at, bonus_awarded, prediction_correct, user_converted').eq('developer_key', developerKey).gte('created_at', startDate.toISOString()).lte('created_at', endDate.toISOString());
    if (feedbackError) {
      throw feedbackError;
    }
    // Calculate metrics for the period
    const periodMetrics = feedbackStats?.reduce((acc, feedback)=>{
      acc.total++;
      // Count by reaction type
      if (feedback.reaction === 'positive') acc.positive++;
      else if (feedback.reaction === 'negative') acc.negative++;
      else if (feedback.reaction === 'neutral') acc.neutral++;
      // Count resolved predictions
      if (feedback.resolved_at) {
        acc.resolved++;
        if (feedback.prediction_correct === true) {
          acc.correct++;
          acc.totalBonus += feedback.bonus_awarded || 0;
        } else if (feedback.prediction_correct === false) {
          acc.incorrect++;
        }
        // Track conversion outcomes
        if (feedback.user_converted) acc.conversions++;
      }
      return acc;
    }, {
      total: 0,
      positive: 0,
      negative: 0,
      neutral: 0,
      resolved: 0,
      correct: 0,
      incorrect: 0,
      conversions: 0,
      totalBonus: 0
    }) || {
      total: 0,
      positive: 0,
      negative: 0,
      neutral: 0,
      resolved: 0,
      correct: 0,
      incorrect: 0,
      conversions: 0,
      totalBonus: 0
    };
    // Calculate accuracy percentage
    const accuracy = periodMetrics.resolved > 0 ? (periodMetrics.correct / periodMetrics.resolved * 100).toFixed(2) : '0.00';
    // Get earnings stats
    const { data: earningsData, error: earningsError } = await supabase.from('earnings').select('amount, event_type').eq('developer_key', developerKey).gte('created_at', startDate.toISOString()).lte('created_at', endDate.toISOString());
    if (earningsError) {
      throw earningsError;
    }
    const earningsStats = earningsData?.reduce((acc, earning)=>{
      const amount = parseFloat(earning.amount);
      if (earning.event_type === 'feedback_bonus') {
        acc.bonusEarnings += amount;
      } else {
        acc.baseEarnings += amount;
      }
      acc.totalEarnings += amount;
      return acc;
    }, {
      baseEarnings: 0,
      bonusEarnings: 0,
      totalEarnings: 0
    }) || {
      baseEarnings: 0,
      bonusEarnings: 0,
      totalEarnings: 0
    };
    // Build response
    const response = {
      period,
      date_range: {
        start: startDate.toISOString(),
        end: endDate.toISOString()
      },
      prediction_metrics: {
        total_predictions: periodMetrics.total,
        resolved_predictions: periodMetrics.resolved,
        pending_resolution: periodMetrics.total - periodMetrics.resolved,
        accuracy_percentage: parseFloat(accuracy),
        breakdown: {
          positive: periodMetrics.positive,
          negative: periodMetrics.negative,
          neutral: periodMetrics.neutral
        },
        outcomes: {
          correct: periodMetrics.correct,
          incorrect: periodMetrics.incorrect,
          conversions: periodMetrics.conversions
        }
      },
      earnings: {
        base_earnings: earningsStats.baseEarnings.toFixed(2),
        bonus_earnings: earningsStats.bonusEarnings.toFixed(2),
        total_earnings: earningsStats.totalEarnings.toFixed(2),
        bonus_percentage: earningsStats.totalEarnings > 0 ? (earningsStats.bonusEarnings / earningsStats.totalEarnings * 100).toFixed(2) : '0.00'
      },
      lifetime_stats: accuracyData || {
        total_predictions: 0,
        correct_predictions: 0,
        incorrect_predictions: 0,
        resolved_predictions: 0,
        accuracy_percentage: 0,
        total_bonus_rate: 0
      }
    };
    // Add detailed feedback records if requested
    if (includeDetails && feedbackStats) {
      response.feedback_details = feedbackStats.map((f)=>({
          reaction: f.reaction,
          resolved: !!f.resolved_at,
          correct: f.prediction_correct,
          converted: f.user_converted,
          bonus: f.bonus_awarded || 0
        }));
    }
    return new Response(JSON.stringify(response), {
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      },
      status: 200
    });
  } catch (error) {
    console.error('Error in developer-metrics:', error);
    return new Response(JSON.stringify({
      error: 'internal_server_error',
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
