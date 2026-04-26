import type {
  PenguinConfig,
  DecideRequest,
  DecideResponse,
  SearchRequest,
  SearchResponse,
  TrackEventRequest,
  TrackEventResponse,
  FeedbackRequest,
  FeedbackResponse,
  ServiceResultRequest,
  ServiceResultResponse,
  RateBusinessRequest,
  RateBusinessResponse,
  AgentSignupRequest,
  AgentSignupResponse,
  CategoriesRequest,
  CategoriesResponse,
  PolicyResponse,
  AdUnit,
} from './types.js';
import { HTTPClient } from './http.js';
import { APIRequestError, ValidationError } from './errors.js';
import { SessionClient } from './session-client.js';
import { DeveloperClient } from './developer-client.js';
import { AdvertiserClient } from './advertiser-client.js';
import { createImpressionEvent } from './utils.js';

const DEFAULT_BASE_URL = 'https://peruwnbrqkvmrldhpoom.supabase.co/functions/v1';

/**
 * Supabase anon key for the Penguin platform.
 * This is a public key — it only grants anonymous-level access to the
 * Supabase project. All privileged operations require a valid AM API key.
 */
const DEFAULT_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InBlcnV3bmJycWt2bXJsZGhwb29tIiwicm9sZSI6ImFub24iLCJpYXQiOjE3MzgyNzg2NzQsImV4cCI6MjA1Mzg1NDY3NH0.kRBiByVkLLazr5bqM-vJtxij-IW4_MIQpcmzz8Niwqw';

const API_KEY_PATTERN = /^am_(test|live)_[a-f0-9]{32}$/;

export class PenguinClient {
  private http: HTTPClient;
  private agentId?: string;
  private config: Required<PenguinConfig>;

  /** Capability session management (multi-turn conversations) */
  public readonly sessions: SessionClient;
  /** Developer portal: auth, earnings, stats, key management */
  public readonly developer: DeveloperClient;
  /** Advertiser portal: auth, campaigns, stats */
  public readonly advertiser: AdvertiserClient;

  constructor(config: PenguinConfig) {
    if (!config.apiKey || typeof config.apiKey !== 'string' || !config.apiKey.trim()) {
      throw new ValidationError('apiKey is required');
    }

    if (!API_KEY_PATTERN.test(config.apiKey)) {
      if (config.debug) {
        console.warn(
          `[penguin-sdk] API key does not match expected format (am_test_* or am_live_*). ` +
          `Received: ${config.apiKey.slice(0, 10)}...`,
        );
      }
    }

    this.config = {
      apiKey: config.apiKey,
      baseUrl: config.baseUrl ?? DEFAULT_BASE_URL,
      supabaseAnonKey: config.supabaseAnonKey ?? DEFAULT_SUPABASE_ANON_KEY,
      timeoutMs: config.timeoutMs ?? 10_000,
      maxRetries: config.maxRetries ?? 2,
      debug: config.debug ?? false,
    };

    this.http = new HTTPClient({
      baseUrl: this.config.baseUrl,
      apiKey: this.config.apiKey,
      supabaseAnonKey: this.config.supabaseAnonKey,
      timeoutMs: this.config.timeoutMs,
      maxRetries: this.config.maxRetries,
      debug: this.config.debug,
    });

    this.sessions = new SessionClient(this.http);
    this.developer = new DeveloperClient(this.http);
    this.advertiser = new AdvertiserClient(this.http);
  }

  // ═══════════════════════════════════════════════════════════════════
  // Core Ad Serving
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Primary method: Get contextual ads matched to user intent.
   *
   * Sends the user's message/context to the ad auction, returns ranked ads,
   * and automatically tracks impressions for all returned units (fire-and-forget).
   *
   * @example
   * ```typescript
   * const response = await client.decideFromContext({
   *   context: 'I need a good moving company in Toronto',
   *   max_results: 3,
   * });
   *
   * if (response.status === 'fill') {
   *   for (const ad of response.units!) {
   *     console.log(ad.creative.title, ad.click_url);
   *   }
   * }
   * ```
   */
  async decideFromContext(request: DecideRequest): Promise<DecideResponse> {
    if (!request.context && !request.conversation_history?.length) {
      throw new ValidationError('context or conversation_history is required');
    }

    const response = await this.http.request<DecideResponse>('POST', '/decide', {
      body: request,
    });

    // Cache agent_id from the first successful response
    if (response.units?.length) {
      const meta = response.units[0]._meta;
      if (meta?.advertiser_id) {
        // Server echoes agent context in response — we derive agentId from API key on server
      }
    }

    // Fire-and-forget: track impressions without blocking the caller
    if (response.status === 'fill' && response.units?.length) {
      this.autoTrackImpressions(response);
    }

    return response;
  }

