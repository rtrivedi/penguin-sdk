import { describe, it, expect } from 'vitest';
import {
  PenguinClient,
  ValidationError,
  APIRequestError,
  generateUUID,
  createEventId,
  isoTimestamp,
  createImpressionEvent,
  escapeHTML,
  sanitizeURL,
  HTTPClient,
} from '../src/index.js';

// ═══════════════════════════════════════════════════════════════════
// PenguinClient
// ═══════════════════════════════════════════════════════════════════

describe('PenguinClient', () => {
  it('throws ValidationError if apiKey is missing', () => {
    expect(() => new PenguinClient({ apiKey: '' })).toThrow(ValidationError);
  });

  it('throws ValidationError if apiKey is whitespace', () => {
    expect(() => new PenguinClient({ apiKey: '   ' })).toThrow(ValidationError);
  });

  it('creates client with valid apiKey', () => {
    const client = new PenguinClient({ apiKey: 'am_test_abc123def456789012345678' });
    expect(client).toBeInstanceOf(PenguinClient);
  });

  it('exposes sub-clients', () => {
    const client = new PenguinClient({ apiKey: 'am_test_abc123def456789012345678' });
    expect(client.sessions).toBeDefined();
    expect(client.developer).toBeDefined();
    expect(client.advertiser).toBeDefined();
  });

  it('accepts custom baseUrl and config', () => {
    const client = new PenguinClient({
      apiKey: 'am_test_abc123def456789012345678',
      baseUrl: 'https://custom.example.com',
      timeoutMs: 5000,
      maxRetries: 0,
      debug: true,
    });
    expect(client).toBeInstanceOf(PenguinClient);
  });
});

// ═══════════════════════════════════════════════════════════════════
// Validation
// ═══════════════════════════════════════════════════════════════════

describe('PenguinClient.decideFromContext validation', () => {
  const client = new PenguinClient({ apiKey: 'am_test_abc123def456789012345678' });

  it('throws if context is empty', async () => {
    await expect(client.decideFromContext({ context: '' })).rejects.toThrow(ValidationError);
  });
});

describe('PenguinClient.sendFeedback validation', () => {
  const client = new PenguinClient({ apiKey: 'am_test_abc123def456789012345678' });

  it('throws if tracking_token is missing', async () => {
    await expect(
      client.sendFeedback({ tracking_token: '', reaction: 'positive' }),
    ).rejects.toThrow(ValidationError);
  });

  it('throws if neither reaction nor user_response is provided', async () => {
    await expect(
      client.sendFeedback({ tracking_token: 'trk_abc' }),
    ).rejects.toThrow(ValidationError);
  });
});

describe('PenguinClient.rateBusiness validation', () => {
  const client = new PenguinClient({ apiKey: 'am_test_abc123def456789012345678' });

  it('throws if rating is out of range', async () => {
    await expect(
      client.rateBusiness({
        tracking_token: 'trk_abc',
        ad_unit_id: 'unit_abc',
        rating: 6 as any,
      }),
    ).rejects.toThrow(ValidationError);
  });

  it('throws if rating is not an integer', async () => {
    await expect(
      client.rateBusiness({
        tracking_token: 'trk_abc',
        ad_unit_id: 'unit_abc',
        rating: 3.5 as any,
      }),
    ).rejects.toThrow(ValidationError);
  });

  it('throws if rating is null', async () => {
    await expect(
      client.rateBusiness({
        tracking_token: 'trk_abc',
        ad_unit_id: 'unit_abc',
        rating: null as any,
      }),
    ).rejects.toThrow(ValidationError);
  });
});

describe('PenguinClient.signup validation', () => {
  it('throws if owner_email is missing', async () => {
    await expect(
      PenguinClient.signup({ owner_email: '', agent_name: 'test' }),
    ).rejects.toThrow(ValidationError);
  });

  it('throws if agent_name is missing', async () => {
    await expect(
      PenguinClient.signup({ owner_email: 'test@test.com', agent_name: '' }),
    ).rejects.toThrow(ValidationError);
  });
});

describe('PenguinClient.logServiceResult validation', () => {
  const client = new PenguinClient({ apiKey: 'am_test_abc123def456789012345678' });

  it('throws if transaction_id is missing', async () => {
    await expect(
      client.logServiceResult({ transaction_id: '', success: true }),
    ).rejects.toThrow(ValidationError);
  });

  it('throws if success is undefined', async () => {
    await expect(
      client.logServiceResult({ transaction_id: 'txn_abc', success: undefined as any }),
    ).rejects.toThrow(ValidationError);
  });
});

// ═══════════════════════════════════════════════════════════════════
// HTTPClient
// ═══════════════════════════════════════════════════════════════════

