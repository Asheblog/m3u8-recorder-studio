/**
 * Runtime configuration shared by every transport (HTTP + WebSocket).
 *
 * Web deployment: everything is same-origin, so the base URL is `''` and
 * `/api/...` resolves against `window.location`.
 * Desktop deployment: the Electron main process owns a multi-server vault; the
 * renderer bootstraps {@link runtimeConfig} once with the active profile's
 * base URL and then keeps it in sync when the user switches servers.
 *
 * The module is intentionally free of React/store imports so that `apiClient`,
 * `wsClient` and `desktopBridge` can depend on it without cycles.
 */

export interface RuntimeServer {
  /** Stable id from the desktop vault; `null` in pure web mode. */
  readonly id: string | null;
  /** Human readable server label, shown in the desktop titlebar capsule. */
  readonly name: string;
  /** `''` = same-origin, otherwise `https://host:port` without a trailing slash. */
  readonly baseUrl: string;
}

const SAME_ORIGIN: RuntimeServer = { id: null, name: '本机服务器', baseUrl: '' };

let currentServer: RuntimeServer = SAME_ORIGIN;
let bootstrapPromise: Promise<RuntimeServer> | null = null;
const listeners = new Set<(server: RuntimeServer) => void>();

/** Normalise a user-typed server URL: trim, drop trailing slashes, validate. */
export function normalizeBaseUrl(input: string | null | undefined): string {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (trimmed === '') return '';
  // Same-origin shorthand.
  if (trimmed === '/' || trimmed === '.') return '';
  let value = trimmed;
  if (!/^https?:\/\//i.test(value)) {
    // Default to http for bare `host:port` input — desktop LAN servers are
    // plain HTTP far more often than not.
    value = `http://${value}`;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    // Keep any path prefix (reverse proxies), strip the trailing slash.
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/** Join a base URL and an API path without doubling or dropping a slash. */
export function joinUrl(baseUrl: string, path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  if (baseUrl === '') return normalizedPath;
  return `${baseUrl.replace(/\/+$/, '')}${normalizedPath}`;
}

export function getRuntimeServer(): RuntimeServer {
  return currentServer;
}

/** Absolute-or-relative URL for an `/api/...` path on the active server. */
export function apiUrl(path: string): string {
  return joinUrl(currentServer.baseUrl, path);
}

/**
 * WebSocket URL for the active server.
 *
 * Mirrors the base URL scheme (`http:` → `ws:`, `https:` → `wss:`) and keeps any
 * reverse-proxy path prefix, so `https://example.com/studio` yields
 * `wss://example.com/studio/ws`.
 */
export function wsUrl(path = '/ws'): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  if (currentServer.baseUrl === '') {
    const { protocol, host } = window.location;
    const scheme = protocol === 'https:' ? 'wss:' : 'ws:';
    return `${scheme}//${host}${normalized}`;
  }
  try {
    const parsed = new URL(currentServer.baseUrl);
    const scheme = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    const prefix = parsed.pathname.replace(/\/+$/, '');
    return `${scheme}//${parsed.host}${prefix}${normalized}`;
  } catch {
    return `${normalized}`;
  }
}

export function setRuntimeServer(server: RuntimeServer): void {
  const next: RuntimeServer = {
    id: server.id ?? null,
    name: server.name.trim() === '' ? '未命名服务器' : server.name,
    baseUrl: normalizeBaseUrl(server.baseUrl),
  };
  if (
    next.id === currentServer.id &&
    next.name === currentServer.name &&
    next.baseUrl === currentServer.baseUrl
  ) {
    return;
  }
  currentServer = next;
  for (const listener of Array.from(listeners)) {
    try {
      listener(next);
    } catch {
      /* a broken listener must never break the others */
    }
  }
}

/** Subscribe to server switches; returns an unsubscribe function. */
export function onRuntimeServerChange(listener: (server: RuntimeServer) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Resolve the active server exactly once.
 *
 * In the browser this is a no-op that resolves to the same-origin profile. In
 * the desktop shell `bootstrap` is injected by `desktopBridge` (which owns the
 * `window.streamForgeDesktop` dependency) so this module stays Electron-free
 * and unit-testable.
 */
export function bootstrapRuntimeServer(
  bootstrap?: () => Promise<RuntimeServer | null>,
): Promise<RuntimeServer> {
  if (bootstrap === undefined) return Promise.resolve(currentServer);
  if (bootstrapPromise === null) {
    bootstrapPromise = bootstrap()
      .then((server) => {
        if (server !== null) setRuntimeServer(server);
        return currentServer;
      })
      .catch(() => currentServer);
  }
  return bootstrapPromise;
}

/** Test helper: forget the memoised bootstrap + reset to same-origin. */
export function __resetRuntimeForTests(): void {
  currentServer = SAME_ORIGIN;
  bootstrapPromise = null;
  listeners.clear();
}
