// ═══════════════════════════════════════════════════════════════════════
// SDK Configuration
// ═══════════════════════════════════════════════════════════════════════

export interface PenguinConfig {
  /** Your API key (am_test_* or am_live_*) */
  apiKey: string;
  /** Base URL for the Supabase edge functions. Defaults to production. */
  baseUrl?: string;
  /** Supabase anonymous key for Authorization header. */
  supabaseAnonKey?: string;
  /** Request timeout in milliseconds. Default: 10000 */
  timeoutMs?: number;
  /** Maximum retry attempts for transient failures. Default: 2 */
  maxRetries?: number;
  /** Enable debug logging. Default: false */
  debug?: boolean;
}

// ═══════════════════════════════════════════════════════════════════════
// Core Ad Serving — /decide
// ═══════════════════════════════════════════════════════════════════════

export interface ConversationMessage {
  role: string;
  content: string;
}

export interface DecideRequest {
  context?: string;
  user_intent?: string;
  conversation_history?: ConversationMessage[];
  response_type?: 'ad' | 'agent';
  categories?: string[];
  blocked_categories?: string[];
  blocked_advertisers?: string[];
  min_quality_score?: number;
  min_relevance_score?: number;
  max_results?: number;
  response_format?: 'concise' | 'verbose' | 'minimal' | 'standard';
  max_wait_ms?: number;
  placement_id?: string;
}

export interface AdCreative {
  title: string;
  body: string;
  cta?: string;
  landing_url?: string;
  promo_code?: string;
  response_type?: string;
}

export interface AdScore {
  relevance?: number;
  quality?: number;
  bid?: number;
  final?: number;
}

export interface AdMeta {
  unit_id: string;
  campaign_id: string;
  advertiser_id?: string;
  clearing_price_cents?: number;
  position?: number;
  configured_type?: string;
}

export interface AdUnit {
  creative: AdCreative;
  click_url?: string;
  tracking_token: string;
  _score?: AdScore;
  _meta?: AdMeta;
}

export interface DecideResponse {
  status: 'fill' | 'no_fill';
  request_id: string;
  units?: AdUnit[];
  decision_id?: string;
}

// ═══════════════════════════════════════════════════════════════════════
// Search (api-v1 wrapper)
// ═══════════════════════════════════════════════════════════════════════

export interface SearchRequest {
  query: string;
  user_context?: string;
  max_results?: number;
}

export interface Capability {
  capability_id: string;
  ad_unit_id: string;
  type: 'static_offer' | 'dynamic_capability';
  name: string;
  description: string;
  cta: string;
  click_url?: string;
  clearing_price_cents: number;
  relevance_score: number;
}

export interface SearchResponse {
  capabilities: Capability[];
  message?: string;
}

// ═══════════════════════════════════════════════════════════════════════
// Event Tracking — /event
// ═══════════════════════════════════════════════════════════════════════

export type EventType = 'impression' | 'click' | 'conversion' | 'ad_shown' | 'ad_dismissed' | 'agent_call';

export interface TrackEventRequest {
  event_id: string;
  occurred_at: string;
  agent_id: string;
  unit_id: string;
  event_type: EventType;
  request_id?: string;
  decision_id?: string;
  tracking_token?: string;
  metadata?: Record<string, unknown>;
}

export interface TrackEventResponse {
  accepted: boolean;
  idempotent?: boolean;
}

// ═══════════════════════════════════════════════════════════════════════
// Feedback — /feedback
// ═══════════════════════════════════════════════════════════════════════

export interface FeedbackRequest {
  tracking_token: string;
  reaction?: 'positive' | 'neutral' | 'negative';
  user_response?: string;
  conversation_history?: string[];
  context?: string;
  idempotency_key?: string;
}

export interface FeedbackResponse {
  status: 'received';
  feedback_id: string;
  resolution_date?: string;
  potential_bonus?: string;
  message: string;
  sentiment_detected?: string;
  analysis_mode?: string;
}

