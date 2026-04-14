import { APIRequestError, NetworkError, TimeoutError } from './errors.js';

export interface HTTPClientConfig {
  baseUrl: string;
  apiKey: string;
  supabaseAnonKey: string;
  timeoutMs: number;
  maxRetries: number;
  debug: boolean;
}

export interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  /** Skip default X-AM-API-Key + Authorization headers */
  skipDefaultAuth?: boolean;
  /** Query parameters */
  params?: Record<string, string>;
  /** Override retry behavior. Defaults to true for GET, false for POST/PUT/PATCH/DELETE. */
  retryable?: boolean;
}

/** Status codes safe to retry (only for idempotent requests) */
const RETRYABLE_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);

/** Methods that are inherently idempotent and safe to retry */
const IDEMPOTENT_METHODS = new Set(['GET', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']);

export class HTTPClient {
  private config: HTTPClientConfig;

  constructor(config: HTTPClientConfig) {
    this.config = config;
  }

  get apiKey(): string {
    return this.config.apiKey;
  }

  get supabaseAnonKey(): string {
    return this.config.supabaseAnonKey;
  }

  async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    options?: RequestOptions,
  ): Promise<T> {
    const url = this.buildUrl(path, options?.params);
    const canRetry = options?.retryable ?? IDEMPOTENT_METHODS.has(method);
    const maxAttempts = canRetry ? this.config.maxRetries : 0;
    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      if (attempt > 0) {
        const delay = Math.min(1000 * Math.pow(2, attempt - 1), 10000);
        const jitter = Math.random() * delay * 0.5;
        await new Promise((r) => setTimeout(r, delay + jitter));
      }

      try {
        const response = await this.executeRequest(method, url, options);

        if (response.ok) {
          const text = await response.text();
          if (!text) return undefined as T;
          try {
            return JSON.parse(text) as T;
          } catch {
            return text as T;
          }
        }

        const body = await response.text();
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          parsed = { error: body };
        }

        const errorObj = parsed as Record<string, unknown>;
        const code =
          typeof errorObj.error === 'object' && errorObj.error !== null
            ? (errorObj.error as Record<string, unknown>).code
            : undefined;

        const apiError = new APIRequestError(
          `HTTP ${response.status}: ${typeof code === 'string' ? code : body.slice(0, 200)}`,
          response.status,
          typeof code === 'string' ? code : undefined,
          parsed,
        );

        if (canRetry && RETRYABLE_STATUS_CODES.has(response.status) && attempt < maxAttempts) {
          lastError = apiError;
          if (this.config.debug) {
            console.warn(`[penguin-sdk] Retry ${attempt + 1}/${maxAttempts} for ${method} ${path}`);
          }
          continue;
        }

        throw apiError;
      } catch (err) {
        if (err instanceof APIRequestError) throw err;
        if (err instanceof TimeoutError) throw err;

        lastError = err instanceof Error ? err : new Error(String(err));

        if (canRetry && attempt < maxAttempts) {
          if (this.config.debug) {
            console.warn(`[penguin-sdk] Retry ${attempt + 1}/${maxAttempts} after network error`);
          }
          continue;
        }
      }
    }

    throw lastError instanceof Error
      ? new NetworkError(lastError.message, lastError)
      : new NetworkError('Request failed after retries');
  }

  buildUrl(path: string, params?: Record<string, string>): string {
    const base = this.config.baseUrl.replace(/\/$/, '');
    const fullPath = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${base}${fullPath}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        url.searchParams.set(key, value);
      }
    }
    return url.toString();
  }

  private async executeRequest(
    method: string,
    url: string,
    options?: RequestOptions,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.config.timeoutMs);

    const headers: Record<string, string> = {};

    // Only set Content-Type for requests with a body
    if (options?.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    if (!options?.skipDefaultAuth) {
      headers['Authorization'] = `Bearer ${this.config.supabaseAnonKey}`;
      headers['X-AM-API-Key'] = this.config.apiKey;
    }

    if (options?.headers) {
      Object.assign(headers, options.headers);
    }

    if (this.config.debug) {
      console.log(`[penguin-sdk] ${method} ${url}`);
    }

    try {
      return await fetch(url, {
        method,
        headers,
        body: options?.body ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new TimeoutError(this.config.timeoutMs);
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }
  }
}
