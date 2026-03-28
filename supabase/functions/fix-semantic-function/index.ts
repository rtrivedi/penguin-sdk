import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { Pool } from 'https://deno.land/x/postgres@v0.17.0/mod.ts';
serve(async (req)=>{
  try {
    // Get database connection string from environment
    const dbUrl = Deno.env.get('SUPABASE_DB_URL') || `postgresql://postgres.peruwnbrqkvmrldhpoom:${Deno.env.get('DB_PASSWORD')}@aws-0-us-west-1.pooler.supabase.com:6543/postgres`;
    const pool = new Pool(dbUrl, 1);
    const connection = await pool.connect();
    try {
      // Drop existing function versions
      await connection.queryArray(`
        DO $$
        DECLARE r RECORD;
        BEGIN
          FOR r IN SELECT oid::regprocedure FROM pg_proc WHERE proname = 'find_ads_by_semantic_similarity' LOOP
            EXECUTE 'DROP FUNCTION ' || r.oid::regprocedure || ' CASCADE';
          END LOOP;
        END $$;
      `);
      // Create fixed function
      await connection.queryArray(`
        CREATE OR REPLACE FUNCTION find_ads_by_semantic_similarity(query_embedding TEXT, match_threshold FLOAT, match_count INT, placement_type TEXT)
        RETURNS TABLE (id UUID, campaign_id UUID, unit_type TEXT, ad_type TEXT, title TEXT, body TEXT, cta TEXT, action_url TEXT, status TEXT, impressions_count INT, clicks_count INT, conversions_count INT, created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ, teaser TEXT, recommendation_message TEXT, service_description TEXT, sponsor_name TEXT, disclosure_label TEXT, disclosure_explanation TEXT, semantic_similarity FLOAT, campaigns JSONB)
        AS $func$
        BEGIN
          RETURN QUERY
          SELECT au.id, au.campaign_id, au.unit_type, au.ad_type, au.title, au.body, au.cta, au.action_url, au.status, au.impressions_count, au.clicks_count, au.conversions_count, au.created_at, au.updated_at, au.teaser, au.recommendation_message, au.service_description, au.sponsor_name, au.disclosure_label, au.disclosure_explanation, (1 - (c.intent_embedding <=> query_embedding::vector))::FLOAT, jsonb_build_object('id', c.id, 'advertiser_id', c.advertiser_id, 'targeting_strategy', c.targeting_strategy, 'targeting_taxonomies', c.targeting_taxonomies, 'targeting_countries', c.targeting_countries, 'targeting_languages', c.targeting_languages, 'targeting_platforms', c.targeting_platforms, 'status', c.status, 'budget', c.budget, 'budget_spent', c.budget_spent, 'bid_cpm', c.bid_cpm, 'bid_cpc', c.bid_cpc, 'quality_score', c.quality_score, 'metadata', c.metadata, 'promo_code', c.promo_code, 'service_endpoint', c.service_endpoint, 'service_auth', c.service_auth, 'conversion_webhook', c.conversion_webhook)
          FROM ad_units au
          INNER JOIN campaigns c ON c.id = au.campaign_id
          WHERE au.status = 'active' AND c.status = 'active' AND au.unit_type = placement_type AND c.intent_embedding IS NOT NULL AND c.budget_spent < c.budget AND (1 - (c.intent_embedding <=> query_embedding::vector)) >= match_threshold
          ORDER BY 21 DESC LIMIT match_count;
        END;
        $func$ LANGUAGE plpgsql;
      `);
      // Grant permissions
      await connection.queryArray(`
        GRANT EXECUTE ON FUNCTION find_ads_by_semantic_similarity(TEXT, FLOAT, INT, TEXT) TO authenticated;
        GRANT EXECUTE ON FUNCTION find_ads_by_semantic_similarity(TEXT, FLOAT, INT, TEXT) TO anon;
        GRANT EXECUTE ON FUNCTION find_ads_by_semantic_similarity(TEXT, FLOAT, INT, TEXT) TO service_role;
      `);
      connection.release();
      return new Response(JSON.stringify({
        success: true,
        message: 'Semantic similarity function fixed!'
      }), {
        headers: {
          'Content-Type': 'application/json'
        }
      });
    } catch (error) {
      connection.release();
      throw error;
    }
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
