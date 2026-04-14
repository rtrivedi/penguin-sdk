/**
 * Capability Session sub-client.
 * Manages multi-turn AI conversations via the capability-session endpoint.
 */

import type { HTTPClient } from './http.js';
import type {
  SessionInitiateRequest,
  SessionInitiateResponse,
  SessionMessageRequest,
  SessionMessageResponse,
  SessionEndRequest,
  SessionEndResponse,
  SessionConnectGitHubRequest,
  SessionConnectGitHubResponse,
} from './types.js';
import { ValidationError } from './errors.js';

export class SessionClient {
  constructor(private http: HTTPClient) {}

  /**
   * Initiate a new capability session.
   *
   * @example
   * ```typescript
   * const session = await client.sessions.initiate({
   *   capability_id: 'camp_abc',
   *   ad_unit_id: 'unit_xyz',
   *   clearing_price_cents: 25,
   * });
   * console.log(session.session_id, session.message);
   * ```
   */
  async initiate(request: SessionInitiateRequest): Promise<SessionInitiateResponse> {
    if (!request.capability_id) throw new ValidationError('capability_id is required');
    if (!request.ad_unit_id) throw new ValidationError('ad_unit_id is required');
    if (request.clearing_price_cents == null) throw new ValidationError('clearing_price_cents is required');

    return this.http.request<SessionInitiateResponse>(
      'POST',
      '/capability-session/initiate',
      { body: request },
    );
  }

  /**
   * Send a message within an active session.
   *
   * @example
   * ```typescript
   * const response = await client.sessions.sendMessage({
   *   session_id: 'sess_abc123',
   *   message: 'I need a quote for 3 bedrooms',
   * });
   * console.log(response.message);
   * ```
   */
  async sendMessage(request: SessionMessageRequest): Promise<SessionMessageResponse> {
    if (!request.session_id) throw new ValidationError('session_id is required');
    if (!request.message) throw new ValidationError('message is required');

    return this.http.request<SessionMessageResponse>(
      'POST',
      '/capability-session/message',
      { body: request },
    );
  }

  /**
   * End a capability session and get a summary.
   *
   * @example
   * ```typescript
   * const result = await client.sessions.end({ session_id: 'sess_abc123' });
   * console.log(result.summary);
   * ```
   */
  async end(request: SessionEndRequest): Promise<SessionEndResponse> {
    if (!request.session_id) throw new ValidationError('session_id is required');

    return this.http.request<SessionEndResponse>(
      'POST',
      '/capability-session/end',
      { body: request },
    );
  }

  /**
   * Connect a GitHub repository to the session for code context.
   *
   * @example
   * ```typescript
   * const result = await client.sessions.connectGitHub({
   *   session_id: 'sess_abc123',
   *   repo: 'owner/repo',
   * });
   * ```
   */
  async connectGitHub(request: SessionConnectGitHubRequest): Promise<SessionConnectGitHubResponse> {
    if (!request.session_id) throw new ValidationError('session_id is required');
    if (!request.repo) throw new ValidationError('repo is required');

    return this.http.request<SessionConnectGitHubResponse>(
      'POST',
      '/capability-session/connect-github',
      { body: request },
    );
  }
}
