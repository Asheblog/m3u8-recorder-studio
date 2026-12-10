/**
 * `apiClient` — the single HTTP transport for the whole console.
 *
 * Design rules (all of them are load-bearing):
 *
 * 1. Native `fetch`, no axios. Nothing is monkey-patched and **no interceptor is
 *    ever registered**: a 401 is handled inline by the one call that saw it.
 * 2. The base URL is read from `runtimeConfig` on *every* request, so switching
 *    servers in the desktop shell needs no client re-instantiation.
 * 3. `Authorization: Bearer <token>` is injected for authenticated calls only.
 * 4. Refreshing is **single-flight**: N concurrent 401s share one refresh
 *    round-trip and then replay; the refresh call itself can never recurse.
 * 5. Failures surface as {@link ApiError} carrying the HTTP status, the machine
 *    readable `code`, and a human message extracted from the (tolerantly
 *    parsed) error envelope.
 */

import { apiUrl } from './runtimeConfig';
import { getAccessToken, getRefreshToken, setTokens, clearTokens } from './tokenStore';
import { endpoints } from './endpoints';

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export class ApiError extends Error {
  override readonly name = 'ApiError';

  constructor(
    message: string,
    readonly status: number,
    readonly code: string = 'unknown_error',
    readonly details?: unknown,
  ) {
    super(message);
  }

  /** Network failure / timeout — worth retrying, unlike a 4xx. */
  get isNetworkError(): boolean {
    return this.status === 0;
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }

  get isForbidden(): boolean {
    return this.status === 403;
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }
}

/* -------------------------------------------------------------------------- */
/* Request plumbing                                                           */
/* -------------------------------------------------------------------------- */

export type QueryValue = string | number | boolean | null | undefined;

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** JSON body; serialised with `JSON.stringify`. */
  body?: unknown;
  /** Query parameters; `null`/`undefined` entries are dropped. */
  query?: Record<string, QueryValue> | undefined;
  headers?: Record<string, string> | undefined;
  /** Attach the bearer token and participate in 401 refresh. Default `true`. */
  auth?: boolean;
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
}

/** Requests that must never trigger a refresh (they *are* the refresh path). */
const NO_REFRESH_PATHS = new Set<string>([endpoints.auth.refresh, endpoints.auth.login]);

function buildQuery(query: Record<string, QueryValue> | undefined): string {
  if (query === undefined) return '';
  const params = new URLSearchParams();
  for (const [key, raw] of Object.entries(query)) {
    if (raw === null || raw === undefined || raw === '') continue;
    params.append(key, String(raw));
  }
  const serialised = params.toString();
  return serialised === '' ? '' : `?${serialised}`;
}

/** Tolerant error-envelope extraction: `{error:{code,message}}` / `{code,message}` / `{message}`. */
function extractError(payload: unknown, status: number, fallback: string): ApiError {
  if (typeof payload === 'object' && payload !== null) {
    const record = payload as Record<string, unknown>;
    const nested =
      typeof record['error'] === 'object' && record['error'] !== null
        ? (record['error'] as Record<string, unknown>)
        : undefined;

    const message =
      pickString(nested?.['message']) ??
      pickString(record['message']) ??
      pickString(nested?.['detail']) ??
      pickString(record['detail']) ??
      fallback;

    const code =
      pickString(nested?.['code']) ?? pickString(record['code']) ?? defaultCodeFor(status);

    return new ApiError(message, status, code, payload);
  }
  return new ApiError(fallback, status, defaultCodeFor(status), payload);
}

function pickString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** Fallback codes when the server omitted `error.code` (matches the backend enum). */
function defaultCodeFor(status: number): string {
  switch (status) {
    case 0:
      return 'NETWORK_ERROR';
    case 400:
      return 'VALIDATION_FAILED';
    case 401:
      return 'UNAUTHENTICATED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 413:
      return 'QUOTA_EXCEEDED';
    case 415:
      return 'UNSUPPORTED_MEDIA_TYPE';
    case 429:
      return 'RATE_LIMITED';
    case 502:
      return 'UPSTREAM_ERROR';
    default:
      return status >= 500 ? 'INTERNAL_ERROR' : 'UNKNOWN_ERROR';
  }
}

async function readPayload(response: Response): Promise<unknown> {
  if (response.status === 204) return null;
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('json')) {
    // `text/plain` error pages, empty bodies, HTML from a proxy, ...
    const text = await response.text().catch(() => '');
    return text === '' ? null : { message: text.slice(0, 500) };
  }
  return response.json().catch(() => null);
}

/* -------------------------------------------------------------------------- */
/* Session events                                                             */
/* -------------------------------------------------------------------------- */

export type SessionEvent =
  | { type: 'refreshed' }
  | { type: 'refresh_failed' }
  | { type: 'unauthorized' };

const sessionListeners = new Set<(event: SessionEvent) => void>();

/** Observe refresh/expiry transitions (used by `authStore` to force a logout). */
export function onSessionEvent(listener: (event: SessionEvent) => void): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

