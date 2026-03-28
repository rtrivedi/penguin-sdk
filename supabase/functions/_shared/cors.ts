/**
 * CORS utility for Supabase Edge Functions
 *
 * Restricts access to whitelisted frontend domains only
 */

const allowedOrigins = [
  'https://gleam-start-page.lovable.app', // Production
  'https://api.attentionmarket.ai', // Custom domain
  'http://localhost:5173', // Local development
  'http://localhost:3000', // Local development (alternative port)
];

/**
 * Check if origin is allowed
 * Allows: specific domains + all Lovable domains (*.lovable.app, *.lovableproject.com)
 */
function isOriginAllowed(origin: string | null): boolean {
  if (!origin) return false;

  // Check exact matches
  if (allowedOrigins.includes(origin)) return true;

  // Allow all Lovable domains (production and preview)
  if (origin.endsWith('.lovable.app') || origin.endsWith('.lovableproject.com')) {
    return origin.startsWith('https://');
  }

  return false;
}

/**
 * Get CORS headers for the given request
 * Only allows whitelisted origins
 */
export function getCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('origin');

  // Check if origin is allowed
  const allowedOrigin = isOriginAllowed(origin)
    ? origin!
    : allowedOrigins[0]; // Default to production

  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Credentials': 'true',
  };
}

/**
 * Basic CORS headers (for backwards compatibility)
 * Use getCorsHeaders(req) for secure CORS instead
 */
export const corsHeaders = {
  'Access-Control-Allow-Origin': allowedOrigins[0],
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
};
