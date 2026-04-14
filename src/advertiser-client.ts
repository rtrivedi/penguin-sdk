/**
 * Advertiser Portal sub-client.
 * Manages advertiser authentication, campaigns, stats, and analytics.
 */

import type { HTTPClient } from './http.js';
import type {
  AdvertiserSignupRequest,
  AdvertiserSignupResponse,
  AdvertiserLoginRequest,
  AdvertiserLoginResponse,
  AdvertiserStatsRequest,
  AdvertiserStatsResponse,
  AdvertiserAnalyticsRequest,
  AdvertiserAnalyticsResponse,
  CampaignCreateRequest,
  CampaignCreateResponse,
  CampaignUpdateRequest,
  CampaignUpdateResponse,
} from './types.js';
import { ValidationError } from './errors.js';

export class AdvertiserClient {
  constructor(private http: HTTPClient) {}

  /**
   * Sign up as a new advertiser.
   *
   * @example
   * ```typescript
   * const account = await client.advertiser.signup({
   *   email: 'ads@company.com',
   *   password: 'secure123',
   *   company_name: 'Acme Corp',
   * });
   * ```
   */
  async signup(request: AdvertiserSignupRequest): Promise<AdvertiserSignupResponse> {
    if (!request.email) throw new ValidationError('email is required');
    if (!request.password) throw new ValidationError('password is required');
    if (!request.company_name) throw new ValidationError('company_name is required');

    return this.http.request<AdvertiserSignupResponse>(
      'POST',
      '/advertiser-signup',
      { body: request, skipDefaultAuth: true },
    );
  }

  /**
   * Log in as an advertiser. Returns a session token and JWT.
   */
  async login(request: AdvertiserLoginRequest): Promise<AdvertiserLoginResponse> {
    if (!request.email) throw new ValidationError('email is required');
    if (!request.password) throw new ValidationError('password is required');

    return this.http.request<AdvertiserLoginResponse>(
      'POST',
      '/advertiser-login',
      { body: request, skipDefaultAuth: true },
    );
  }

  /**
   * Get advertiser campaign stats.
   */
  async getStats(params?: AdvertiserStatsRequest): Promise<AdvertiserStatsResponse> {
    const queryParams: Record<string, string> = {};
    if (params?.period) queryParams['period'] = params.period;

    const headers: Record<string, string> = {};
    if (params?.advertiser_key) headers['X-Advertiser-Key'] = params.advertiser_key;

    return this.http.request<AdvertiserStatsResponse>(
      'GET',
      '/advertiser-stats',
      { skipDefaultAuth: true, headers, params: queryParams },
    );
  }

  /**
   * Get advertiser analytics.
   */
  async getAnalytics(
    sessionToken: string,
    params?: Omit<AdvertiserAnalyticsRequest, 'session_token'>,
  ): Promise<AdvertiserAnalyticsResponse> {
    if (!sessionToken) throw new ValidationError('sessionToken is required');

    return this.http.request<AdvertiserAnalyticsResponse>(
      'POST',
      '/advertiser-analytics',
      { body: { session_token: sessionToken, ...params }, skipDefaultAuth: true },
    );
  }

  /**
   * Create a new campaign. Requires a JWT from advertiser login.
   *
   * @example
   * ```typescript
   * const campaign = await client.advertiser.createCampaign('jwt_token', {
   *   name: 'Summer Sale',
   *   ad_type: 'link',
   *   budget: 5000,
   *   bid_cpc: 50,
   *   creative: {
   *     title: 'Summer Sale - 50% Off',
   *     body: 'Limited time offer',
   *     cta: 'Shop Now',
   *     landing_url: 'https://example.com/sale',
   *   },
   * });
   * ```
   */
  async createCampaign(jwt: string, request: CampaignCreateRequest): Promise<CampaignCreateResponse> {
    if (!jwt) throw new ValidationError('jwt is required for campaign creation');
    if (!request.name) throw new ValidationError('name is required');
    if (!request.ad_type) throw new ValidationError('ad_type is required');
    if (!request.creative) throw new ValidationError('creative is required');

    return this.http.request<CampaignCreateResponse>(
      'POST',
      '/campaign-create',
      {
        body: request,
        skipDefaultAuth: true,
        headers: { Authorization: `Bearer ${jwt}` },
      },
    );
  }

  /**
   * Update an existing campaign.
   */
  async updateCampaign(request: CampaignUpdateRequest): Promise<CampaignUpdateResponse> {
    if (!request.campaign_id) throw new ValidationError('campaign_id is required');
    if (!request.session_token) throw new ValidationError('session_token is required');

    return this.http.request<CampaignUpdateResponse>(
      'POST',
      '/campaign-update',
      { body: request, skipDefaultAuth: true },
    );
  }
}
