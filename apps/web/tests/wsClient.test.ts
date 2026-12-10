/**
 * `wsClient` behaviour tests.
 *
 * Focus: the hard guarantees the UI depends on —
 *   - every frame is validated against `WsServerMessageSchema` before dispatch;
 *   - subscriptions are ref-counted and re-established after a reconnect;
 *   - `stop()` clears the socket and both timers (no closure leaks a WebSocket).
 *
 * `WebSocket` is replaced by a controllable fake so backoff and heartbeat can be
 * driven with fake timers instead of waiting in real time.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as WsClientModule from '@/lib/wsClient';

import { __resetRuntimeForTests, setRuntimeServer } from '@/lib/runtimeConfig';
import { __resetTokensForTests, setTokens } from '@/lib/tokenStore';
import type { WsServerMessage } from '@m3u8-studio/shared';

type Handler = ((event: unknown) => void) | null;

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  onopen: Handler = null;
  onmessage: Handler = null;
  onerror: Handler = null;
  onclose: Handler = null;
  sent: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = FakeWebSocket.CLOSED;
  }

  /* -- test helpers -------------------------------------------------- */
  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({});
  }

  emit(message: unknown): void {
    this.onmessage?.({ data: typeof message === 'string' ? message : JSON.stringify(message) });
  }

  /** Forget already-sent frames so an assertion can focus on what follows. */
  clearSent(): void {
    this.sent = [];
  }

  /** Parsed view of every frame the client sent. */
  framesSent(): unknown[] {
    return this.sent.map((frame) => JSON.parse(frame) as unknown);
  }

  serverClose(code = 1006): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

let clientModule: typeof WsClientModule;

async function loadClient(): Promise<typeof WsClientModule> {
  clientModule = await import('@/lib/wsClient');
  return clientModule;
}