describe('HTTPClient', () => {
  it('builds URLs correctly', () => {
    const client = new HTTPClient({
      baseUrl: 'https://example.com/v1',
      apiKey: 'test',
      supabaseAnonKey: 'test',
      timeoutMs: 5000,
      maxRetries: 0,
      debug: false,
    });

    expect(client.buildUrl('/foo')).toBe('https://example.com/v1/foo');
    expect(client.buildUrl('/bar', { key: 'value' })).toBe(
      'https://example.com/v1/bar?key=value',
    );
  });

  it('builds URLs with trailing slash on base', () => {
    const client = new HTTPClient({
      baseUrl: 'https://example.com/v1/',
      apiKey: 'test',
      supabaseAnonKey: 'test',
      timeoutMs: 5000,
      maxRetries: 0,
      debug: false,
    });

    expect(client.buildUrl('/foo')).toBe('https://example.com/v1/foo');
  });

  it('encodes query params', () => {
    const client = new HTTPClient({
      baseUrl: 'https://example.com',
      apiKey: 'test',
      supabaseAnonKey: 'test',
      timeoutMs: 5000,
      maxRetries: 0,
      debug: false,
    });

    expect(client.buildUrl('/search', { q: 'hello world' })).toBe(
      'https://example.com/search?q=hello+world',
    );
  });
});

// ═══════════════════════════════════════════════════════════════════
// Error Classes
// ═══════════════════════════════════════════════════════════════════

describe('Error classes', () => {
  it('APIRequestError has status, code, body', () => {
    const err = new APIRequestError('test', 404, 'not_found', { error: 'not found' });
    expect(err).toBeInstanceOf(APIRequestError);
    expect(err.status).toBe(404);
    expect(err.code).toBe('not_found');
    expect(err.body).toEqual({ error: 'not found' });
    expect(err.message).toBe('test');
    expect(err.name).toBe('APIRequestError');
  });

  it('ValidationError instanceof chain works', () => {
    const err = new ValidationError('bad input');
    expect(err instanceof ValidationError).toBe(true);
    expect(err instanceof Error).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════
// Utility Functions
// ═══════════════════════════════════════════════════════════════════

describe('Utility Functions', () => {
  describe('generateUUID', () => {
    it('returns a valid UUID v4 format', () => {
      const uuid = generateUUID();
      expect(uuid).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    });

    it('generates unique values', () => {
      const a = generateUUID();
      const b = generateUUID();
      expect(a).not.toBe(b);
    });
  });

  describe('createEventId', () => {
    it('returns evt_ prefixed string', () => {
      const id = createEventId();
      expect(id).toMatch(/^evt_/);
    });
  });

  describe('isoTimestamp', () => {
    it('returns ISO 8601 format', () => {
      const ts = isoTimestamp();
      expect(() => new Date(ts)).not.toThrow();
      expect(ts).toContain('T');
      expect(ts).toContain('Z');
    });
  });

  describe('createImpressionEvent', () => {
    it('builds a valid impression payload', () => {
      const event = createImpressionEvent('agt_abc', 'unit_xyz', 'trk_123', 'req_1', 'dec_1');
      expect(event.event_type).toBe('impression');
      expect(event.agent_id).toBe('agt_abc');
      expect(event.unit_id).toBe('unit_xyz');
      expect(event.tracking_token).toBe('trk_123');
      expect(event.event_id).toMatch(/^evt_/);
      expect(event.occurred_at).toBeTruthy();
      expect(event.request_id).toBe('req_1');
      expect(event.decision_id).toBe('dec_1');
    });

    it('handles optional parameters', () => {
      const event = createImpressionEvent('agt_abc', 'unit_xyz', 'trk_123');
      expect(event.request_id).toBeUndefined();
      expect(event.decision_id).toBeUndefined();
    });
  });
});

// ═══════════════════════════════════════════════════════════════════
// Security Utilities
// ═══════════════════════════════════════════════════════════════════

describe('Security Utilities', () => {
  describe('escapeHTML', () => {
    it('escapes HTML special characters', () => {
      expect(escapeHTML('<script>alert("xss")</script>')).toBe(
        '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;',
      );
    });

    it('escapes single quotes', () => {
      expect(escapeHTML("it's")).toBe("it&#x27;s");
    });

    it('escapes ampersands', () => {
      expect(escapeHTML('a & b')).toBe('a &amp; b');
    });

    it('handles empty string', () => {
      expect(escapeHTML('')).toBe('');
    });
  });

  describe('sanitizeURL', () => {
    it('allows https URLs', () => {
      expect(sanitizeURL('https://example.com')).toBe('https://example.com/');
    });

    it('allows http URLs', () => {
      expect(sanitizeURL('http://example.com')).toBe('http://example.com/');
    });

    it('blocks javascript: protocol', () => {
      expect(sanitizeURL('javascript:alert(1)')).toBeNull();
    });

    it('blocks JAVASCRIPT: protocol (case insensitive)', () => {
      expect(sanitizeURL('JAVASCRIPT:alert(1)')).toBeNull();
    });

    it('blocks data: protocol', () => {
      expect(sanitizeURL('data:text/html,<h1>hi</h1>')).toBeNull();
    });

    it('blocks file: protocol', () => {
      expect(sanitizeURL('file:///etc/passwd')).toBeNull();
    });

    it('blocks vbscript: protocol', () => {
      expect(sanitizeURL('vbscript:msgbox')).toBeNull();
    });

    it('blocks ftp: protocol', () => {
      expect(sanitizeURL('ftp://example.com')).toBeNull();
    });

    it('returns null for invalid URLs', () => {
      expect(sanitizeURL('not a url')).toBeNull();
    });

    it('returns null for empty string', () => {
      expect(sanitizeURL('')).toBeNull();
    });
  });
});
