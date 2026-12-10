/**
 * `wsClient` — the single WebSocket connection for the console.
 *
 * One socket per document, shared by every page and every terminal tab. Callers
 * never touch `WebSocket` directly; they register handlers and (optionally) ask
 * for task log subscriptions.
 *
 * Contract (see `@m3u8-studio/shared` → `WsServerMessageSchema`):
 *   → `{ type: 'ping', timestamp }`      ← `{ type: 'pong', timestamp }`
 *   → `{ type: 'subscribe', taskId }`    ← `{ type: 'subscribed', taskId }`
 *                                        ← `{ type: 'log_snapshot', taskId, lines }`
 *                                        ← `{ type: 'log_chunk', taskId, lines }`
 *                                        ← `{ type: 'task_update', task }`
 *                                        ← `{ type: 'file_size_update', … }`
 *                                        ← `{ type: 'error', code, message }`
 *
 * Hard guarantees:
 *   - every frame is validated with `WsServerMessageSchema` before dispatch, so
 *     a malformed/hostile frame is dropped instead of reaching React state;
 *   - one heartbeat timer and one reconnect timer at most, both cleared on
 *     `stop()` — no closure retains a socket or a timer after teardown;
 *   - exponential backoff with full jitter, capped, reset on a successful open;
 *   - a rejected handshake (401) triggers the *single-flight* token refresh from
 *     `apiClient` and one immediate retry with the new token.
 */

import { WsServerMessageSchema, type WsClientMessage, type WsServerMessage } from '@m3u8-studio/shared';

import { refreshAccessToken } from './apiClient';
import { wsUrl } from './runtimeConfig';
import { getAccessToken } from './tokenStore';
import { WS_PATH } from './endpoints';

export type WsConnectionState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface WsEventHandlers {
  /** Any validated server frame. */
  onMessage?: (message: WsServerMessage) => void;
  /** Raw log lines for a subscribed task (`log_snapshot` replaces, `log_chunk` appends). */
  onLogSnapshot?: (taskId: string, lines: string[]) => void;
  onLogChunk?: (taskId: string, lines: string[]) => void;
  onTaskUpdate?: (task: Extract<WsServerMessage, { type: 'task_update' }>['task']) => void;
  onFileSizeUpdate?: (update: Extract<WsServerMessage, { type: 'file_size_update' }>) => void;
  onStateChange?: (state: WsConnectionState) => void;
  /** Server-sent protocol error (`unauthorized`, `rate_limited`, …). */
  onError?: (code: string, message: string) => void;
}

const HEARTBEAT_INTERVAL_MS = 25_000;
/** If no pong (or any frame) arrives within this window the socket is stale. */
const HEARTBEAT_TIMEOUT_MS = 70_000;
const BACKOFF_BASE_MS = 800;
const BACKOFF_MAX_MS = 20_000;

/** Close codes that mean "your credentials are bad", not "the network blipped". */
const AUTH_CLOSE_CODES = new Set([4001, 4003, 4401, 4403]);

class WsClient {
  private socket: WebSocket | null = null;
  private state: WsConnectionState = 'idle';
  private handlers = new Set<WsEventHandlers>();

  /** Ref-counted task subscriptions so two terminal tabs agree on one sub. */
  private taskRefs = new Map<string, number>();
  /** Tasks we still want subscribed after a reconnect. */
  private desiredSubscriptions = new Set<string>();

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFrameAt = 0;
  private attempt = 0;
  private started = false;
  private refreshTriedForAttempt = false;
  private pingSentAt = 0;
  private latencyMs: number | null = null;

  /* ------------------------------------------------------------------ */
  /* Public API                                                         */
  /* ------------------------------------------------------------------ */

  getState(): WsConnectionState {
    return this.state;
  }

  /** Round-trip time of the last ping/pong pair, ms. */
  getLatencyMs(): number | null {
    return this.latencyMs;
  }

  /** Register handlers. Returns an unsubscribe function (never leaks the set). */
  addHandlers(handlers: WsEventHandlers): () => void {
    this.handlers.add(handlers);
    return () => {
      this.handlers.delete(handlers);
    };
  }

  /** Idempotent: connects on first call, reconnects if the socket has died. */
  start(): void {
    if (this.started && (this.socket !== null || this.state === 'connecting')) return;
    this.started = true;
    this.connect();
  }

