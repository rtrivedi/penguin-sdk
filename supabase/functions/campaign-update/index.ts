/**
 * Campaign Update
 *
 * Updates an existing campaign's status, name, budget, or bid.
 * Used by the advertiser dashboard (via Replit backend proxy) for editing and archiving campaigns.
 *
 * Payload (from dashboard proxy):
 * {
 *   "campaign_id": "uuid",
 *   "advertiser_id": "uuid",
 *   "updates": {
 *     "status": "active" | "paused" | "completed" | "ended",
 *     "name": "string",
 *     "budget": 500,
 *     "bid_cpc": 0.50
 *   }
 * }
 *
 * The dashboard treats "completed" and "ended" as archived.
 * At least one field must be present in updates.
 *
 * Returns: { success, campaign_id, updated_fields }
 *
 * Deploy: supabase functions deploy campaign-update
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};
serve(async (req)=>{
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const supabase = createClient(supabaseUrl, supabaseKey);
    // Parse request
    let payload;
    try {
      payload = await req.json();
    } catch  {
      return new Response(JSON.stringify({
        error: 'Invalid JSON in request body'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    const { campaign_id, advertiser_id, updates } = payload;
    if (!campaign_id) {
      return new Response(JSON.stringify({
        error: 'Missing campaign_id'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if (!advertiser_id) {
      return new Response(JSON.stringify({
        error: 'Missing advertiser_id'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if (!updates || typeof updates !== 'object') {
      return new Response(JSON.stringify({
        error: 'Missing or invalid updates object'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Verify campaign exists and belongs to this advertiser
    const { data: campaign, error: campaignError } = await supabase.from('campaigns').select('id, advertiser_id, status').eq('id', campaign_id).single();
    if (campaignError || !campaign) {
      return new Response(JSON.stringify({
        error: 'Campaign not found'
      }), {
        status: 404,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if (campaign.advertiser_id !== advertiser_id) {
      return new Response(JSON.stringify({
        error: 'Unauthorized: advertiser_id does not own this campaign'
      }), {
        status: 403,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Build update object from allowed fields
    const updateFields = {};
    const updatedFieldNames = [];
    // Status
    if (updates.status !== undefined) {
      const validStatuses = [
        'active',
        'paused',
        'completed',
        'ended'
      ];
      if (!validStatuses.includes(updates.status)) {
        return new Response(JSON.stringify({
          error: `Invalid status. Must be one of: ${validStatuses.join(', ')}`
        }), {
          status: 400,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json'
          }
        });
      }
      updateFields.status = updates.status;
      updatedFieldNames.push('status');
    }
    // Name
    if (updates.name !== undefined) {
      const name = String(updates.name).replace(/[<>]/g, '').substring(0, 200);
      if (name.length < 1) {
        return new Response(JSON.stringify({
          error: 'Name cannot be empty'
        }), {
          status: 400,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json'
          }
        });
      }
      updateFields.name = name;
      updatedFieldNames.push('name');
    }
    // Budget
    if (updates.budget !== undefined) {
      const budget = parseFloat(updates.budget);
      if (isNaN(budget) || budget < 10 || budget > 100000) {
        return new Response(JSON.stringify({
          error: 'Budget must be between $10 and $100,000'
        }), {
          status: 400,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json'
          }
        });
      }
      updateFields.budget = budget;
      updatedFieldNames.push('budget');
    }
    // Bid CPC
    if (updates.bid_cpc !== undefined) {
      const bidCpc = parseFloat(updates.bid_cpc);
      if (isNaN(bidCpc) || bidCpc < 0.01 || bidCpc > 100) {
        return new Response(JSON.stringify({
          error: 'Bid CPC must be between $0.01 and $100'
        }), {
          status: 400,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json'
          }
        });
      }
      updateFields.bid_cpc = bidCpc;
      updatedFieldNames.push('bid_cpc');
    }
    // Must have at least one field to update
    if (updatedFieldNames.length === 0) {
      return new Response(JSON.stringify({
        error: 'At least one of status, name, budget, or bid_cpc must be provided in updates'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // When completing/ending, deactivate associated ad units so they stop serving
    if (updateFields.status === 'completed' || updateFields.status === 'ended') {
      await supabase.from('ad_units').update({
        status: 'inactive'
      }).eq('campaign_id', campaign_id);
    }
    // When reactivating from completed/ended, reactivate ad units too
    if (updateFields.status === 'active' && (campaign.status === 'completed' || campaign.status === 'ended')) {
      await supabase.from('ad_units').update({
        status: 'active'
      }).eq('campaign_id', campaign_id);
    }
    // Perform update
    const { error: updateError } = await supabase.from('campaigns').update(updateFields).eq('id', campaign_id);
    if (updateError) {
      console.error('Campaign update failed:', updateError);
      throw updateError;
    }
    console.log(`Campaign ${campaign_id} updated: ${updatedFieldNames.join(', ')}`);
    return new Response(JSON.stringify({
      success: true,
      campaign_id,
      updated_fields: updatedFieldNames
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in campaign-update:', error);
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
