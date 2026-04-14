import type { TrackEventRequest } from './types.js';

/**
 * Generate a UUID v4 string.
 */
export function generateUUID(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  // Fallback for older runtimes
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Create an event_id with `evt_` prefix.
 */
export function createEventId(): string {
  return `evt_${generateUUID()}`;
}

/**
 * Create an ISO 8601 timestamp for the current time.
 */
export function isoTimestamp(): string {
  return new Date().toISOString();
}

/**
 * Build an impression event payload ready to send to /event.
 */
export function createImpressionEvent(
  agentId: string,
  unitId: string,
  trackingToken: string,
  requestId?: string,
  decisionId?: string,
): TrackEventRequest {
  return {
    event_id: createEventId(),
    occurred_at: isoTimestamp(),
    agent_id: agentId,
    unit_id: unitId,
    event_type: 'impression',
    tracking_token: trackingToken,
    request_id: requestId,
    decision_id: decisionId,
  };
}

/**
 * Escape HTML entities to prevent XSS when rendering ad content in HTML contexts.
 */
export function escapeHTML(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

/**
 * Validate and sanitize a URL. Only allows http: and https: protocols.
 * Returns null if the URL is unsafe or malformed.
 */
export function sanitizeURL(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}
