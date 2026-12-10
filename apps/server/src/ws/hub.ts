import type { IncomingMessage } from 'node:http';
import type { WebSocket } from 'ws';
import { and, eq } from 'drizzle-orm';
import {
  WsClientMessageSchema,
  formatBytes,
  type TaskRecord,
  type WsErrorMessage,
  type WsServerMessage,
} from '@m3u8-studio/shared';

import type { DbHandle } from '../db/client.js';
import { tasks } from '../db/schema.js';
import type { TokenService } from '../security/jwt.js';
import { toTaskRecord } from '../services/mappers.js';

/**
 * WebSocket hub.
 *
 * Sockets are authenticated **during the handshake**, before the connection is
 * accepted: a JWT is read from `Sec-WebSocket-Protocol` (`bearer,<token>`) or from
 * the `?token=` query parameter (browsers cannot set custom headers, so the query
 * form is the practical one). There is no anonymous mode — an unauthenticated
 * upgrade is closed with 1008 immediately.
 *
 * Routing model:
 * - `task_update` is pushed to every socket of the owning user (so a task list can
 *   refresh without subscribing);
 * - `log_chunk` / `file_size_update` only go to sockets that subscribed to that
 *   task id, after a membership check that the task belongs to the socket's user;
 * - all payloads are built to satisfy `WsServerMessageSchema`.
 */

const HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_SUBSCRIPTIONS_PER_SOCKET = 32;
const MAX_MESSAGE_BYTES = 8 * 1024;

interface SocketState {
  readonly socket: WebSocket;
  readonly userId: string;
  readonly username: string;
  readonly role: 'admin' | 'user';
  readonly subscriptions: Set<string>;
  alive: boolean;
  messageWindowStart: number;
  messageCount: number;
}

export interface WsHubDeps {
  readonly dbh: DbHandle;
  readonly tokens: TokenService;
  /** Snapshot provider for a task's log tail (<= 1000 lines). */
  readonly getLogSnapshot: (taskId: string) => string[];
  readonly log?: (message: string) => void;
}

export interface AuthenticatedSocketInfo {
  readonly userId: string;
  readonly username: string;
  readonly role: 'admin' | 'user';
}

export class WsHub {
  private readonly socketsByUser = new Map<string, Set<SocketState>>();
  private readonly socketsByTask = new Map<string, Set<SocketState>>();
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(private readonly deps: WsHubDeps) {}

  /* ---------------------------------------------------------------------- */
  /* Handshake authentication                                               */
  /* ---------------------------------------------------------------------- */

  /**
   * Extract and verify the JWT from the upgrade request.
   *
   * @returns The authenticated identity, or `null` when the connection must be
   *          refused.
   */
  authenticate(request: IncomingMessage): AuthenticatedSocketInfo | null {
    const token = this.extractToken(request);
    if (!token) return null;

    try {
      const payload = this.deps.tokens.verifyAccessToken(token);
      // Re-read the account so a disabled user cannot use an old socket token.
      const row = this.deps.dbh.sqlite
        .prepare(
          `SELECT id, username, role, status, is_active AS isActive FROM users WHERE id = ?`,
        )
        .get(payload.sub) as
        | { id: string; username: string; role: 'admin' | 'user'; status: string; isActive: number }
        | undefined;

      if (!row) return null;
      if (Number(row.isActive) !== 1) return null;
      if (row.status !== 'approved') return null;

      return { userId: row.id, username: row.username, role: row.role };
    } catch {
      return null;
    }
  }

