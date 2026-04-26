// Main client
export { PenguinClient } from './client.js';

// Sub-clients
export { SessionClient } from './session-client.js';
export { DeveloperClient } from './developer-client.js';
export { AdvertiserClient } from './advertiser-client.js';

// Conversation monitoring
export { ConversationMonitor } from './conversation-monitor.js';
export type { ConversationMonitorConfig } from './conversation-monitor.js';

// HTTP (for advanced/custom usage)
export { HTTPClient } from './http.js';
export type { HTTPClientConfig, RequestOptions } from './http.js';

// Errors
export {
  PenguinError,
  APIRequestError,
  NetworkError,
  TimeoutError,
  ValidationError,
} from './errors.js';

// Utilities
export {
  generateUUID,
  createEventId,
  isoTimestamp,
  createImpressionEvent,
  escapeHTML,
  sanitizeURL,
} from './utils.js';

// Types
export type {
  PenguinConfig,
  ConversationMessage,
  DecideRequest,
  DecideResponse,
  AdCreative,
  AdScore,
  AdMeta,
  AdUnit,
  SearchRequest,
  SearchResponse,
  Capability,
  EventType,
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
  SessionInitiateRequest,
  SessionInitiateResponse,
  SessionMessageRequest,
  SessionMessageResponse,
  SessionEndRequest,
  SessionEndResponse,
  SessionConnectGitHubRequest,
  SessionConnectGitHubResponse,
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
  CategoriesRequest,
  CategoriesResponse,
  IABCategory,
  PolicyResponse,
  APIErrorBody,
} from './types.js';
