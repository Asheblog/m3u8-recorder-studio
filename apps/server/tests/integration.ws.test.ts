import type { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';

import { createHarness, login, auth, createUserAndLogin, waitFor } from './helpers/harness.js';
import { WsServerMessageSchema, WsClientMessageSchema } from '@m3u8-studio/shared';

/**
 * WebSocket contract coverage.
 *
 * The hub authenticates during the upgrade, scopes subscriptions to the owner, and
 * emits only payloads that validate against `WsServerMessageSchema` — the same
 * schema the web client uses, so these assertions double as a contract test.
 */

interface SocketHarness {
  readonly socket: WebSocket;
  readonly messages: unknown[];
  waitForType<T extends string>(type: T, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): void;
}

function openSocket(
  harness: Awaited<ReturnType<typeof createHarness>>,
  token: string,
): Promise<SocketHarness> {
  return new Promise((resolve, reject) => {
    const address = harness.app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    if (port === 0) {
      reject(new Error('the harness must listen on a real port for WS tests'));
      return;
    }

    void (async () => {
      const { WebSocket: WsClient } = await import('ws');
      const socket = new WsClient(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
      const messages: unknown[] = [];

      socket.on('message', (raw: Buffer) => {
        try {
          messages.push(JSON.parse(raw.toString('utf8')));
        } catch {
          messages.push(raw.toString('utf8'));
        }
      });

      const waiters: Array<() => void> = [];
      socket.on('message', () => {
        for (const waiter of waiters.splice(0)) waiter();
      });

      const waitForType = async (type: string, timeoutMs = 10_000): Promise<Record<string, unknown>> => {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          const found = messages.find(
            (message) =>
              typeof message === 'object' && message !== null && (message as { type?: string }).type === type,
          );
          if (found) return found as Record<string, unknown>;
          if (Date.now() > deadline) {
            throw new Error(`timed out waiting for "${type}"; saw ${JSON.stringify(messages)}`);
          }
          await new Promise<void>((done) => {
            waiters.push(done);
            setTimeout(done, 50);
          });
        }
      };

      socket.on('open', () => {
        resolve({ socket, messages, waitForType, close: () => socket.close() });
      });
      socket.on('error', (error) => reject(error));
      socket.on('unexpected-response', (_request, response) =>
        reject(new Error(`handshake rejected with HTTP ${response.statusCode}`)),
      );
    })();
  });
}

describe('WebSocket /ws', () => {
  it('rejects an anonymous upgrade', async () => {
    const harness = await createHarness();
    // The harness uses `app.inject`-style testing, so we open a real listener here.
    try {
      await harness.app.listen({ port: 0, host: '127.0.0.1' });
      await expect(openSocket(harness, '')).rejects.toThrow();
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('authenticates with ?token= and answers ping with pong', async () => {
    const harness = await createHarness();
    try {
      await harness.app.listen({ port: 0, host: '127.0.0.1' });
      const session = await login(harness.app, 'admin', harness.adminPassword);
      const client = await openSocket(harness, session.accessToken);

      try {
        client.socket.send(JSON.stringify({ type: 'ping', timestamp: 12345 }));
        const pong = await client.waitForType('pong');
        expect(pong.type).toBe('pong');
        expect(pong.timestamp).toBe(12345);
        // Every frame must satisfy the shared schema.
        expect(WsServerMessageSchema.safeParse(pong).success).toBe(true);
      } finally {
        client.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('subscribes to an owned task and streams a log snapshot', async () => {
    const harness = await createHarness();
    try {
      await harness.app.listen({ port: 0, host: '127.0.0.1' });
      const session = await login(harness.app, 'admin', harness.adminPassword);

      const created = await harness.app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: auth(session.accessToken),
        payload: { url: 'https://example.com/ws/index.m3u8', options: { saveName: 'ws-test' } },
      });
      expect(created.statusCode).toBe(201);
      const taskId = created.json<{ id: string }>().id;

      const client = await openSocket(harness, session.accessToken);
      try {
        client.socket.send(JSON.stringify({ type: 'subscribe', taskId }));

        const subscribed = await client.waitForType('subscribed');
        expect(subscribed.taskId).toBe(taskId);
        expect(WsServerMessageSchema.safeParse(subscribed).success).toBe(true);

        const snapshot = await client.waitForType('log_snapshot');
        expect(snapshot.taskId).toBe(taskId);
        expect(Array.isArray(snapshot.lines)).toBe(true);
        expect((snapshot.lines as string[]).length).toBeLessThanOrEqual(1000);
        expect(WsServerMessageSchema.safeParse(snapshot).success).toBe(true);

        // The authoritative task state is primed right after subscribing.
        const update = await client.waitForType('task_update');
        expect(WsServerMessageSchema.safeParse(update).success).toBe(true);
      } finally {
        client.close();
      }
    } finally {
      await harness.close();
    }
  }, 40_000);

  it('refuses to subscribe to another user\'s task', async () => {
    const harness = await createHarness();
    try {
      await harness.app.listen({ port: 0, host: '127.0.0.1' });
      const admin = await login(harness.app, 'admin', harness.adminPassword);
      const alice = await createUserAndLogin(harness.app, admin.accessToken, 'ws-alice');

      const created = await harness.app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: auth(admin.accessToken),
        payload: { url: 'https://example.com/private/index.m3u8', autoStart: false },
      });
      const taskId = created.json<{ id: string }>().id;

      const client = await openSocket(harness, alice.accessToken);
      try {
        client.socket.send(JSON.stringify({ type: 'subscribe', taskId }));
        const error = await client.waitForType('error');
        expect(error.type).toBe('error');
        expect(['forbidden', 'not_found']).toContain(error.code);
        expect(WsServerMessageSchema.safeParse(error).success).toBe(true);
      } finally {
        client.close();
      }
    } finally {
      await harness.close();
    }
  }, 40_000);

  it('rejects a removed process_input message with bad_message', async () => {
    const harness = await createHarness();
    try {
      await harness.app.listen({ port: 0, host: '127.0.0.1' });
      const session = await login(harness.app, 'admin', harness.adminPassword);
      const client = await openSocket(harness, session.accessToken);

      try {
        // `process_input` was removed on purpose: it was an arbitrary-stdin primitive.
        client.socket.send(JSON.stringify({ type: 'process_input', data: 'rm -rf /\n' }));
        const error = await client.waitForType('error');
        expect(error.code).toBe('bad_message');
      } finally {
        client.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('every server frame validates against the shared schema', async () => {
    const harness = await createHarness();
    try {
      await harness.app.listen({ port: 0, host: '127.0.0.1' });
      const session = await login(harness.app, 'admin', harness.adminPassword);

      const created = await harness.app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: auth(session.accessToken),
        payload: { url: 'https://example.com/schema/index.m3u8', options: { saveName: 'schema-test' } },
      });
      const taskId = created.json<{ id: string }>().id;

      const client = await openSocket(harness, session.accessToken);
      try {
        client.socket.send(JSON.stringify({ type: 'subscribe', taskId }));
        client.socket.send(JSON.stringify({ type: 'ping' }));

        // Wait for the recording to finish so task_update / file_size_update flow.
        await waitFor(async () => {
          const response = await harness.app.inject({
            method: 'GET',
            url: `/api/tasks/${taskId}`,
            headers: auth(session.accessToken),
          });
          return response.json<{ status: string }>().status === 'completed';
        }, 20_000);
        await new Promise((resolve) => {
          setTimeout(resolve, 300);
        });

        expect(client.messages.length).toBeGreaterThan(2);
        for (const message of client.messages) {
          const result = WsServerMessageSchema.safeParse(message);
          expect(result.success, `invalid frame: ${JSON.stringify(message)}`).toBe(true);
        }
      } finally {
        client.close();
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('client message schema is a closed union (no process_input)', () => {
    expect(WsClientMessageSchema.safeParse({ type: 'process_input', data: 'x' }).success).toBe(false);
    expect(WsClientMessageSchema.safeParse({ type: 'ping' }).success).toBe(true);
    expect(WsClientMessageSchema.safeParse({ type: 'subscribe', taskId: 'abc' }).success).toBe(true);
    expect(WsClientMessageSchema.safeParse({ type: 'unsubscribe', taskId: 'abc' }).success).toBe(true);
  });
});
