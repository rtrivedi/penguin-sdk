/**
 * Developer Portal sub-client.
 * Manages developer authentication, earnings, stats, analytics, and key management.
 */

import type { HTTPClient } from './http.js';
import type {
  DeveloperLoginRequest,
  DeveloperLoginResponse,
  DeveloperDataResponse,
  DeveloperEarningsResponse,
  DeveloperStatsRequest,
  DeveloperStatsResponse,
  DeveloperAnalyticsRequest,
  DeveloperAnalyticsResponse,
  DeveloperMetricsResponse,
  RegenerateKeysRequest,
  RegenerateKeysResponse,
} from './types.js';
import { ValidationError } from './errors.js';

export class DeveloperClient {
  constructor(private http: HTTPClient) {}

  /**
   * Log in as a developer. Returns a session token for subsequent calls.
   *
   * @example
   * ```typescript
   * const session = await client.developer.login({
   *   email: 'dev@example.com',
   *   password: 'secret',
   * });
   * console.log(session.session_token);
   * ```
   */
  async login(request: DeveloperLoginRequest): Promise<DeveloperLoginResponse> {
    if (!request.email) throw new ValidationError('email is required');
    if (!request.password) throw new ValidationError('password is required');

    return this.http.request<DeveloperLoginResponse>(
      'POST',
      '/developer-login',
      { body: request, skipDefaultAuth: true },
    );
  }

  /**
   * Get developer account data using a session token.
   */
  async getData(sessionToken: string): Promise<DeveloperDataResponse> {
    if (!sessionToken) throw new ValidationError('sessionToken is required');

    return this.http.request<DeveloperDataResponse>(
      'POST',
      '/developer-data',
      { body: { session_token: sessionToken }, skipDefaultAuth: true },
    );
  }

  /**
   * Get developer earnings breakdown. Uses X-API-Key header.
   *
   * @example
   * ```typescript
   * const earnings = await client.developer.getEarnings();
   * console.log(earnings.balances.available);
   * ```
   */
  async getEarnings(): Promise<DeveloperEarningsResponse> {
    return this.http.request<DeveloperEarningsResponse>(
      'GET',
      '/developer-earnings',
      {
        skipDefaultAuth: true,
        headers: { 'X-API-Key': this.http.apiKey },
      },
    );
  }

  /**
   * Get developer performance stats.
   */
  async getStats(params?: DeveloperStatsRequest): Promise<DeveloperStatsResponse> {
    const queryParams: Record<string, string> = {};
    if (params?.period) queryParams['period'] = params.period;

    return this.http.request<DeveloperStatsResponse>('GET', '/developer-stats', {
      params: queryParams,
    });
  }

  /**
   * Get detailed developer analytics.
   */
  async getAnalytics(
    sessionToken: string,
    params?: Omit<DeveloperAnalyticsRequest, 'session_token'>,
  ): Promise<DeveloperAnalyticsResponse> {
    if (!sessionToken) throw new ValidationError('sessionToken is required');

    return this.http.request<DeveloperAnalyticsResponse>(
      'POST',
      '/developer-analytics',
      { body: { session_token: sessionToken, ...params }, skipDefaultAuth: true },
    );
  }

  /**
   * Get feedback prediction accuracy metrics.
   */
  async getMetrics(sessionToken: string): Promise<DeveloperMetricsResponse> {
    if (!sessionToken) throw new ValidationError('sessionToken is required');

    return this.http.request<DeveloperMetricsResponse>(
      'POST',
      '/developer-metrics',
      { body: { session_token: sessionToken }, skipDefaultAuth: true },
    );
  }

  /**
   * Regenerate API keys with a grace period for the old keys.
   *
   * @example
   * ```typescript
   * const newKeys = await client.developer.regenerateKeys({
   *   session_token: 'tok_abc',
   *   key_type: 'test',
   * });
   * console.log(newKeys.api_key_test);
   * ```
   */
  async regenerateKeys(request: RegenerateKeysRequest): Promise<RegenerateKeysResponse> {
    if (!request.session_token) throw new ValidationError('session_token is required');
    if (!request.key_type) throw new ValidationError('key_type is required');

    return this.http.request<RegenerateKeysResponse>(
      'POST',
      '/regenerate-keys',
      { body: request, skipDefaultAuth: true },
    );
  }
}