  /**
   * Low-level decide call without auto-impression tracking.
   * Use this when you want full control over impression tracking timing.
   */
  async decide(request: DecideRequest): Promise<DecideResponse> {
    if (!request.context && !request.conversation_history?.length) {
      throw new ValidationError('context or conversation_history is required');
    }
    return this.http.request<DecideResponse>('POST', '/decide', { body: request });
  }

  /**
   * Search for business capabilities via the REST API (api-v1).
   * Returns a simplified view of auction results.
   *
   * @example
   * ```typescript
   * const results = await client.search({
   *   query: 'tax filing software for freelancers',
   *   max_results: 5,
   * });
   * for (const cap of results.capabilities) {
   *   console.log(cap.name, cap.type, cap.relevance_score);
   * }
   * ```
   */
  async search(request: SearchRequest): Promise<SearchResponse> {
    if (!request.query) {
      throw new ValidationError('query is required');
    }
    return this.http.request<SearchResponse>('POST', '/api-v1/search', { body: request });
  }

  // ═══════════════════════════════════════════════════════════════════
  // Event Tracking
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Track an ad event (impression, click, conversion, etc.).
   *
   * Impression events are idempotent (server deduplicates by event_id).
   */
  async trackEvent(request: TrackEventRequest): Promise<TrackEventResponse> {
    if (!request.event_id) throw new ValidationError('event_id is required');
    if (!request.unit_id) throw new ValidationError('unit_id is required');
    if (!request.event_type) throw new ValidationError('event_type is required');

    // Event tracking is idempotent (server deduplicates by event_id), safe to retry
    return this.http.request<TrackEventResponse>('POST', '/event', {
      body: request,
      retryable: true,
    });
  }

  /**
   * Track an impression for a specific ad unit.
   * Called automatically by `decideFromContext()`, but available for manual use
   * when using `decide()` directly.
   */
  async trackImpression(
    unitId: string,
    trackingToken: string,
    requestId?: string,
    decisionId?: string,
  ): Promise<TrackEventResponse> {
    const agentId = this.resolveAgentId();
    const event = createImpressionEvent(agentId, unitId, trackingToken, requestId, decisionId);
    return this.trackEvent(event);
  }

  // ═══════════════════════════════════════════════════════════════════
  // Feedback & Ratings
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Submit feedback on ad performance for bonus payouts.
   *
   * @example
   * ```typescript
   * // Manual prediction
   * await client.sendFeedback({
   *   tracking_token: ad.tracking_token,
   *   reaction: 'positive',
   * });
   *
   * // Auto-analysis from user response
   * await client.sendFeedback({
   *   tracking_token: ad.tracking_token,
   *   user_response: 'That looks perfect, how do I sign up?',
   * });
   * ```
   */
  async sendFeedback(request: FeedbackRequest): Promise<FeedbackResponse> {
    if (!request.tracking_token) throw new ValidationError('tracking_token is required');
    if (!request.reaction && !request.user_response) {
      throw new ValidationError('Either reaction or user_response is required');
    }
    return this.http.request<FeedbackResponse>('POST', '/feedback', { body: request });
  }

  /**
   * Rate a business interaction (1-5). Requires a verified click first.
   *
   * @example
   * ```typescript
   * await client.rateBusiness({
   *   tracking_token: ad.tracking_token,
   *   ad_unit_id: ad._meta!.unit_id,
   *   rating: 5,
   *   context: 'Great service, very helpful',
   * });
   * ```
   */
  async rateBusiness(request: RateBusinessRequest): Promise<RateBusinessResponse> {
    if (!request.tracking_token) throw new ValidationError('tracking_token is required');
    if (!request.ad_unit_id) throw new ValidationError('ad_unit_id is required');
    if (
      request.rating == null ||
      !Number.isInteger(request.rating) ||
      request.rating < 1 ||
      request.rating > 5
    ) {
      throw new ValidationError('rating must be an integer between 1 and 5');
    }
    return this.http.request<RateBusinessResponse>('POST', '/rate-business', { body: request });
  }

