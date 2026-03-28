/**
 * Admin Analytics Dashboard API
 *
 * Provides comprehensive platform metrics for administrators.
 * Requires admin authentication.
 *
 * Endpoints:
 * GET /admin-analytics/health - System health overview
 * GET /admin-analytics/financial - Financial metrics
 * GET /admin-analytics/campaigns - Campaign analytics
 * GET /admin-analytics/fraud - Fraud detection indicators
 * GET /admin-analytics/activity - Real-time activity feed
 * GET /admin-analytics/api - API performance metrics
 * GET /admin-analytics/advertisers - Advertiser management view
 * GET /admin-analytics/developers - Developer management view
 * GET /admin-analytics/financials - Complete financial overview
 * GET /admin-analytics/growth - Growth metrics and cohorts
 * GET /admin-analytics/executive - Executive summary dashboard
 * GET /admin-analytics/all - Complete dashboard data
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
// CORS headers for dashboard access
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-admin-key',
  'Access-Control-Allow-Methods': 'GET, OPTIONS'
};
/**
 * Validate admin access
 * In production, implement proper admin authentication
 */ async function validateAdminAccess(req, supabase) {
  // Check for admin key in headers
  const adminKey = req.headers.get('x-admin-key');
  if (!adminKey) {
    return false;
  }
  // Check if it's a valid admin key
  const { data, error } = await supabase.rpc('is_admin_user', {
    p_api_key: adminKey
  });
  return data === true;
}
serve(async (req)=>{
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  // Only allow GET requests
  if (req.method !== 'GET') {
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
  // Create Supabase client with service role
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  // Validate admin access
  const isAdmin = await validateAdminAccess(req, supabase);
  if (!isAdmin) {
    return new Response(JSON.stringify({
      error: 'Unauthorized. Admin access required.'
    }), {
      status: 401,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  }
  // Parse the endpoint from URL
  const url = new URL(req.url);
  const pathParts = url.pathname.split('/');
  const endpoint = pathParts[pathParts.length - 1] || 'all';
  try {
    let responseData = {};
    // Log admin access for audit
    console.log(`[ADMIN] Accessing dashboard: ${endpoint} at ${new Date().toISOString()}`);
    switch(endpoint){
      case 'health':
        const { data: healthData, error: healthError } = await supabase.rpc('get_system_health');
        if (healthError) throw healthError;
        responseData = healthData;
        break;
      case 'financial':
        const days = parseInt(url.searchParams.get('days') || '30');
        const { data: financialData, error: financialError } = await supabase.rpc('get_financial_metrics', {
          p_days: days
        });
        if (financialError) throw financialError;
        responseData = financialData;
        break;
      case 'campaigns':
        const { data: campaignData, error: campaignError } = await supabase.rpc('get_campaign_analytics');
        if (campaignError) throw campaignError;
        responseData = campaignData;
        break;
      case 'fraud':
        const { data: fraudData, error: fraudError } = await supabase.rpc('get_fraud_indicators');
        if (fraudError) throw fraudError;
        responseData = fraudData;
        break;
      case 'activity':
        const limit = parseInt(url.searchParams.get('limit') || '50');
        const { data: activityData, error: activityError } = await supabase.rpc('get_recent_activity', {
          p_limit: limit
        });
        if (activityError) throw activityError;
        responseData = activityData;
        break;
      case 'api':
        const { data: apiData, error: apiError } = await supabase.rpc('get_api_metrics');
        if (apiError) throw apiError;
        responseData = apiData;
        break;
      case 'advertisers':
        const { data: advertisersData, error: advertisersError } = await supabase.rpc('get_advertiser_management');
        if (advertisersError) throw advertisersError;
        responseData = advertisersData;
        break;
      case 'developers':
        const { data: developersData, error: developersError } = await supabase.rpc('get_developer_management');
        if (developersError) throw developersError;
        responseData = developersData;
        break;
      case 'financials':
        const { data: financialsData, error: financialsError } = await supabase.rpc('get_financial_overview');
        if (financialsError) throw financialsError;
        responseData = financialsData;
        break;
      case 'growth':
        const { data: growthData, error: growthError } = await supabase.rpc('get_growth_metrics');
        if (growthError) throw growthError;
        responseData = growthData;
        break;
      case 'executive':
        const { data: executiveData, error: executiveError } = await supabase.rpc('get_executive_summary');
        if (executiveError) throw executiveError;
        responseData = executiveData;
        break;
      case 'all':
      case 'admin-analytics':
        // Get all metrics for complete dashboard
        const [health, financial, campaigns, fraud, activity, api, advertisers, developers, financials, growth, executive] = await Promise.all([
          supabase.rpc('get_system_health'),
          supabase.rpc('get_financial_metrics', {
            p_days: 30
          }),
          supabase.rpc('get_campaign_analytics'),
          supabase.rpc('get_fraud_indicators'),
          supabase.rpc('get_recent_activity', {
            p_limit: 20
          }),
          supabase.rpc('get_api_metrics'),
          supabase.rpc('get_advertiser_management'),
          supabase.rpc('get_developer_management'),
          supabase.rpc('get_financial_overview'),
          supabase.rpc('get_growth_metrics'),
          supabase.rpc('get_executive_summary')
        ]);
        // Check for errors
        if (health.error) throw health.error;
        if (financial.error) throw financial.error;
        if (campaigns.error) throw campaigns.error;
        if (fraud.error) throw fraud.error;
        if (activity.error) throw activity.error;
        if (api.error) throw api.error;
        if (advertisers.error) throw advertisers.error;
        if (developers.error) throw developers.error;
        if (financials.error) throw financials.error;
        if (growth.error) throw growth.error;
        if (executive.error) throw executive.error;
        responseData = {
          timestamp: new Date().toISOString(),
          health: health.data,
          financial: financial.data,
          campaigns: campaigns.data,
          fraud: fraud.data,
          activity: activity.data,
          api: api.data,
          advertisers: advertisers.data,
          developers: developers.data,
          financials: financials.data,
          growth: growth.data,
          executive: executive.data
        };
        break;
      default:
        return new Response(JSON.stringify({
          error: 'Invalid endpoint',
          available: [
            'health',
            'financial',
            'campaigns',
            'fraud',
            'activity',
            'api',
            'advertisers',
            'developers',
            'financials',
            'growth',
            'executive',
            'all'
          ]
        }), {
          status: 404,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json'
          }
        });
    }
    // Add cache headers for performance (5 seconds for real-time data)
    const headers = {
      ...corsHeaders,
      'Content-Type': 'application/json',
      'Cache-Control': 'max-age=5'
    };
    return new Response(JSON.stringify(responseData, null, 2), {
      status: 200,
      headers
    });
  } catch (error) {
    console.error('[ADMIN] Dashboard error:', error);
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
