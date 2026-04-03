/**
 * Process Documents Function
 *
 * Handles document processing for capability campaigns.
 * Two modes:
 *   1. Multipart upload (legacy) — files sent directly
 *   2. Storage mode (new) — file already in Supabase Storage, receive path
 *
 * Extracts text (including PDF), chunks, generates embeddings, stores for RAG.
 * Updates capability_config.business_docs with extracted text summary.
 */

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { chunkText, generateEmbeddings, storeDocumentChunks } from '../_shared/embeddings.ts';

const STORAGE_BUCKET = 'knowledge-docs';
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const BUSINESS_DOCS_MAX_CHARS = 4000; // Threshold for static vs RAG

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-service-token',
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// ── Text Extraction ──────────────────────────────────────────────────

async function extractTextFromBuffer(
  buffer: ArrayBuffer,
  fileName: string,
  fileType: string,
): Promise<string> {
  const nameLower = fileName.toLowerCase();

  // PDF extraction
  if (fileType === 'application/pdf' || nameLower.endsWith('.pdf')) {
    return await extractPdfText(buffer);
  }

  // Everything else: decode as UTF-8 text first
  const text = new TextDecoder().decode(buffer);

  // Plain text / markdown
  if (fileType === 'text/plain' || nameLower.endsWith('.txt') || nameLower.endsWith('.md')) {
    return text;
  }

  // JSON
  if (fileType === 'application/json' || nameLower.endsWith('.json')) {
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      return text;
    }
  }

  // HTML — strip tags
  if (fileType === 'text/html' || nameLower.endsWith('.html')) {
    return text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  }

  // CSV — convert to readable format
  if (fileType === 'text/csv' || nameLower.endsWith('.csv')) {
    return text.split('\n').map((line) => line.replace(/,/g, ' | ')).join('\n');
  }

  // Default: try as text
  return text;
}

/**
 * Extract text from PDF using unpdf.
 * Falls back to a note if extraction fails.
 */
async function extractPdfText(buffer: ArrayBuffer): Promise<string> {
  try {
    // unpdf works in Deno/edge environments
    const { extractText } = await import('npm:unpdf');
    const { text } = await extractText(new Uint8Array(buffer));
    if (!text || text.trim().length === 0) {
      return '[PDF uploaded but no extractable text found — may be image-based]';
    }
    return text;
  } catch (err: any) {
    console.error('[process-documents] PDF extraction failed:', err.message);
    // Try a simpler approach — just look for text streams in the PDF binary
    try {
      const bytes = new Uint8Array(buffer);
      const rawText = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      // Extract text between BT/ET markers (PDF text objects)
      const textMatches = rawText.match(/\(([^)]+)\)/g);
      if (textMatches && textMatches.length > 10) {
        const extracted = textMatches
          .map((m) => m.slice(1, -1))
          .filter((t) => t.length > 2 && /[a-zA-Z]/.test(t))
          .join(' ');
        if (extracted.length > 100) {
          return extracted;
        }
      }
    } catch {
      // ignore fallback failures
    }
    return `[PDF uploaded: ${err.message}. The document is stored but text could not be extracted automatically.]`;
  }
}

// ── Legacy Text Extraction (for multipart File objects) ──────────────

async function extractTextFromFile(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  return extractTextFromBuffer(buffer, file.name, file.type);
}

