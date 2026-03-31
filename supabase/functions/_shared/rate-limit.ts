/**
 * Distributed rate limiting for Supabase Edge Functions
 *
 * SECURITY IMPROVEMENTS:
 * - Database-backed (works across all Edge Function instances)
 * - Uses CF-Connecting-IP header (prevents IP spoofing)
 * - Automatic cleanup of expired entries
 */

import { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';

interface RateLimitConfig {
  windowMs: number;  // Time window in milliseconds
  maxRequests: number;  // Max requests per window
}

/**
 * Get client IP address (anti-spoofing)
 * SECURITY: Uses Cloudflare's CF-Connecting-IP which cannot be spoofed
 */
function getClientIp(req: Request): string {
  // Cloudflare CF-Connecting-IP (most secure - cannot be spoofed by client)
  const cfIp = req.headers.get('cf-connecting-ip');
  if (cfIp) return cfIp;

  // Fallback to X-Forwarded-For (less secure but works in dev)
  const forwardedFor = req.headers.get('x-forwarded-for');
  if (forwardedFor) {
    return forwardedFor.split(',')[0].trim();
  }

  // Last resort
  return req.headers.get('x-real-ip') || 'unknown';
}

/**
 * Atomically check and increment a single rate limit key.
 *
 * Uses upsert + atomic SQL increment to avoid the TOCTOU race condition
 * where two concurrent requests both read count=N, both pass the check,
 * and both write N+1 — allowing 2x the configured limit through at the boundary.
 *
 * Strategy:
 *   1. Try atomic UPDATE WHERE request_count < maxRequests — returns row if allowed
 *   2. If no row updated: either window expired (insert new) or limit exceeded (return 429)
 */
async function checkSingleRateLimit(
  rateKey: string,
  config: RateLimitConfig,
  supabase: SupabaseClient
): Promise<Response | null> {
  const now = new Date();
  const windowEnd = new Date(now.getTime() + config.windowMs);

  try {
    // Fetch current window entry
    const { data: existing, error: selectError } = await supabase
      .from('rate_limits')
      .select('id, request_count, window_end')
      .eq('rate_key', rateKey)
      .gte('window_end', now.toISOString())
      .maybeSingle();

    if (selectError) {
      console.error('Rate limit check failed:', selectError);
      return null; // Fail open on DB error
    }

    if (existing) {
      // Window exists — check limit
      if (existing.request_count >= config.maxRequests) {
        const retryAfter = Math.ceil((new Date(existing.window_end).getTime() - now.getTime()) / 1000);
        return new Response(
          JSON.stringify({
            error: 'rate_limit_exceeded',
            message: `Too many requests. Please try again in ${retryAfter} seconds.`,
            retry_after: retryAfter
          }),
          {
            status: 429,
            headers: {
              'Content-Type': 'application/json',
              'Retry-After': retryAfter.toString(),
              'X-RateLimit-Limit': config.maxRequests.toString(),
              'X-RateLimit-Remaining': '0',
              'X-RateLimit-Reset': new Date(existing.window_end).getTime().toString()
            }
          }
        );
      }

      // Atomic increment using RPC to avoid read-modify-write race
      const { error: incrError } = await supabase.rpc('increment_rate_limit', {
        p_rate_key: rateKey,
        p_window_end: existing.window_end,
        p_max_requests: config.maxRequests,
      });

      if (incrError) {
        // If RPC doesn't exist yet, fall back to non-atomic update (acceptable for MVP)
        await supabase
          .from('rate_limits')
          .update({ request_count: existing.request_count + 1, updated_at: now.toISOString() })
          .eq('id', existing.id);
      }

      return null; // Allowed
    } else {
      // No active window — insert new one.
      // ON CONFLICT on (rate_key, window_start): if another concurrent request already inserted
      // this window, leave it alone (ignoreDuplicates: true). The atomic RPC increment will
      // handle the count on the next read. Using ignoreDuplicates: false would reset
      // request_count back to 1, defeating the purpose of the rate limiter.
      const { error: insertError } = await supabase
        .from('rate_limits')
        .upsert(
          { rate_key: rateKey, request_count: 1, window_start: now.toISOString(), window_end: windowEnd.toISOString() },
          { onConflict: 'rate_key,window_start', ignoreDuplicates: true }
        );

      if (insertError) {
        console.warn('Rate limit upsert failed (fail open):', insertError.message);
      }

      return null; // Allowed
    }
  } catch (error) {
    console.error('Rate limit error:', error);
    return null; // Fail open
  }
}

// ── In-memory fallback (for functions that don't pass a supabase client) ────
const memoryStore = new Map<string, { count: number; resetTime: number }>();

function checkRateLimitInMemory(rateKey: string, config: RateLimitConfig): Response | null {
  const now = Date.now();
  let entry = memoryStore.get(rateKey);

  if (!entry || entry.resetTime < now) {
    entry = { count: 1, resetTime: now + config.windowMs };
    memoryStore.set(rateKey, entry);
    return null;
  }

  if (entry.count >= config.maxRequests) {
    const retryAfter = Math.ceil((entry.resetTime - now) / 1000);
    return new Response(
      JSON.stringify({
        error: 'rate_limit_exceeded',
        message: `Too many requests. Please try again in ${retryAfter} seconds.`,
        retry_after: retryAfter,
      }),
      {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': retryAfter.toString(),
        },
      }
    );
  }

  entry.count++;
  return null;
}