// ═══════════════════════════════════════════════════════════════════════
// Service Result — /service-result
// ═══════════════════════════════════════════════════════════════════════

export interface ServiceResultRequest {
  transaction_id: string;
  success: boolean;
  metadata?: Record<string, unknown>;
}

export interface ServiceResultResponse {
  transaction_id: string;
  success: boolean;
  payment_triggered: boolean;
  payment_amount: number;
  message: string;
}

// ═══════════════════════════════════════════════════════════════════════
// Rate Business — /rate-business
// ═══════════════════════════════════════════════════════════════════════

export interface RateBusinessRequest {
  tracking_token: string;
  ad_unit_id: string;
  rating: 1 | 2 | 3 | 4 | 5;
  context?: string;
  idempotency_key?: string;
}

export interface RateBusinessResponse {
  status: 'received';
  rating_id: string;
  campaign_id: string;
}

// ═══════════════════════════════════════════════════════════════════════
// Agent Signup — /agent-signup
// ═══════════════════════════════════════════════════════════════════════

export interface AgentSignupRequest {
  owner_email: string;
  agent_name: string;
  sdk_type?: string;
  declared_placements?: string[];
  declared_capabilities?: string[];
}

export interface AgentSignupResponse {
  agent_id: string;
  api_key_live: string;
  api_key_test: string;
  owner_email: string;
  agent_name: string;
  environment: string;
  status: string;
  message: string;
  next_steps: string[];
}

// ═══════════════════════════════════════════════════════════════════════
// Capability Sessions — /capability-session
// ═══════════════════════════════════════════════════════════════════════

export interface SessionInitiateRequest {
  capability_id: string;
  ad_unit_id: string;
  clearing_price_cents: number;
  agent_id?: string;
  initial_data?: Record<string, unknown>;
}

export interface SessionInitiateResponse {
  session_id: string;
  status: 'active';
  message: string;
  pending_fields?: string[];
  structured_data?: Record<string, unknown>;
  expires_at: string;
}

export interface SessionMessageRequest {
  session_id: string;
  message: string;
  structured_data?: Record<string, unknown>;
}

export interface SessionMessageResponse {
  session_id: string;
  message: string;
  structured_data?: Record<string, unknown>;
  pending_fields?: string[];
  status: 'active';
}

export interface SessionEndRequest {
  session_id: string;
}

export interface SessionEndResponse {
  session_id: string;
  status: 'completed';
  summary: string;
  message_count: number;
  total_tokens: number;
  total_cost_usd: number;
}

export interface SessionConnectGitHubRequest {
  session_id: string;
  repo: string;
}

export interface SessionConnectGitHubResponse {
  connected?: boolean;
  auth_required?: boolean;
  auth_url?: string;
  repo?: string;
  message: string;
}

// ═══════════════════════════════════════════════════════════════════════
// Developer Auth & Dashboard
// ═══════════════════════════════════════════════════════════════════════

export interface DeveloperLoginRequest {
  email: string;
  password: string;
}

export interface DeveloperLoginResponse {
  session_token: string;
  developer_id: string;
  agent_id: string;
  agent_name: string;
}

export interface DeveloperDataResponse {
  developer_id: string;
  agent_id: string;
  agent_name: string;
  email: string;
  api_key_test?: string;
  api_key_live?: string;
  verified: boolean;
  created_at: string;
}

export interface DeveloperEarningsResponse {
  balances: {
    pending: number;
    available: number;
    lifetime: number;
  };
  recent_earnings: Array<{
    id: string;
    amount: number;
    campaign_id: string;
    status: string;
    occurred_at: string;
  }>;
}

export interface DeveloperStatsRequest {
  period?: string;
}

export interface DeveloperStatsResponse {
  impressions: number;
  clicks: number;
  conversions: number;
  ctr: number;
  earnings: number;
  period: string;
}