  private extractToken(request: IncomingMessage): string | null {
    // 1. `Sec-WebSocket-Protocol: bearer,<token>` (or a bare token).
    const protocolHeader = request.headers['sec-websocket-protocol'];
    if (typeof protocolHeader === 'string' && protocolHeader.length > 0) {
      const parts = protocolHeader.split(',').map((part) => part.trim());
      const bearerIndex = parts.findIndex((part) => part.toLowerCase() === 'bearer');
      if (bearerIndex >= 0 && parts[bearerIndex + 1]) {
        return parts[bearerIndex + 1] ?? null;
      }
      // `token,<jwt>` / `access_token,<jwt>` forms.
      const prefixIndex = parts.findIndex((part) =>
        ['token', 'access_token', 'accesstoken'].includes(part.toLowerCase()),
      );
      if (prefixIndex >= 0 && parts[prefixIndex + 1]) {
        return parts[prefixIndex + 1] ?? null;
      }
      // A single protocol entry that itself looks like a JWT.
      const jwtLike = parts.find((part) => /^ey[A-Za-z0-9_-]+\./.test(part));
      if (jwtLike) return jwtLike;
    }

    // 2. `?token=<jwt>` query parameter (the browser-friendly path).
    const rawUrl = request.url ?? '';
    const queryIndex = rawUrl.indexOf('?');
    if (queryIndex === -1) return null;
    const params = new URLSearchParams(rawUrl.slice(queryIndex + 1));
    const token = params.get('token') ?? params.get('access_token');
    return token !== null && token.length > 0 ? token : null;
  }

  /* ---------------------------------------------------------------------- */
  /* Connection lifecycle                                                   */
  /* ---------------------------------------------------------------------- */

  /** Register an already-authenticated socket. */
  attach(socket: WebSocket, identity: AuthenticatedSocketInfo): SocketState {
    const state: SocketState = {
      socket,
      userId: identity.userId,
      username: identity.username,
      role: identity.role,
      subscriptions: new Set<string>(),
      alive: true,
      messageWindowStart: Date.now(),
      messageCount: 0,
    };

    let userSockets = this.socketsByUser.get(identity.userId);
    if (!userSockets) {
      userSockets = new Set<SocketState>();
      this.socketsByUser.set(identity.userId, userSockets);
    }
    userSockets.add(state);

    // A `Sec-WebSocket-Protocol` request requires exactly one echoed protocol in
    // the response, otherwise compliant browsers abort the connection. Echo the
    // first offered entry; the token itself is only accepted as a subprotocol
    // value, never echoed, when it is the negotiated one.
    const protocolHeader = this.detectEchoProtocol(socket);

    socket.on('message', (raw: unknown) => {
      void this.handleMessage(state, raw);
    });
    socket.on('close', () => this.detach(state));
    socket.on('error', () => this.detach(state));
    socket.on('pong', () => {
      state.alive = true;
    });

    this.ensureHeartbeat();
    this.deps.log?.(`[ws] user ${identity.username} connected (${protocolHeader ?? 'no subprotocol'})`);
    return state;
  }

  private detectEchoProtocol(socket: WebSocket): string | null {
    const protocol = (socket as unknown as { protocol?: string }).protocol;
    return typeof protocol === 'string' && protocol.length > 0 ? protocol : null;
  }

  private detach(state: SocketState): void {
    const userSockets = this.socketsByUser.get(state.userId);
    if (userSockets) {
      userSockets.delete(state);
      if (userSockets.size === 0) this.socketsByUser.delete(state.userId);
    }
    for (const taskId of state.subscriptions) {
      const subscribers = this.socketsByTask.get(taskId);
      if (!subscribers) continue;
      subscribers.delete(state);
      if (subscribers.size === 0) this.socketsByTask.delete(taskId);
    }
    state.subscriptions.clear();
  }