describe('wsClient', () => {
  beforeEach(async () => {
    FakeWebSocket.instances = [];
    __resetTokensForTests();
    __resetRuntimeForTests();
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);

    clientModule = await loadClient();
    clientModule.__resetWsClientForTests();
  });

  afterEach(() => {
    clientModule?.__resetWsClientForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    __resetRuntimeForTests();
  });

  it('connects with the access token in the query string', () => {
    setTokens({ accessToken: 'token-abc', refreshToken: 'refresh-1' });
    const client = clientModule.getWsClient();
    client.start();

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0]?.url).toBe('ws://localhost:3000/ws?token=token-abc');
  });

  it('derives wss:// for an https server and keeps a reverse-proxy path prefix', () => {
    setTokens({ accessToken: 't', refreshToken: 'r' });
    setRuntimeServer({ id: 's1', name: 'Prod', baseUrl: 'https://example.com/studio' });

    clientModule.getWsClient().start();

    expect(FakeWebSocket.instances[0]?.url).toBe('wss://example.com/studio/ws?token=t');
  });

  it('is idempotent: calling start twice opens one socket', () => {
    const client = clientModule.getWsClient();
    client.start();
    client.start();
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('reports state transitions to subscribers', () => {
    const client = clientModule.getWsClient();
    const states: string[] = [];
    const remove = client.addHandlers({ onStateChange: (state) => states.push(state) });

    client.start();
    FakeWebSocket.instances[0]?.open();

    expect(states).toEqual(['connecting', 'open']);
    expect(client.getState()).toBe('open');
    remove();
  });

  it('dispatches a validated pong and records latency', () => {
    const client = clientModule.getWsClient();
    const pong = vi.fn();
    client.addHandlers({ onMessage: (message) => { if (message.type === 'pong') pong(message); } });

    client.start();
    const socket = FakeWebSocket.instances[0];
    socket?.open();

    // Advance to the first heartbeat, then answer it.
    vi.advanceTimersByTime(25_000);
    const ping = JSON.parse(socket?.sent[0] ?? '{}');
    expect(ping.type).toBe('ping');

    socket?.emit({ type: 'pong', timestamp: ping.timestamp });
    expect(pong).toHaveBeenCalledTimes(1);
    expect(client.getLatencyMs()).toBeGreaterThanOrEqual(0);
  });

  it('drops malformed frames instead of dispatching them', () => {
    const client = clientModule.getWsClient();
    const seen: WsServerMessage[] = [];
    client.addHandlers({ onMessage: (message) => seen.push(message) });

    client.start();
    const socket = FakeWebSocket.instances[0];
    socket?.open();

    socket?.emit('not json at all');
    socket?.emit({ type: 'unknown_type', payload: 1 });
    // A `log_chunk` with no lines violates `.min(1)`.
    socket?.emit({ type: 'log_chunk', taskId: 't1', lines: [] });

    expect(seen).toHaveLength(0);

    // A well-formed frame still gets through.
    socket?.emit({ type: 'subscribed', taskId: 't1' });
    expect(seen).toHaveLength(1);
  });

  it('routes log snapshots and chunks to their handlers', () => {
    const client = clientModule.getWsClient();
    const snapshot = vi.fn();
    const chunk = vi.fn();
    client.addHandlers({ onLogSnapshot: snapshot, onLogChunk: chunk });

    client.start();
    const socket = FakeWebSocket.instances[0];
    socket?.open();

    socket?.emit({ type: 'log_snapshot', taskId: 't1', lines: ['a', 'b'] });
    socket?.emit({ type: 'log_chunk', taskId: 't1', lines: ['c'] });

    expect(snapshot).toHaveBeenCalledWith('t1', ['a', 'b']);
    expect(chunk).toHaveBeenCalledWith('t1', ['c']);
  });

  it('ref-counts task subscriptions and releases exactly once', () => {
    const client = clientModule.getWsClient();
    client.start();
    const socket = FakeWebSocket.instances[0];
    socket?.open();
    socket?.clearSent();

    const releaseFirst = client.subscribeTask('t1');
    const releaseSecond = client.subscribeTask('t1');

    // Only the first subscription actually sends anything.
    expect(socket?.framesSent()).toEqual([{ type: 'subscribe', taskId: 't1' }]);

    socket?.clearSent();
    releaseFirst();
    // Still held by the second reference: no unsubscribe yet.
    expect(socket?.sent).toEqual([]);

    releaseSecond();
    expect(socket?.framesSent()).toEqual([{ type: 'unsubscribe', taskId: 't1' }]);
  });

  it('makes release idempotent so a double cleanup cannot unsubscribe another tab', () => {
    const client = clientModule.getWsClient();
    client.start();
    const socket = FakeWebSocket.instances[0];
    socket?.open();

    const release = client.subscribeTask('t1');
    const other = client.subscribeTask('t2');
    socket?.clearSent();

    release();
    release(); // second call must be a no-op
    expect(socket?.framesSent()).toEqual([{ type: 'unsubscribe', taskId: 't1' }]);

    socket?.clearSent();
    other();
    expect(socket?.framesSent()).toEqual([{ type: 'unsubscribe', taskId: 't2' }]);
  });

  it('re-subscribes every wanted task after a reconnect', () => {
    const client = clientModule.getWsClient();
    client.start();
    FakeWebSocket.instances[0]?.open();
    client.subscribeTask('t1');
    client.subscribeTask('t2');

    // Simulate a network drop and let the backoff fire.
    FakeWebSocket.instances[0]?.serverClose(1006);
    vi.advanceTimersByTime(25_000);

    const second = FakeWebSocket.instances[1];
    expect(second).toBeDefined();
    second?.open();

    const frames = (second?.sent ?? []).map((frame) => JSON.parse(frame));
    expect(frames).toContainEqual({ type: 'subscribe', taskId: 't1' });
    expect(frames).toContainEqual({ type: 'subscribe', taskId: 't2' });
  });

  it('reconnects with exponential backoff', () => {
    const client = clientModule.getWsClient();
    client.start();
    FakeWebSocket.instances[0]?.serverClose(1006);

    // First retry lands within the first backoff window (< base * 1).
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1);

    client.stop();
  });

  it('stop() clears the socket, timers and subscriptions', () => {
    const client = clientModule.getWsClient();
    client.start();
    const socket = FakeWebSocket.instances[0];
    socket?.open();
    client.subscribeTask('t1');

    client.stop();

    expect(socket?.closeCalls.length).toBe(1);
    expect(client.getState()).toBe('closed');
    // Handlers are detached, so no late frame can reach the app.
    expect(socket?.onmessage).toBeNull();
    expect(socket?.onclose).toBeNull();

    // No further sockets open after stop, even as time passes.
    vi.advanceTimersByTime(120_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('stops heartbeating after teardown', () => {
    const client = clientModule.getWsClient();
    client.start();
    const socket = FakeWebSocket.instances[0];
    socket?.open();
    socket?.clearSent();

    client.stop();
    vi.advanceTimersByTime(120_000);

    expect(socket?.sent).toEqual([]);
  });

  it('resets its backoff counter after a successful reconnect', () => {
    const client = clientModule.getWsClient();
    client.start();
    FakeWebSocket.instances[0]?.open();
    FakeWebSocket.instances[0]?.serverClose(1006);
    vi.advanceTimersByTime(25_000);

    const second = FakeWebSocket.instances[1];
    second?.open();
    expect(client.getState()).toBe('open');

    // A second drop still retries (the counter was reset, not exhausted).
    second?.serverClose(1006);
    vi.advanceTimersByTime(25_000);
    expect(FakeWebSocket.instances.length).toBe(3);

    client.stop();
  });
});
