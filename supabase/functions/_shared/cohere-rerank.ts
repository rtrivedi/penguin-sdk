/**
 * Cohere cross-encoder reranking shared module.
 *
 * Calls Cohere Rerank API to rerank candidates by relevance to a user query.
 * Returns candidates with cohere_relevance_score populated.
 * Falls back to original candidates if Cohere call fails.
 */

export async function cohereRerank(
  userQuery: string,
  candidates: any[],
): Promise<any[]> {
  const cohereApiKey = Deno.env.get('COHERE_API_KEY');
  if (!cohereApiKey) {
    console.warn('[cohere-rerank] COHERE_API_KEY not configured, skipping reranking');
    return candidates;
  }

  if (candidates.length === 0) {
    return candidates;
  }

  try {
    const documents = candidates.map((ad: any) => {
      const parts = [
        ad.title || '',
        ad.body || '',
        ad.campaigns?.intent_description || '',
      ].filter(Boolean);
      return parts.join('. ');
    });

    const response = await fetch('https://api.cohere.ai/v1/rerank', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${cohereApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'rerank-english-v3.0',
        query: userQuery,
        documents,
        top_n: 10,
      }),
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.warn('[cohere-rerank] API error (falling back to cosine scores):', response.status, errorText);
      return candidates;
    }

    const data = await response.json();
    const results = data.results || [];

    const scoreMap = new Map<number, number>();
    for (const result of results) {
      scoreMap.set(result.index, result.relevance_score);
    }

    const reranked = candidates.map((ad: any, idx: number) => {
      if (scoreMap.has(idx)) {
        return { ...ad, cohere_relevance_score: scoreMap.get(idx) };
      }
      return { ...ad, cohere_relevance_score: null };
    });

    console.log(`[cohere-rerank] Reranked ${results.length} candidates`);
    return reranked;
  } catch (error: any) {
    console.warn('[cohere-rerank] Failed (falling back to cosine scores):', error.message || error);
    return candidates;
  }
}

/**
 * 2-tier hybrid relevance scoring.
 * Cohere full-trust when confident (>0.7), otherwise normalized cosine fallback.
 * Cosine is rescaled from [threshold, 1.0] → [0.70, 1.0].
 */
export function computeHybridRelevance(
  cosineScore: number,
  cohereScore: number | null,
  semanticThreshold: number = 0.25
): number {
  if (cohereScore !== null && cohereScore > 0.7) {
    return cohereScore;
  } else if (cosineScore >= semanticThreshold) {
    return 0.7 + (cosineScore - semanticThreshold) * (0.3 / (1.0 - semanticThreshold));
  } else {
    return Math.max(cohereScore ?? 0, cosineScore);
  }
}