  private ensureHeartbeat(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      for (const userSockets of this.socketsByUser.values()) {
        for (const state of userSockets) {
          if (!state.alive) {
            // Missed the previous ping: terminate instead of leaking the socket.
            try {
              state.socket.terminate();
            } catch {
              /* ignore */
            }
            this.detach(state);
            continue;
          }
          state.alive = false;
          try {
            state.socket.ping();
          } catch {
            /* ignore */
          }
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeat.unref?.();
  }

  /* ---------------------------------------------------------------------- */
  /* Inbound messages                                                       */
  /* ---------------------------------------------------------------------- */

  private async handleMessage(state: SocketState, raw: unknown): Promise<void> {
    // Cheap flood guard: 120 messages per 10s window per socket.
    const now = Date.now();
    if (now - state.messageWindowStart > 10_000) {
      state.messageWindowStart = now;
      state.messageCount = 0;
    }
    state.messageCount += 1;
    if (state.messageCount > 120) {
      this.send(state, {
        type: 'error',
        code: 'rate_limited',
        message: 'Too many WebSocket messages',
      } satisfies WsErrorMessage);
      return;
    }

    const text = this.normalisePayload(raw);
    if (text === null) {
      this.send(state, {
        type: 'error',
        code: 'bad_message',
        message: 'Only text WebSocket frames are supported',
      } satisfies WsErrorMessage);
      return;
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_MESSAGE_BYTES) {
      this.send(state, {
        type: 'error',
        code: 'bad_message',
        message: 'Message is too large',
      } satisfies WsErrorMessage);
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      this.send(state, {
        type: 'error',
        code: 'bad_message',
        message: 'Message must be valid JSON',
      } satisfies WsErrorMessage);
      return;
    }

    const parsed = WsClientMessageSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.send(state, {
        type: 'error',
        code: 'bad_message',
        message: `Unsupported message: ${
          parsed.error.issues[0]?.message ?? 'unknown shape'
        }`,
      } satisfies WsErrorMessage);
      return;
    }

    const message = parsed.data;
    switch (message.type) {
      case 'ping': {
        this.send(state, { type: 'pong', timestamp: message.timestamp });
        return;
      }
      case 'subscribe': {
        if (state.subscriptions.size >= MAX_SUBSCRIPTIONS_PER_SOCKET) {
          this.send(state, {
            type: 'error',
            code: 'rate_limited',
            message: `At most ${MAX_SUBSCRIPTIONS_PER_SOCKET} task subscriptions are allowed`,
          } satisfies WsErrorMessage);
          return;
        }
        const task = this.findOwnedTask(state, message.taskId);
        if (!task) {
          this.send(state, {
            type: 'error',
            code: 'forbidden',
            message: 'Task not found or not owned by this account',
          } satisfies WsErrorMessage);
          return;
        }

        state.subscriptions.add(message.taskId);
        let subscribers = this.socketsByTask.get(message.taskId);
        if (!subscribers) {
          subscribers = new Set<SocketState>();
          this.socketsByTask.set(message.taskId, subscribers);
        }
        subscribers.add(state);

        this.send(state, { type: 'subscribed', taskId: message.taskId });
        const lines = this.deps.getLogSnapshot(message.taskId);
        this.send(state, { type: 'log_snapshot', taskId: message.taskId, lines });
        // Prime the client with the authoritative state too.
        this.send(state, { type: 'task_update', task: toTaskRecord(task) });
        return;
      }
      case 'unsubscribe': {
        state.subscriptions.delete(message.taskId);
        const subscribers = this.socketsByTask.get(message.taskId);
        if (subscribers) {
          subscribers.delete(state);
          if (subscribers.size === 0) this.socketsByTask.delete(message.taskId);
        }
        return;
      }
      default: {
        // Exhaustiveness: `WsClientMessageSchema` is a closed union.
        this.send(state, {
          type: 'error',
          code: 'bad_message',
          message: 'Unsupported message type',
        } satisfies WsErrorMessage);
      }
    }
  }

  private normalisePayload(raw: unknown): string | null {
    if (typeof raw === 'string') return raw;
    if (Buffer.isBuffer(raw)) return raw.toString('utf8');
    if (Array.isArray(raw) && raw.every((part) => Buffer.isBuffer(part))) {
      return Buffer.concat(raw as Buffer[]).toString('utf8');
    }
    if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
    return null;
  }

  private findOwnedTask(state: SocketState, taskId: string) {
    const row = this.deps.dbh.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) return null;
    if (row.userId === state.userId) return row;
    if (state.role === 'admin') return row;
    return null;
  }

