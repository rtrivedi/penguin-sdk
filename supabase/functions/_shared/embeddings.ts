/**
 * Shared Embeddings Utilities
 *
 * Common functions for generating embeddings and building embedding text
 * Used by campaign-create, capability-executor, and document-processor
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';

const OPENAI_EMBEDDING_MODEL = 'text-embedding-3-small';
const EMBEDDING_DIMENSION = 1536;
const MAX_EMBEDDING_LENGTH = 8000; // Character limit for embedding generation

/**
 * Build text for embedding from semantic fields.
 * Heavily weights example_queries (3x) and trigger_contexts (2x) because
 * these are closest to actual user query language. Excludes ideal_customer,
 * problem_solved, and negative_contexts to avoid polluting the embedding
 * with non-query-like text. No prefixed labels — just natural language
 * concatenated with periods.
 */
export function buildEmbeddingText(fields: {
  intent_description?: string;
  value_proposition?: string;
  trigger_contexts?: string[];
  example_queries?: string[];
  title?: string;
  body?: string;
}): string {
  const parts: string[] = [];

  // Highest weight: example queries (repeat 3x — these ARE user language)
  if (fields.example_queries && fields.example_queries.length > 0) {
    for (let i = 0; i < 3; i++) {
      parts.push(fields.example_queries.join('. '));
    }
  }

  // High weight: trigger contexts (repeat 2x — close to user language)
  if (fields.trigger_contexts && fields.trigger_contexts.length > 0) {
    for (let i = 0; i < 2; i++) {
      parts.push(fields.trigger_contexts.join('. '));
    }
  }

  // Ad creative title and body — what the user actually sees
  if (fields.title) {
    parts.push(fields.title);
  }
  if (fields.body) {
    parts.push(fields.body);
  }

  // Intent description and value proposition — no labels
  if (fields.intent_description) {
    parts.push(fields.intent_description);
  }
  if (fields.value_proposition) {
    parts.push(fields.value_proposition);
  }

  const text = parts.join('. ').trim();

  // Ensure we don't exceed max length
  if (text.length > MAX_EMBEDDING_LENGTH) {
    return text.substring(0, MAX_EMBEDDING_LENGTH);
  }

  return text;
}

/**
 * Generate embedding vector from text using OpenAI
 */
export async function generateEmbedding(
  text: string,
  apiKey: string
): Promise<number[] | null> {
  if (!text || !apiKey) {
    console.error('Missing text or API key for embedding generation');
    return null;
  }

  // Truncate if too long
  const inputText = text.length > MAX_EMBEDDING_LENGTH
    ? text.substring(0, MAX_EMBEDDING_LENGTH)
    : text;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000); // 5 second timeout

    const response = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: OPENAI_EMBEDDING_MODEL,
        input: inputText,
        dimensions: EMBEDDING_DIMENSION,
      }),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!response.ok) {
      const error = await response.text();
      console.error('OpenAI embedding error:', error);
      return null;
    }

    const data = await response.json();

    if (!data.data?.[0]?.embedding) {
      console.error('Invalid embedding response structure');
      return null;
    }

    return data.data[0].embedding;
  } catch (error) {
    if (error.name === 'AbortError') {
      console.error('Embedding generation timeout');
    } else {
      console.error('Embedding generation error:', error);
    }
    return null;
  }
}

/**
 * Generate embeddings for multiple texts in batch (more efficient)
 */
export async function generateEmbeddings(
  texts: string[],
  apiKey: string
): Promise<(number[] | null)[]> {
  if (!texts.length || !apiKey) {
    return texts.map(() => null);
  }

  // OpenAI supports batch embedding, but has token limits
  // Split into batches if needed (max ~8000 tokens per batch)
  const MAX_BATCH_SIZE = 20; // Conservative batch size
  const results: (number[] | null)[] = [];

  for (let i = 0; i < texts.length; i += MAX_BATCH_SIZE) {
    const batch = texts.slice(i, i + MAX_BATCH_SIZE);

    // Truncate each text if needed
    const truncatedBatch = batch.map(text =>
      text.length > MAX_EMBEDDING_LENGTH
        ? text.substring(0, MAX_EMBEDDING_LENGTH)
        : text
    );

    try {
      const response = await fetch('https://api.openai.com/v1/embeddings', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: OPENAI_EMBEDDING_MODEL,
          input: truncatedBatch,
          dimensions: EMBEDDING_DIMENSION,
        }),
      });

      if (!response.ok) {
        const error = await response.text();
        console.error('Batch embedding error:', error);
        // Return nulls for this batch
        results.push(...batch.map(() => null));
        continue;
      }

      const data = await response.json();

      // Extract embeddings in order
      const batchResults = data.data
        ?.sort((a: any, b: any) => a.index - b.index)
        ?.map((item: any) => item.embedding) || batch.map(() => null);

      results.push(...batchResults);
    } catch (error) {
      console.error('Batch embedding error:', error);
      results.push(...batch.map(() => null));
    }
  }

  return results;
}

/**
 * Chunk text for document processing
 * Splits text into smaller chunks with overlap for better context
 */
export function chunkText(
  text: string,
  chunkSize: number = 500,
  overlap: number = 50
): string[] {
  if (!text) return [];

  const chunks: string[] = [];
  let start = 0;

  while (start < text.length) {
    let end = start + chunkSize;

    // Try to break at a sentence boundary
    if (end < text.length) {
      const lastPeriod = text.lastIndexOf('.', end);
      const lastNewline = text.lastIndexOf('\n', end);
      const breakPoint = Math.max(lastPeriod, lastNewline);

      if (breakPoint > start + chunkSize * 0.5) {
        end = breakPoint + 1;
      }
    }

    chunks.push(text.substring(start, end).trim());

    // Move start position with overlap
    start = end - overlap;
  }

  return chunks.filter(chunk => chunk.length > 0);
}

/**
 * Calculate cosine similarity between two vectors
 * Used for client-side similarity calculations if needed
 */
export function cosineSimilarity(vecA: number[], vecB: number[]): number {
  if (vecA.length !== vecB.length) {
    throw new Error('Vectors must have the same length');
  }

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < vecA.length; i++) {
    dotProduct += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }

  if (normA === 0 || normB === 0) {
    return 0;
  }

  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Store document chunks with embeddings in the database
 */
export async function storeDocumentChunks(
  supabase: any,
  campaignId: string,
  chunks: string[],
  embeddings: (number[] | null)[],
  metadata?: any
): Promise<boolean> {
  try {
    const records = chunks.map((chunk, index) => ({
      campaign_id: campaignId,
      chunk_text: chunk,
      chunk_embedding: embeddings[index],
      chunk_index: index,
      metadata: metadata || {},
    }));

    // Delete existing chunks for this campaign first
    const { error: deleteError } = await supabase
      .from('campaign_documents')
      .delete()
      .eq('campaign_id', campaignId);

    if (deleteError) {
      console.error('Error deleting old chunks:', deleteError);
      return false;
    }

    // Insert new chunks
    const { error: insertError } = await supabase
      .from('campaign_documents')
      .insert(records);

    if (insertError) {
      console.error('Error storing document chunks:', insertError);
      return false;
    }

    return true;
  } catch (error) {
    console.error('Error in storeDocumentChunks:', error);
    return false;
  }
}