  /** Tears everything down: socket, timers, subscriptions, backoff. */
  stop(): void {
    this.started = false;
    this.clearReconnect();
    this.clearHeartbeat();
    this.desiredSubscriptions.clear();
    this.taskRefs.clear();
    this.attempt = 0;

    const socket = this.socket;
    this.socket = null;
    if (socket !== null) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close(1000, 'client stop');
      } catch {
        /* already closed */
      }
    }
    this.setState('closed');
  }

  /**
   * Ask for a task's log stream. Ref-counted: the matching
   * {@link unsubscribeTask} must be called from the same component's cleanup.
   */
  subscribeTask(taskId: string): () => void {
    const current = this.taskRefs.get(taskId) ?? 0;
    this.taskRefs.set(taskId, current + 1);
    if (current === 0) {
      this.desiredSubscriptions.add(taskId);
      this.send({ type: 'subscribe', taskId });
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const refs = this.taskRefs.get(taskId) ?? 0;
      if (refs <= 1) {
        this.taskRefs.delete(taskId);
        this.desiredSubscriptions.delete(taskId);
        this.send({ type: 'unsubscribe', taskId });
      } else {
        this.taskRefs.set(taskId, refs - 1);
      }
    };
  }

  /* ------------------------------------------------------------------ */
  /* Connection lifecycle                                               */
  /* ------------------------------------------------------------------ */

  private connect(): void {
    if (this.socket !== null) return;

    const token = getAccessToken();
    this.setState(this.attempt === 0 ? 'connecting' : 'reconnecting');

    // Browsers cannot attach headers to a WebSocket handshake, so the access
    // token travels in the query string. The server treats it as short-lived
    // and never logs it (`maskUrl` covers the same keys).
    const url = token === null ? wsUrl(WS_PATH) : `${wsUrl(WS_PATH)}?token=${encodeURIComponent(token)}`;

    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      this.scheduleReconnect(false);
      return;
    }
    this.socket = socket;
    this.lastFrameAt = Date.now();

    socket.onopen = (): void => {
      if (this.socket !== socket) return;
      this.attempt = 0;
      this.refreshTriedForAttempt = false;
      this.lastFrameAt = Date.now();
      this.setState('open');
      this.startHeartbeat();
      // Re-establish every subscription the UI still wants (a page reload or a
      // network blip must not silently kill the live terminals).
      for (const taskId of Array.from(this.desiredSubscriptions)) {
        this.send({ type: 'subscribe', taskId });
      }
    };

    socket.onmessage = (event: MessageEvent<unknown>): void => {
      if (this.socket !== socket) return;
      this.lastFrameAt = Date.now();
      this.handleFrame(event.data);
    };

    socket.onerror = (): void => {
      // `onclose` always follows; nothing to do but let it drive the retry.
    };

    socket.onclose = (event: CloseEvent): void => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearHeartbeat();
      const authFailure = AUTH_CLOSE_CODES.has(event.code);
      this.scheduleReconnect(authFailure);
    };
  }

  private handleFrame(raw: unknown): void {
    if (typeof raw !== 'string') return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return; // not JSON — ignore rather than crash the socket handler
    }

    const result = WsServerMessageSchema.safeParse(parsed);
    if (!result.success) return;
    const message = result.data;

    switch (message.type) {
      case 'pong': {
        if (this.pingSentAt > 0) {
          this.latencyMs = Math.max(0, Date.now() - this.pingSentAt);
          this.pingSentAt = 0;
        }
        break;
      }
      case 'subscribed':
        break;
      case 'log_snapshot': {
        for (const handlers of Array.from(this.handlers)) {
          handlers.onLogSnapshot?.(message.taskId, message.lines);
        }
        break;
      }
      case 'log_chunk': {
        for (const handlers of Array.from(this.handlers)) {
          handlers.onLogChunk?.(message.taskId, message.lines);
        }
        break;
      }
      case 'task_update': {
        for (const handlers of Array.from(this.handlers)) {
          handlers.onTaskUpdate?.(message.task);
        }
        break;
      }
      case 'file_size_update': {
        for (const handlers of Array.from(this.handlers)) {
          handlers.onFileSizeUpdate?.(message);
        }
        break;
      }
      case 'error': {
        for (const handlers of Array.from(this.handlers)) {
          handlers.onError?.(message.code, message.message);
        }
        break;
      }
    }

    for (const handlers of Array.from(this.handlers)) {
      handlers.onMessage?.(message);
    }
  }

  private scheduleReconnect(authFailure: boolean): void {
    if (!this.started || this.reconnectTimer !== null) return;
    this.setState('reconnecting');
    this.attempt += 1;

    // On an auth rejection, try the single-flight refresh *once* per attempt
    // before backing off — this is what keeps the UI alive across a token
    // rotation without a full page reload.
    if (authFailure && !this.refreshTriedForAttempt) {
      this.refreshTriedForAttempt = true;
      void refreshAccessToken().then((ok) => {
        if (!this.started) return;
        this.clearReconnect();
        if (ok) {
          this.attempt = Math.max(0, this.attempt - 1);
          this.connect();
        } else {
          this.scheduleReconnect(false);
        }
      });
      return;
    }

    const exponential = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (this.attempt - 1));
    // Full jitter keeps a fleet of tabs from reconnecting in lockstep.
    const delay = Math.round(exponential / 2 + Math.random() * (exponential / 2));

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.started) this.connect();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      const silentFor = Date.now() - this.lastFrameAt;
      if (silentFor > HEARTBEAT_TIMEOUT_MS) {
        // Stale socket: half-open connections never fire `onclose`, so we must
        // kill it ourselves to unblock the reconnect path.
        const socket = this.socket;
        this.socket = null;
        this.clearHeartbeat();
        if (socket !== null) {
          try {
            socket.close(4000, 'heartbeat timeout');
          } catch {
            /* ignore */
          }
        }
        this.scheduleReconnect(false);
        return;
      }
      this.pingSentAt = Date.now();
      this.send({ type: 'ping', timestamp: this.pingSentAt });
    }, HEARTBEAT_INTERVAL_MS);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private send(message: WsClientMessage): void {
    const socket = this.socket;
    if (socket === null || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(message));
    } catch {
      /* the close handler will pick it up */
    }
  }

  private setState(next: WsConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const handlers of Array.from(this.handlers)) {
      handlers.onStateChange?.(next);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Singleton                                                                  */
/* -------------------------------------------------------------------------- */

let instance: WsClient | null = null;

/** The one and only WebSocket client. */
export function getWsClient(): WsClient {
  instance ??= new WsClient();
  return instance;
}

export const wsClient = getWsClient();

/** Test helper: tear the singleton down between tests. */
export function __resetWsClientForTests(): void {
  instance?.stop();
  instance = null;
}

export type { WsClient };