  /* ---------------------------------------------------------------------- */
  /* Outbound fan-out                                                       */
  /* ---------------------------------------------------------------------- */

  private send(state: SocketState, message: WsServerMessage): void {
    try {
      if (state.socket.readyState !== 1) return;
      state.socket.send(JSON.stringify(message));
    } catch {
      /* a dead socket is detached by its close handler */
    }
  }

  /** Broadcast an authoritative task state to every socket of the owner. */
  broadcastTaskUpdate(userId: string, task: TaskRecord): void {
    const userSockets = this.socketsByUser.get(userId);
    if (!userSockets) return;
    const payload = JSON.stringify({ type: 'task_update', task } satisfies WsServerMessage);
    for (const state of userSockets) {
      try {
        if (state.socket.readyState === 1) state.socket.send(payload);
      } catch {
        /* ignore */
      }
    }
  }

  /** Broadcast a per-task frame to subscribers only. */
  broadcastToTaskSubscribers(
    taskId: string,
    message: { type: 'log_chunk'; taskId: string; lines: string[] } | {
      type: 'file_size_update';
      taskId: string;
      fileSizeBytes: number;
      formattedSize: string;
    },
  ): void {
    const subscribers = this.socketsByTask.get(taskId);
    if (!subscribers || subscribers.size === 0) return;
    const payload = JSON.stringify(message);
    for (const state of subscribers) {
      try {
        if (state.socket.readyState === 1) state.socket.send(payload);
      } catch {
        /* ignore */
      }
    }
  }

  /** Convenience helper used by the file upload/download paths. */
  broadcastFileSize(userId: string, taskId: string, sizeBytes: number): void {
    this.broadcastToTaskSubscribers(taskId, {
      type: 'file_size_update',
      taskId,
      fileSizeBytes: sizeBytes,
      formattedSize: formatBytes(sizeBytes),
    });
    void userId;
  }

  /** Live socket count (health/debug output). */
  connectionCount(): number {
    let total = 0;
    for (const sockets of this.socketsByUser.values()) total += sockets.size;
    return total;
  }

  /** Push a one-off task update for a task id (owner lookup included). */
  pushTaskUpdateById(taskId: string): void {
    const row = this.deps.dbh.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) return;
    this.broadcastTaskUpdate(row.userId, toTaskRecord(row));
  }

  /** Drop every subscription to a task (task deleted). */
  dropTaskSubscriptions(taskId: string): void {
    const subscribers = this.socketsByTask.get(taskId);
    if (!subscribers) return;
    for (const state of subscribers) state.subscriptions.delete(taskId);
    this.socketsByTask.delete(taskId);
  }

  /** Send an error frame to a single socket and close it (used on handshake denial). */
  static rejectAndClose(socket: WebSocket, message: string, code: WsErrorMessage['code'] = 'unauthorized'): void {
    try {
      socket.send(JSON.stringify({ type: 'error', code, message } satisfies WsErrorMessage));
    } catch {
      /* ignore */
    }
    try {
      socket.close(1008, message.slice(0, 120));
    } catch {
      try {
        socket.terminate();
      } catch {
        /* ignore */
      }
    }
  }

  /** Stop the heartbeat (test/app teardown). */
  closeAll(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
    for (const sockets of this.socketsByUser.values()) {
      for (const state of sockets) {
        try {
          state.socket.close(1001, 'Server shutting down');
        } catch {
          /* ignore */
        }
      }
    }
    this.socketsByUser.clear();
    this.socketsByTask.clear();
  }
}

/** Helper: `tasks` query used by the hub (kept here to avoid an import cycle). */
export function ownedTaskCondition(userId: string, taskId: string) {
  return and(eq(tasks.id, taskId), eq(tasks.userId, userId));
}
