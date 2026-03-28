/**
 * Force-embed all campaigns missing intent_embedding.
 * Uses the v3 user-language-aligned embedding strategy.
 * One-shot utility — call once, then delete.
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};
function buildEmbeddingText(campaign) {
  const parts = [];
  // Highest weight: example queries (these ARE user language)
  if (campaign.example_queries && campaign.example_queries.length > 0) {
    parts.push(campaign.example_queries.join('. '));
  }
  // High weight: trigger contexts (close to user language)
  if (campaign.trigger_contexts && campaign.trigger_contexts.length > 0) {
    parts.push(campaign.trigger_contexts.join('. '));
  }
  // Intent description — no label
  if (campaign.intent_description) {
    parts.push(campaign.intent_description);
  }
  // Ad creative title and body from the campaign's ad unit
  if (campaign._title) {
    parts.push(campaign._title);
  }
  if (campaign._body) {
    parts.push(campaign._body);
  }
  // Value proposition — no label
  if (campaign.value_proposition) {
    parts.push(campaign.value_proposition);
  }
  return parts.join('. ').trim();
}
async function generateEmbedding(text, openaiKey) {
  const response = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${openaiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: 'text-embedding-3-small',
      input: text.substring(0, 8000)
    }),
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) {
    const errorText = await response.text();
    console.error('OpenAI API error:', response.status, errorText);
    return null;
  }
  const data = await response.json();
  const embedding = data.data[0].embedding;
  if (!Array.isArray(embedding) || embedding.length !== 1536) {
    console.error('Invalid embedding dimensions:', embedding?.length);
    return null;
  }
  return embedding;
}
serve(async (req)=>{
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const openaiKey = Deno.env.get('OPENAI_API_KEY');
    const supabase = createClient(supabaseUrl, supabaseKey);
    // Fetch ALL active campaigns — re-embed with v3 strategy
    const { data: campaigns, error } = await supabase.from('campaigns').select('id, name, intent_description, value_proposition, trigger_contexts, example_queries').eq('status', 'active');
    if (error) throw error;
    if (!campaigns || campaigns.length === 0) {
      return new Response(JSON.stringify({
        message: 'No active campaigns found',
        count: 0
      }), {
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    console.log(`Found ${campaigns.length} campaigns without embeddings`);
    const results = [];
    for (const campaign of campaigns){
      // Fetch the campaign's ad unit for title/body
      const { data: adUnit } = await supabase.from('ad_units').select('title, body').eq('campaign_id', campaign.id).limit(1).single();
      const enriched = {
        ...campaign,
        _title: adUnit?.title || '',
        _body: adUnit?.body || ''
      };
      const text = buildEmbeddingText(enriched);
      if (text.length === 0) {
        results.push({
          id: campaign.id,
          name: campaign.name,
          status: 'skipped',
          reason: 'empty text'
        });
        continue;
      }
      const embedding = await generateEmbedding(text, openaiKey);
      if (!embedding) {
        results.push({
          id: campaign.id,
          name: campaign.name,
          status: 'failed',
          reason: 'embedding generation failed'
        });
        continue;
      }
      const { error: updateError } = await supabase.from('campaigns').update({
        intent_embedding: embedding
      }).eq('id', campaign.id);
      if (updateError) {
        results.push({
          id: campaign.id,
          name: campaign.name,
          status: 'failed',
          reason: updateError.message
        });
      } else {
        results.push({
          id: campaign.id,
          name: campaign.name,
          status: 'embedded',
          text_length: text.length
        });
        console.log(`Embedded: ${campaign.name} (${text.length} chars)`);
      }
    }
    return new Response(JSON.stringify({
      total: campaigns.length,
      results
    }), {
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