export interface DeveloperAnalyticsRequest {
  session_token: string;
  start_date?: string;
  end_date?: string;
  group_by?: 'day' | 'week' | 'month';
}

export interface DeveloperAnalyticsResponse {
  summary: Record<string, unknown>;
  by_period: Array<Record<string, unknown>>;
  by_campaign: Array<Record<string, unknown>>;
}

export interface DeveloperMetricsResponse {
  prediction_accuracy: number;
  total_predictions: number;
  bonus_earnings: number;
  by_period: Array<Record<string, unknown>>;
}

export interface RegenerateKeysRequest {
  session_token: string;
  key_type: 'test' | 'live' | 'both';
}

export interface RegenerateKeysResponse {
  api_key_test?: string;
  api_key_live?: string;
  previous_keys_expire_at: string;
  message: string;
}

// ═══════════════════════════════════════════════════════════════════════
// Advertiser Auth & Dashboard
// ═══════════════════════════════════════════════════════════════════════

export interface AdvertiserSignupRequest {
  email: string;
  password: string;
  company_name: string;
}

export interface AdvertiserSignupResponse {
  advertiser_id: string;
  company_name: string;
  status: string;
}

export interface AdvertiserLoginRequest {
  email: string;
  password: string;
}

export interface AdvertiserLoginResponse {
  session_token: string;
  advertiser_id: string;
  company_name: string;
  jwt?: string;
}

export interface AdvertiserStatsRequest {
  advertiser_key?: string;
  period?: string;
}

export interface AdvertiserStatsResponse {
  campaigns: Array<Record<string, unknown>>;
  totals: Record<string, unknown>;
}

export interface AdvertiserAnalyticsRequest {
  session_token: string;
  start_date?: string;
  end_date?: string;
  group_by?: 'day' | 'week' | 'month';
}

export interface AdvertiserAnalyticsResponse {
  summary: Record<string, unknown>;
  by_campaign: Array<Record<string, unknown>>;
  by_day: Array<Record<string, unknown>>;
  audience?: Record<string, unknown>;
}

// ═══════════════════════════════════════════════════════════════════════
// Campaign Management
// ═══════════════════════════════════════════════════════════════════════

export interface CampaignCreateRequest {
  name: string;
  ad_type: 'link' | 'recommendation' | 'service';
  daily_budget?: number;
  budget?: number;
  bid_amount?: number;
  bid_cpc?: number;
  creative: {
    title: string;
    body: string;
    cta?: string;
    landing_url?: string;
  };
  targeting?: {
    categories?: string[];
    keywords?: string[];
    locations?: string[];
  };
  capability_enabled?: boolean;
  capability_config?: Record<string, unknown>;
  response_type?: 'static_offer' | 'dynamic_capability';
}

export interface CampaignCreateResponse {
  campaign_id: string;
  ad_unit_id: string;
  status: string;
  message: string;
}

export interface CampaignUpdateRequest {
  campaign_id: string;
  session_token: string;
  updates?: Record<string, unknown>;
  status?: 'active' | 'paused' | 'completed';
}

export interface CampaignUpdateResponse {
  campaign_id: string;
  status: string;
  message: string;
}

// ═══════════════════════════════════════════════════════════════════════
// Categories / Policy
// ═══════════════════════════════════════════════════════════════════════

export interface CategoriesRequest {
  tier?: number;
  parent_id?: string;
  search?: string;
}

export interface IABCategory {
  id: string;
  name: string;
  tier: number;
  parent_id?: string;
}

export interface CategoriesResponse {
  categories: IABCategory[];
}

export interface PolicyResponse {
  version: string;
  content: string;
  [key: string]: unknown;
}

// ═══════════════════════════════════════════════════════════════════════
// Error Types
// ═══════════════════════════════════════════════════════════════════════

export interface APIErrorBody {
  error: string | { code: string; message: string; details?: unknown };
}
