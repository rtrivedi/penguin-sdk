/**
 * Fix Campaign Embeddings - One-time utility function
 *
 * Finds campaigns with semantic targeting that have missing intent_embeddings
 * and generates them using OpenAI's text-embedding-3-small model.
 *
 * Deploy: supabase functions deploy fix-campaign-embeddings
 * Call: POST https://peruwnbrqkvmrldhpoom.supabase.co/functions/v1/fix-campaign-embeddings
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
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
  try {
    // Create Supabase client with service role key for admin access
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const openaiKey = Deno.env.get('OPENAI_API_KEY');
    if (!openaiKey) {
      return new Response(JSON.stringify({
        error: 'OPENAI_API_KEY not configured'
      }), {
        status: 500,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    // Find campaigns with semantic targeting but missing embeddings
    const { data: campaigns, error: fetchError } = await supabase.from('campaigns').select('id, name, intent_description, intent_embedding').eq('targeting_strategy', 'semantic').is('intent_embedding', null);
    if (fetchError) {
      throw fetchError;
    }
    if (!campaigns || campaigns.length === 0) {
      return new Response(JSON.stringify({
        message: 'No campaigns with missing embeddings found',
        fixed: 0
      }), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    console.log(`Found ${campaigns.length} campaigns with missing embeddings`);
    const results = [];
    for (const campaign of campaigns){
      if (!campaign.intent_description) {
        results.push({
          campaign_id: campaign.id,
          campaign_name: campaign.name,
          status: 'skipped',
          reason: 'No intent_description to generate embedding from'
        });
        continue;
      }
      try {
        // Generate embedding using OpenAI
        const embeddingResponse = await fetch('https://api.openai.com/v1/embeddings', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${openaiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: 'text-embedding-3-small',
            input: campaign.intent_description
          })
        });
        if (!embeddingResponse.ok) {
          const errorText = await embeddingResponse.text();
          throw new Error(`OpenAI API error: ${errorText}`);
        }
        const embeddingData = await embeddingResponse.json();
        const embedding = embeddingData.data[0].embedding;
        // Update the campaign with the new embedding
        const { error: updateError } = await supabase.from('campaigns').update({
          intent_embedding: JSON.stringify(embedding),
          updated_at: new Date().toISOString()
        }).eq('id', campaign.id);
        if (updateError) {
          throw updateError;
        }
        results.push({
          campaign_id: campaign.id,
          campaign_name: campaign.name,
          status: 'fixed',
          intent_description: campaign.intent_description,
          embedding_dimensions: embedding.length
        });
        console.log(`✓ Fixed campaign: ${campaign.name} (${campaign.id})`);
      } catch (error) {
        results.push({
          campaign_id: campaign.id,
          campaign_name: campaign.name,
          status: 'error',
          error: error.message
        });
        console.error(`✗ Failed to fix campaign ${campaign.name}:`, error);
      }
    }
    // Return summary
    const fixed = results.filter((r)=>r.status === 'fixed').length;
    const skipped = results.filter((r)=>r.status === 'skipped').length;
    const errors = results.filter((r)=>r.status === 'error').length;
    return new Response(JSON.stringify({
      message: `Fixed ${fixed} campaigns, skipped ${skipped}, errors ${errors}`,
      fixed,
      skipped,
      errors,
      total: campaigns.length,
      results
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error:', error);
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