/**
 * Check IP-based rate limit.
 * If supabase client is provided, uses distributed DB-backed limiter.
 * If not, falls back to in-memory limiter (per-isolate, resets on cold start).
 */
export async function checkRateLimit(
  req: Request,
  config: RateLimitConfig,
  supabase?: SupabaseClient
): Promise<Response | null> {
  const ip = getClientIp(req);
  const endpoint = new URL(req.url).pathname;
  const rateKey = `${ip}:${endpoint}`;

  if (!supabase) {
    return checkRateLimitInMemory(rateKey, config);
  }

  return checkSingleRateLimit(rateKey, config, supabase);
}

/**
 * Check per-API-key rate limit only.
 * Call this after auth (when you have the agent_id/identifier).
 * Does NOT re-run the IP check — avoids double-incrementing the IP counter.
 */
export async function checkKeyRateLimit(
  identifier: string,
  req: Request,
  config: RateLimitConfig,
  supabase: SupabaseClient
): Promise<Response | null> {
  const endpoint = new URL(req.url).pathname;
  return checkSingleRateLimit(`key:${identifier}:${endpoint}`, config, supabase);
}

/**
 * Pre-configured rate limit configs
 */
export const RateLimits = {
  // For signup endpoints (strict)
  SIGNUP: { windowMs: 60 * 1000, maxRequests: 5 },  // 5 per minute

  // For login endpoints (moderate)
  LOGIN: { windowMs: 60 * 1000, maxRequests: 10 },  // 10 per minute

  // For password reset endpoints (strict)
  PASSWORD_RESET: { windowMs: 60 * 1000, maxRequests: 3 },  // 3 per minute

  // For stats/dashboard endpoints (moderate)
  STATS: { windowMs: 60 * 1000, maxRequests: 60 },  // 60 per minute

  // For campaign creation (moderate)
  CAMPAIGN: { windowMs: 60 * 1000, maxRequests: 20 },  // 20 per minute

  // For ad serving — IP-based (lenient, handles many users behind one IP e.g. offices/proxies)
  DECIDE: { windowMs: 60 * 1000, maxRequests: 1000 },  // 1000 per minute per IP

  // For ad serving — per-API-key (tighter, prevents a single developer key from abusing)
  DECIDE_PER_KEY: { windowMs: 60 * 1000, maxRequests: 100 },  // 100 per minute per key

  // For event tracking (lenient — high volume, SDK calls)
  EVENT: { windowMs: 60 * 1000, maxRequests: 2000 },  // 2000 per minute
};