function emitSession(event: SessionEvent): void {
  for (const listener of Array.from(sessionListeners)) {
    try {
      listener(event);
    } catch {
      /* never let a listener break the transport */
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Single-flight refresh lock                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Exactly one refresh round-trip is allowed in flight. Every concurrent 401
 * awaits the same promise, so a burst of six parallel list requests produces
 * one `/api/auth/refresh` call instead of six (which would rotate the refresh
 * token six times and invalidate five of them).
 */
let refreshInFlight: Promise<boolean> | null = null;

async function performRefresh(): Promise<boolean> {
  const refreshToken = getRefreshToken();
  // An empty string is as useless as a missing token: never spend a round-trip
  // on a refresh the server is guaranteed to reject.
  if (refreshToken === null || refreshToken === '') {
    clearTokens();
    emitSession({ type: 'unauthorized' });
    return false;
  }

  let response: Response;
  try {
    response = await fetch(apiUrl(endpoints.auth.refresh), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
  } catch {
    // Transient network failure: keep the old tokens, the caller will retry
    // on the next user action instead of logging the user out.
    emitSession({ type: 'refresh_failed' });
    return false;
  }

  if (!response.ok) {
    clearTokens();
    emitSession({ type: 'refresh_failed' });
    emitSession({ type: 'unauthorized' });
    return false;
  }

  const payload = (await readPayload(response)) as Record<string, unknown> | null;
  const accessToken = pickString(payload?.['accessToken']);
  const nextRefresh = pickString(payload?.['refreshToken']);

  if (accessToken === null || nextRefresh === null) {
    clearTokens();
    emitSession({ type: 'refresh_failed' });
    emitSession({ type: 'unauthorized' });
    return false;
  }

  setTokens({ accessToken, refreshToken: nextRefresh });
  emitSession({ type: 'refreshed' });
  return true;
}

/**
 * Resolve once a refresh has been attempted, reusing the in-flight attempt.
 * Exported for the WebSocket client, which needs to reconnect with a fresh
 * token when the handshake is rejected with 401.
 */
export function refreshAccessToken(): Promise<boolean> {
  if (refreshInFlight === null) {
    refreshInFlight = performRefresh().finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

/** `true` while a refresh round-trip is in flight (used by the UI spinner). */
export function isRefreshing(): boolean {
  return refreshInFlight !== null;
}

/* -------------------------------------------------------------------------- */
/* Core request                                                               */
/* -------------------------------------------------------------------------- */

async function execute(path: string, options: RequestOptions, isRetry: boolean): Promise<unknown> {
  const {
    method = 'GET',
    body,
    query,
    headers,
    auth = true,
    signal,
    timeoutMs = 30_000,
  } = options;

  const url = `${apiUrl(path)}${buildQuery(query)}`;

  const requestHeaders: Record<string, string> = {
    accept: 'application/json',
    ...headers,
  };
  if (body !== undefined) requestHeaders['content-type'] = 'application/json';

  if (auth) {
    const token = getAccessToken();
    if (token !== null) requestHeaders['authorization'] = `Bearer ${token}`;
  }

  // Compose the caller's abort signal with our own timeout signal.
  const controller = new AbortController();
  const timer =
    timeoutMs > 0 ? setTimeout(() => controller.abort(new Error('timeout')), timeoutMs) : null;
  const onExternalAbort = (): void => controller.abort(signal?.reason);
  if (signal !== undefined) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      credentials: 'same-origin',
    });
  } catch (error) {
    if (signal?.aborted === true) {
      throw new ApiError('请求已取消', 0, 'ABORTED', error);
    }
    if (error instanceof Error && error.name === 'AbortError') {
      throw new ApiError('请求超时，请检查网络或服务器状态', 0, 'TIMEOUT', error);
    }
    throw new ApiError('无法连接到服务器，请确认服务已启动', 0, 'NETWORK_ERROR', error);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (signal !== undefined) signal.removeEventListener('abort', onExternalAbort);
  }

  if (response.status === 401 && auth && !isRetry && !NO_REFRESH_PATHS.has(path)) {
    const refreshed = await refreshAccessToken();
    if (refreshed) {
      return execute(path, options, true);
    }
    const payload = await readPayload(response);
    throw extractError(payload, 401, '登录状态已失效，请重新登录');
  }

  if (!response.ok) {
    const payload = await readPayload(response);
    throw extractError(payload, response.status, `请求失败（HTTP ${response.status}）`);
  }

  return readPayload(response);
}

/* -------------------------------------------------------------------------- */
/* Public surface                                                             */
/* -------------------------------------------------------------------------- */

export const apiClient = {
  get<T>(path: string, options?: Omit<RequestOptions, 'method' | 'body'>): Promise<T> {
    return execute(path, { ...options, method: 'GET' }, false) as Promise<T>;
  },

  post<T>(path: string, body?: unknown, options?: Omit<RequestOptions, 'method' | 'body'>): Promise<T> {
    return execute(path, { ...options, method: 'POST', body }, false) as Promise<T>;
  },

  put<T>(path: string, body?: unknown, options?: Omit<RequestOptions, 'method' | 'body'>): Promise<T> {
    return execute(path, { ...options, method: 'PUT', body }, false) as Promise<T>;
  },

  patch<T>(
    path: string,
    body?: unknown,
    options?: Omit<RequestOptions, 'method' | 'body'>,
  ): Promise<T> {
    return execute(path, { ...options, method: 'PATCH', body }, false) as Promise<T>;
  },

  delete<T>(path: string, options?: Omit<RequestOptions, 'method' | 'body'>): Promise<T> {
    return execute(path, { ...options, method: 'DELETE' }, false) as Promise<T>;
  },
};
