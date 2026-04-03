/**
 * Upload Knowledge Documents
 *
 * Accepts file uploads for dynamic capability campaigns.
 * Stores files in Supabase Storage, then triggers process-documents
 * to extract text, chunk, embed, and make available for RAG.
 *
 * Auth: Same JWT as campaign-create (Supabase Auth Bearer token)
 *
 * POST /functions/v1/upload-knowledge-docs
 * Content-Type: multipart/form-data
 * Authorization: Bearer <supabase_jwt>
 *
 * Fields:
 *   campaign_id: UUID (required)
 *   file: binary (required, max 10MB)
 */

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;

const STORAGE_BUCKET = 'knowledge-docs';
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    // ── Auth ──────────────────────────────────────────────────────────
    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return jsonResponse({ error: 'Missing or invalid Authorization header' }, 401);
    }

    const token = authHeader.replace('Bearer ', '');
    const supabaseAuth = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    const { data: { user }, error: authError } = await supabaseAuth.auth.getUser(token);

    if (authError || !user) {
      return jsonResponse({ error: 'Invalid or expired token' }, 401);
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    // ── Parse multipart ──────────────────────────────────────────────
    const formData = await req.formData();
    const campaignId = formData.get('campaign_id') as string;
    const file = formData.get('file') as File;

    if (!campaignId) {
      return jsonResponse({ error: 'campaign_id is required' }, 400);
    }
    if (!file || !(file instanceof File)) {
      return jsonResponse({ error: 'file is required' }, 400);
    }
    if (file.size > MAX_FILE_SIZE) {
      return jsonResponse({ error: `File exceeds ${MAX_FILE_SIZE / 1024 / 1024}MB limit` }, 400);
    }

    console.log('[upload-knowledge-docs] Upload request:', {
      campaign_id: campaignId,
      file_name: file.name,
      file_type: file.type,
      file_size: file.size,
    });

    // ── Verify campaign ownership ────────────────────────────────────
    const { data: campaign, error: campaignError } = await supabase
      .from('campaigns')
      .select('id, advertiser_id, capability_config')
      .eq('id', campaignId)
      .single();

    if (campaignError || !campaign) {
      return jsonResponse({ error: 'Campaign not found' }, 404);
    }

    const { data: advertiser } = await supabase
      .from('advertisers')
      .select('contact_email')
      .eq('id', campaign.advertiser_id)
      .single();

    if (!advertiser || advertiser.contact_email !== user.email) {
      return jsonResponse({ error: 'Unauthorized: You do not own this campaign' }, 403);
    }

    // ── Upload to Supabase Storage ───────────────────────────────────
    const storagePath = `campaigns/${campaignId}/${file.name}`;
    const fileBuffer = await file.arrayBuffer();

    const { error: uploadError } = await supabase.storage
      .from(STORAGE_BUCKET)
      .upload(storagePath, fileBuffer, {
        contentType: file.type,
        upsert: true, // overwrite if same filename re-uploaded
      });

    if (uploadError) {
      console.error('[upload-knowledge-docs] Storage upload failed:', uploadError);
      return jsonResponse({ error: 'Failed to upload file', details: uploadError.message }, 500);
    }

    console.log('[upload-knowledge-docs] File stored:', storagePath);

    // ── Update campaign metadata ─────────────────────────────────────
    const currentConfig = campaign.capability_config || {};
    const currentSources = currentConfig.knowledge_sources || [];
    currentSources.push({
      name: file.name,
      type: file.type,
      storage_path: storagePath,
      size: file.size,
      uploaded_at: new Date().toISOString(),
      status: 'processing',
    });

    await supabase
      .from('campaigns')
      .update({
        capability_config: {
          ...currentConfig,
          knowledge_sources: currentSources,
        },
      })
      .eq('id', campaignId);

    // ── Trigger document processing (fire-and-forget) ────────────────
    console.log('[upload-knowledge-docs] Triggering process-documents...');

    fetch(`${SUPABASE_URL}/functions/v1/process-documents`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
        'X-Service-Token': SUPABASE_SERVICE_ROLE_KEY,
      },
      body: JSON.stringify({
        campaign_id: campaignId,
        storage_path: storagePath,
        file_name: file.name,
        file_type: file.type,
      }),
    }).then((res) => {
      console.log('[upload-knowledge-docs] process-documents response:', res.status);
    }).catch((err) => {
      console.error('[upload-knowledge-docs] process-documents trigger failed:', err.message);
    });

    return jsonResponse({
      success: true,
      storage_path: storagePath,
      file_name: file.name,
      file_size: file.size,
      processing_status: 'queued',
      message: 'File uploaded. Processing will complete in a few seconds.',
    });

  } catch (error: any) {
    console.error('[upload-knowledge-docs] Error:', error);
    return jsonResponse({ error: 'Internal server error', message: error.message }, 500);
  }
});
