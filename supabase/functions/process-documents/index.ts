/**
 * Process Documents Function
 *
 * Handles document uploads for capability campaigns
 * Extracts text, chunks it, generates embeddings, and stores for RAG
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { chunkText, generateEmbeddings, storeDocumentChunks } from '../_shared/embeddings.ts';
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};
// Text extraction based on file type
async function extractText(file) {
  const fileType = file.type;
  const fileName = file.name.toLowerCase();
  try {
    // Plain text files
    if (fileType === 'text/plain' || fileName.endsWith('.txt') || fileName.endsWith('.md')) {
      return await file.text();
    }
    // JSON files
    if (fileType === 'application/json' || fileName.endsWith('.json')) {
      const text = await file.text();
      const json = JSON.parse(text);
      // Convert JSON to readable text
      return JSON.stringify(json, null, 2);
    }
    // HTML files
    if (fileType === 'text/html' || fileName.endsWith('.html')) {
      const html = await file.text();
      // Simple HTML tag removal (for MVP)
      return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    }
    // CSV files
    if (fileType === 'text/csv' || fileName.endsWith('.csv')) {
      const csv = await file.text();
      // Convert CSV to readable format
      return csv.split('\n').map((line)=>line.replace(/,/g, ' | ')).join('\n');
    }
    // For PDF files, we'd need a library like pdf-parse
    // For MVP, we'll ask users to provide text/markdown files
    if (fileType === 'application/pdf' || fileName.endsWith('.pdf')) {
      console.warn('PDF processing not implemented in MVP - asking for text files');
      throw new Error('Please upload text, markdown, or HTML files. PDF support coming soon.');
    }
    // Default: try to read as text
    return await file.text();
  } catch (error) {
    console.error('Error extracting text:', error);
    throw new Error(`Failed to extract text from ${file.name}`);
  }
}
serve(async (req)=>{
  // Handle CORS
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    // Validate auth
    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return new Response(JSON.stringify({
        error: 'Missing or invalid authorization header'
      }), {
        status: 401,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Extract token
    const token = authHeader.replace('Bearer ', '');
    // Initialize Supabase
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
    const openaiKey = Deno.env.get('OPENAI_API_KEY');
    // Authenticate user with anon key
    const supabaseAuth = createClient(supabaseUrl, supabaseAnonKey);
    const { data: { user }, error: authError } = await supabaseAuth.auth.getUser(token);
    if (authError || !user) {
      return new Response(JSON.stringify({
        error: 'Invalid or expired token'
      }), {
        status: 401,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Use service role for database operations
    const supabase = createClient(supabaseUrl, supabaseKey);
    // Parse multipart form data
    const formData = await req.formData();
    const campaignId = formData.get('campaign_id');
    const files = formData.getAll('files');
    // Security: Validate file sizes
    const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
    for (const file of files){
      if (file.size > MAX_FILE_SIZE) {
        throw new Error(`File ${file.name} exceeds 10MB limit`);
      }
    }
    const chunkSize = parseInt(formData.get('chunk_size') || '500');
    const chunkOverlap = parseInt(formData.get('chunk_overlap') || '50');
    // Validate inputs
    if (!campaignId) {
      return new Response(JSON.stringify({
        error: 'campaign_id is required'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if (!files || files.length === 0) {
      return new Response(JSON.stringify({
        error: 'At least one file is required'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Verify campaign exists and user owns it
    const { data: campaign, error: campaignError } = await supabase.from('campaigns').select('id, capability_config, advertiser_id').eq('id', campaignId).single();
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
    // SECURITY: Verify user owns this campaign
    const { data: advertiser, error: advertiserError } = await supabase.from('advertisers').select('contact_email').eq('id', campaign.advertiser_id).single();
    if (advertiserError || !advertiser || advertiser.contact_email !== user.email) {
      return new Response(JSON.stringify({
        error: 'Unauthorized: You do not own this campaign'
      }), {
        status: 403,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Process each file
    const processedDocuments = [];
    const allChunks = [];
    const fileMetadata = [];
    for (const file of files){
      try {
        // Extract text from file
        const text = await extractText(file);
        // Store original file in Supabase Storage (optional for MVP)
        // For now, we'll just process the text
        // Chunk the text
        const chunks = chunkText(text, chunkSize, chunkOverlap);
        // Add to collection
        chunks.forEach((chunk, index)=>{
          allChunks.push(chunk);
          fileMetadata.push({
            file_name: file.name,
            file_type: file.type,
            file_size: file.size,
            chunk_index: index,
            total_chunks: chunks.length
          });
        });
        processedDocuments.push({
          name: file.name,
          type: file.type,
          size: file.size,
          chunks_created: chunks.length,
          text_length: text.length
        });
      } catch (error) {
        console.error(`Error processing file ${file.name}:`, error);
        processedDocuments.push({
          name: file.name,
          error: error.message
        });
      }
    }
    // Generate embeddings for all chunks in batch
    console.log(`Generating embeddings for ${allChunks.length} chunks...`);
    const embeddings = await generateEmbeddings(allChunks, openaiKey);
    // Store chunks with embeddings in database
    const stored = await storeDocumentChunks(supabase, campaignId, allChunks, embeddings, {
      files: fileMetadata
    });
    if (!stored) {
      return new Response(JSON.stringify({
        error: 'Failed to store document chunks'
      }), {
        status: 500,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Update campaign capability_config to indicate documents are processed
    const updatedConfig = {
      ...campaign.capability_config || {},
      documents_processed: true,
      total_chunks: allChunks.length,
      processed_files: processedDocuments.filter((d)=>!d.error).map((d)=>d.name),
      last_processed: new Date().toISOString()
    };
    const { error: updateError } = await supabase.from('campaigns').update({
      capability_config: updatedConfig
    }).eq('id', campaignId);
    if (updateError) {
      console.error('Failed to update campaign config:', updateError);
    }
    // Return success response
    return new Response(JSON.stringify({
      success: true,
      campaign_id: campaignId,
      processed_documents: processedDocuments,
      total_chunks: allChunks.length,
      embeddings_generated: embeddings.filter((e)=>e !== null).length,
      message: 'Documents processed and ready for RAG'
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    console.error('Error in process-documents:', error);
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