// ══════════════════════════════════════════════════════════════════════

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const openaiKey = Deno.env.get('OPENAI_API_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseKey);

    // Determine mode: JSON body (storage mode) or multipart (legacy)
    const contentType = req.headers.get('content-type') || '';
    const isStorageMode = contentType.includes('application/json');

    let campaignId: string;
    let allChunks: string[] = [];
    let allMetadata: any[] = [];
    let processedDocuments: any[] = [];
    let allExtractedText = '';

    if (isStorageMode) {
      // ── Storage Mode: file already in Supabase Storage ─────────────
      const body = await req.json();
      campaignId = body.campaign_id;
      const storagePath = body.storage_path;
      const fileName = body.file_name;
      const fileType = body.file_type;

      if (!campaignId || !storagePath) {
        return jsonResponse({ error: 'campaign_id and storage_path required' }, 400);
      }

      console.log('[process-documents] Storage mode:', { campaignId, storagePath, fileName });

      // Download file from Storage
      const { data: fileData, error: downloadError } = await supabase.storage
        .from(STORAGE_BUCKET)
        .download(storagePath);

      if (downloadError || !fileData) {
        console.error('[process-documents] Download failed:', downloadError);
        return jsonResponse({ error: 'Failed to download file from storage' }, 500);
      }

      const buffer = await fileData.arrayBuffer();
      console.log('[process-documents] Downloaded:', fileName, buffer.byteLength, 'bytes');

      // Extract text
      const text = await extractTextFromBuffer(buffer, fileName, fileType);
      allExtractedText = text;

      // Chunk
      const chunks = chunkText(text, 500, 50);
      chunks.forEach((chunk, index) => {
        allChunks.push(chunk);
        allMetadata.push({
          file_name: fileName,
          file_type: fileType,
          storage_path: storagePath,
          chunk_index: index,
          total_chunks: chunks.length,
        });
      });

      processedDocuments.push({
        name: fileName,
        type: fileType,
        chunks_created: chunks.length,
        text_length: text.length,
      });

    } else {
      // ── Legacy Multipart Mode ──────────────────────────────────────
      // Validate auth for direct uploads
      const authHeader = req.headers.get('Authorization');
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return jsonResponse({ error: 'Missing authorization header' }, 401);
      }

      const token = authHeader.replace('Bearer ', '');
      const supabaseAuth = createClient(supabaseUrl, supabaseAnonKey);
      const { data: { user }, error: authError } = await supabaseAuth.auth.getUser(token);

      if (authError || !user) {
        return jsonResponse({ error: 'Invalid or expired token' }, 401);
      }

      const formData = await req.formData();
      campaignId = formData.get('campaign_id') as string;
      const files = formData.getAll('files') as File[];
      const chunkSize = parseInt((formData.get('chunk_size') as string) || '500');
      const chunkOverlap = parseInt((formData.get('chunk_overlap') as string) || '50');

      if (!campaignId) {
        return jsonResponse({ error: 'campaign_id is required' }, 400);
      }
      if (!files || files.length === 0) {
        return jsonResponse({ error: 'At least one file is required' }, 400);
      }

      // Verify ownership
      const { data: campaign } = await supabase
        .from('campaigns')
        .select('advertiser_id')
        .eq('id', campaignId)
        .single();

      if (campaign) {
        const { data: advertiser } = await supabase
          .from('advertisers')
          .select('contact_email')
          .eq('id', campaign.advertiser_id)
          .single();

        if (!advertiser || advertiser.contact_email !== user.email) {
          return jsonResponse({ error: 'Unauthorized' }, 403);
        }
      }

      for (const file of files) {
        if (file.size > MAX_FILE_SIZE) {
          return jsonResponse({ error: `File ${file.name} exceeds 10MB limit` }, 400);
        }

        try {
          const text = await extractTextFromFile(file);
          allExtractedText += text + '\n\n';
          const chunks = chunkText(text, chunkSize, chunkOverlap);

          chunks.forEach((chunk, index) => {
            allChunks.push(chunk);
            allMetadata.push({
              file_name: file.name,
              file_type: file.type,
              file_size: file.size,
              chunk_index: index,
              total_chunks: chunks.length,
            });
          });

          processedDocuments.push({
            name: file.name,
            type: file.type,
            size: file.size,
            chunks_created: chunks.length,
            text_length: text.length,
          });
        } catch (error: any) {
          processedDocuments.push({ name: file.name, error: error.message });
        }
      }
    }

    // ── Generate embeddings ──────────────────────────────────────────
    console.log(`[process-documents] Generating embeddings for ${allChunks.length} chunks...`);
    const embeddings = await generateEmbeddings(allChunks, openaiKey);

    // ── Store chunks in campaign_documents ────────────────────────────
    const stored = await storeDocumentChunks(supabase, campaignId, allChunks, embeddings, {
      files: allMetadata,
    });

    if (!stored) {
      return jsonResponse({ error: 'Failed to store document chunks' }, 500);
    }

    // ── Update capability_config.business_docs ───────────────────────
    const { data: campaign } = await supabase
      .from('campaigns')
      .select('capability_config')
      .eq('id', campaignId)
      .single();

    const currentConfig = campaign?.capability_config || {};

    // Small docs: full text in business_docs. Large docs: enable RAG.
    const businessDocs = allExtractedText.length <= BUSINESS_DOCS_MAX_CHARS
      ? allExtractedText.trim()
      : allExtractedText.substring(0, BUSINESS_DOCS_MAX_CHARS).trim() + '\n\n[Additional documentation available — relevant sections will be retrieved automatically]';

    // Update knowledge_sources status to 'processed'
    const updatedSources = (currentConfig.knowledge_sources || []).map((ks: any) => {
      const matchingDoc = processedDocuments.find((d) => d.name === ks.name);
      if (matchingDoc && !matchingDoc.error) {
        return { ...ks, status: 'processed', chunks: matchingDoc.chunks_created };
      }
      return ks;
    });

    await supabase
      .from('campaigns')
      .update({
        capability_config: {
          ...currentConfig,
          business_docs: businessDocs,
          documents_processed: true,
          total_chunks: allChunks.length,
          knowledge_sources: updatedSources,
          last_processed: new Date().toISOString(),
          rag_enabled: allExtractedText.length > BUSINESS_DOCS_MAX_CHARS,
        },
      })
      .eq('id', campaignId);

    console.log('[process-documents] Done:', {
      campaign_id: campaignId,
      chunks: allChunks.length,
      text_length: allExtractedText.length,
      rag_enabled: allExtractedText.length > BUSINESS_DOCS_MAX_CHARS,
    });

    return jsonResponse({
      success: true,
      campaign_id: campaignId,
      processed_documents: processedDocuments,
      total_chunks: allChunks.length,
      embeddings_generated: embeddings.filter((e) => e !== null).length,
      rag_enabled: allExtractedText.length > BUSINESS_DOCS_MAX_CHARS,
      message: 'Documents processed and ready for RAG',
    });

  } catch (error: any) {
    console.error('[process-documents] Error:', error);
    return jsonResponse({ error: 'Internal server error', message: error.message }, 500);
  }
});