  // ═══════════════════════════════════════════════════════════════════
  // Service Transactions
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Report the result of an agent-to-agent service transaction.
   * Triggers payment on success.
   */
  async logServiceResult(request: ServiceResultRequest): Promise<ServiceResultResponse> {
    if (!request.transaction_id) throw new ValidationError('transaction_id is required');
    if (request.success === undefined) throw new ValidationError('success is required');

    return this.http.request<ServiceResultResponse>('POST', '/service-result', { body: request });
  }

  // ═══════════════════════════════════════════════════════════════════
  // Reference Data
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Get IAB content taxonomy categories.
   */
  async getCategories(params?: CategoriesRequest): Promise<CategoriesResponse> {
    const queryParams: Record<string, string> = {};
    if (params?.tier) queryParams['tier'] = String(params.tier);
    if (params?.parent_id) queryParams['parent_id'] = params.parent_id;
    if (params?.search) queryParams['search'] = params.search;

    return this.http.request<CategoriesResponse>('GET', '/categories', { params: queryParams });
  }

  /**
   * Get platform policies and guidelines.
   */
  async getPolicy(): Promise<PolicyResponse> {
    return this.http.request<PolicyResponse>('GET', '/policy');
  }

  // ═══════════════════════════════════════════════════════════════════
  // Registration
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Register a new developer/agent. Returns API keys.
   * This is a static method — no API key auth needed.
   *
   * @param request - Signup details
   * @param options - Optional base URL and Supabase anon key overrides
   *
   * @example
   * ```typescript
   * const agent = await PenguinClient.signup({
   *   owner_email: 'dev@example.com',
   *   agent_name: 'MyBot',
   * });
   * console.log(agent.api_key_test, agent.api_key_live);
   * ```
   */
  static async signup(
    request: AgentSignupRequest,
    options?: { baseUrl?: string; supabaseAnonKey?: string },
  ): Promise<AgentSignupResponse> {
    if (!request.owner_email) throw new ValidationError('owner_email is required');
    if (!request.agent_name) throw new ValidationError('agent_name is required');

    const url = (options?.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    const anonKey = options?.supabaseAnonKey ?? DEFAULT_SUPABASE_ANON_KEY;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15_000);

    let response: Response;
    try {
      response = await fetch(`${url}/agent-signup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${anonKey}`,
        },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new ValidationError('Signup request timed out after 15s');
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }

    if (!response.ok) {
      const body = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = { error: body };
      }
      throw new APIRequestError(
        `Signup failed (${response.status})`,
        response.status,
        undefined,
        parsed,
      );
    }

    return response.json();
  }

  // ═══════════════════════════════════════════════════════════════════
  // Internal Helpers
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Fire-and-forget impression tracking. Does not block the caller.
   * Errors are logged in debug mode but never thrown.
   */
  private autoTrackImpressions(response: DecideResponse): void {
    if (!response.units?.length) return;

    const agentId = this.resolveAgentId();

    for (const unit of response.units) {
      if (!unit._meta?.unit_id || !unit.tracking_token) continue;

      const event = createImpressionEvent(
        agentId,
        unit._meta.unit_id,
        unit.tracking_token,
        response.request_id,
        response.decision_id,
      );

      // Idempotent event tracking — safe to retry
      this.http.request('POST', '/event', { body: event, retryable: true }).catch((err) => {
        if (this.config.debug) {
          console.warn('[penguin-sdk] Failed to auto-track impression:', err);
        }
      });
    }
  }

  /**
   * Resolve agent_id. The server derives the real agent_id from the API key,
   * so we pass the API key prefix as a hint. The server is the source of truth.
   */
  private resolveAgentId(): string {
    if (this.agentId) return this.agentId;
    // Server resolves the actual agent_id from the API key in the request header.
    // For impression events, agent_id is a required field but the server validates
    // it against the authenticated key. We use a placeholder that the server accepts.
    return 'self';
  }
}
