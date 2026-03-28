import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
serve(async (req)=>{
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const openaiKey = Deno.env.get('OPENAI_API_KEY');
    const supabase = createClient(supabaseUrl, supabaseKey);
    const query = "I need help starting a streetwear brand";
    // Step 1: Generate embedding
    console.log('Generating embedding for:', query);
    const embeddingResponse = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${openaiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: query
      })
    });
    if (!embeddingResponse.ok) {
      const error = await embeddingResponse.text();
      return new Response(JSON.stringify({
        error: 'Failed to generate embedding',
        details: error
      }), {
        status: 500,
        headers: {
          'Content-Type': 'application/json'
        }
      });
    }
    const embeddingData = await embeddingResponse.json();
    const embedding = embeddingData.data[0].embedding;
    console.log('Embedding generated, dimensions:', embedding.length);
    // Step 2: Call semantic similarity RPC
    console.log('Calling find_ads_by_semantic_similarity...');
    const { data, error } = await supabase.rpc('find_ads_by_semantic_similarity', {
      query_embedding: JSON.stringify(embedding),
      match_threshold: 0.5,
      match_count: 10,
      placement_type: 'sponsored_suggestion'
    });
    if (error) {
      console.error('RPC error:', error);
      return new Response(JSON.stringify({
        error: 'RPC failed',
        details: error
      }), {
        status: 500,
        headers: {
          'Content-Type': 'application/json'
        }
      });
    }
    console.log('Found', data.length, 'matching ads');
    return new Response(JSON.stringify({
      success: true,
      query,
      results_count: data.length,
      results: data.map((ad)=>({
          title: ad.title,
          similarity: ad.semantic_similarity,
          campaign_id: ad.campaigns.id,
          campaign_strategy: ad.campaigns.targeting_strategy
        }))
    }), {
      headers: {
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    return new Response(JSON.stringify({
      error: error.message
    }), {
      status: 500,
      headers: {
        'Content-Type': 'application/json'
      }
    });
  }
});
