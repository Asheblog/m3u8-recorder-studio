/**
 * `apiClient` behaviour tests.
 *
 * The 401 refresh path is the most safety-critical code in the console: a bug
 * here either logs users out spuriously or, worse, replays a request forever.
 * These tests pin down the single-flight guarantee (N concurrent 401s → exactly
 * one refresh) and the no-recursion guarantee (a failing refresh never re-enters
 * itself).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, apiClient, refreshAccessToken } from '@/lib/apiClient';
import { iptvApi } from '@/lib/api';
import { __resetRuntimeForTests, setRuntimeServer } from '@/lib/runtimeConfig';
import { __resetTokensForTests, getTokens, setTokens } from '@/lib/tokenStore';

const REFRESH_URL = '/api/auth/refresh';

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installFetch(
  handler: (call: FetchCall) => Response | Promise<Response>,
): { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: FetchCall = { url: String(input), init };
    calls.push(call);
    return handler(call);
  });
  vi.stubGlobal('fetch', mock);
  return { calls };
}

describe('apiClient', () => {
  beforeEach(() => {
    __resetTokensForTests();
    __resetRuntimeForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetRuntimeForTests();
  });

  it('sends a Bearer token on authenticated requests', async () => {
    setTokens({ accessToken: 'access-1', refreshToken: 'refresh-1' });
    const { calls } = installFetch(() => jsonResponse(200, { ok: true }));

    await apiClient.get('/api/tasks');

    expect(calls).toHaveLength(1);
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers['authorization']).toBe('Bearer access-1');
  });

  it('omits the Authorization header when asked not to authenticate', async () => {
    setTokens({ accessToken: 'access-1', refreshToken: 'refresh-1' });
    const { calls } = installFetch(() => jsonResponse(200, { ok: true }));

    await apiClient.post('/api/auth/login', { username: 'a', password: 'b' }, { auth: false });

    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers['authorization']).toBeUndefined();
  });

  it('resolves URLs against a dynamic server base URL', async () => {
    setRuntimeServer({ id: 'srv-1', name: 'Home', baseUrl: 'http://192.168.1.9:3000' });
    const { calls } = installFetch(() => jsonResponse(200, []));

    await apiClient.get('/api/files');

    expect(calls[0]?.url).toBe('http://192.168.1.9:3000/api/files');
  });

  it('exchanges a Bearer token for a channel-only playback URL on the selected server', async () => {
    setRuntimeServer({ id: 'srv-1', name: 'Home', baseUrl: 'https://studio.example' });
    setTokens({ accessToken: 'access-1', refreshToken: 'refresh-1' });
    const playbackPath = '/api/iptv/stream-proxy?channelId=channel-1&sig=ticket';
    const { calls } = installFetch(() => jsonResponse(200, { url: playbackPath }));

    await expect(iptvApi.streamProxyUrl('channel-1')).resolves.toBe('https://studio.example' + playbackPath);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://studio.example/api/iptv/stream-ticket');
    expect(calls[0]?.init).toMatchObject({
      method: 'POST',
      headers: { authorization: 'Bearer access-1' },
      body: JSON.stringify({ channelId: 'channel-1' }),
    });
  });

  it('strips null/undefined/empty query parameters but keeps zeros', async () => {
    const { calls } = installFetch(() => jsonResponse(200, []));

    await apiClient.get('/api/tasks', {
      query: { status: 'running', groupId: undefined, limit: 0, offset: null, q: '' },
    });

    expect(calls[0]?.url).toBe('/api/tasks?status=running&limit=0');
  });

  it('parses the server error envelope into an ApiError', async () => {
    installFetch(() =>
      jsonResponse(403, { error: { code: 'ACCOUNT_PENDING', message: '账号待审核' } }),
    );

    await expect(apiClient.get('/api/tasks')).rejects.toMatchObject({
      name: 'ApiError',
      status: 403,
      code: 'ACCOUNT_PENDING',
      message: '账号待审核',
    });
  });

  it('falls back to a flat error envelope', async () => {
    installFetch(() => jsonResponse(400, { code: 'VALIDATION_FAILED', message: 'bad url' }));

    await expect(apiClient.get('/api/tasks')).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
      message: 'bad url',
    });
  });

  it('reports network failures as status 0', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );

    const error = await apiClient.get('/api/tasks').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(0);
    expect((error as ApiError).code).toBe('NETWORK_ERROR');
    expect((error as ApiError).isNetworkError).toBe(true);
  });

  it('returns null for a 204 response', async () => {
    installFetch(() => new Response(null, { status: 204 }));

    await expect(apiClient.delete('/api/tasks/t1')).resolves.toBeNull();
  });

  describe('single-flight 401 refresh', () => {
    it('refreshes once and replays every concurrent 401', async () => {
      setTokens({ accessToken: 'stale', refreshToken: 'refresh-1' });
      let refreshCount = 0;
      const { calls } = installFetch((call) => {
        if (call.url.includes(REFRESH_URL)) {
          refreshCount += 1;
          return jsonResponse(200, {
            accessToken: 'fresh',
            refreshToken: 'refresh-2',
            tokenType: 'Bearer',
            expiresIn: 900,
            user: {},
          });
        }
        const headers = call.init?.headers as Record<string, string>;
        // The stale token is rejected; the replay with the fresh one succeeds.
        if (headers['authorization'] === 'Bearer fresh') return jsonResponse(200, []);
        return jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'expired' } });
      });

      const results = await Promise.all([
        apiClient.get('/api/tasks'),
        apiClient.get('/api/files'),
        apiClient.get('/api/presets'),
        apiClient.get('/api/iptv/sources'),
      ]);

      expect(results).toHaveLength(4);
      // The whole point: ONE refresh for four concurrent 401s.
      expect(refreshCount).toBe(1);
      // 4 initial + 1 refresh + 4 replays.
      expect(calls).toHaveLength(9);
      expect(getTokens()).toEqual({ accessToken: 'fresh', refreshToken: 'refresh-2' });
    });

    it('rotates the stored refresh token', async () => {
      setTokens({ accessToken: 'stale', refreshToken: 'refresh-1' });
      installFetch((call) => {
        if (call.url.includes(REFRESH_URL)) {
          return jsonResponse(200, { accessToken: 'fresh', refreshToken: 'rotated' });
        }
        const headers = call.init?.headers as Record<string, string>;
        return headers['authorization'] === 'Bearer fresh'
          ? jsonResponse(200, {})
          : jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'expired' } });
      });

      await apiClient.get('/api/tasks');

      expect(getTokens()?.refreshToken).toBe('rotated');
    });

    it('clears the session and throws when the refresh itself fails', async () => {
      setTokens({ accessToken: 'stale', refreshToken: 'refresh-1' });
      let refreshCount = 0;
      installFetch((call) => {
        if (call.url.includes(REFRESH_URL)) {
          refreshCount += 1;
          return jsonResponse(401, {
            error: { code: 'INVALID_REFRESH_TOKEN', message: 'invalid' },
          });
        }
        return jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'expired' } });
      });

      await expect(apiClient.get('/api/tasks')).rejects.toMatchObject({ status: 401 });
      // Exactly one attempt: a failed refresh must never recurse.
      expect(refreshCount).toBe(1);
      expect(getTokens()).toBeNull();
    });

    it('does not attempt a refresh when there is no refresh token', async () => {
      setTokens({ accessToken: 'stale', refreshToken: '' });
      const { calls } = installFetch(() =>
        jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'expired' } }),
      );

      await expect(apiClient.get('/api/tasks')).rejects.toMatchObject({ status: 401 });
      expect(calls.some((call) => call.url.includes(REFRESH_URL))).toBe(false);
    });

    it('never refreshes for the login or refresh endpoint itself', async () => {
      setTokens({ accessToken: 'stale', refreshToken: 'refresh-1' });
      const { calls } = installFetch(() =>
        jsonResponse(401, { error: { code: 'INVALID_CREDENTIALS', message: 'bad password' } }),
      );

      await expect(
        apiClient.post('/api/auth/login', { username: 'a', password: 'b' }, { auth: false }),
      ).rejects.toMatchObject({ status: 401 });

      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe('/api/auth/login');
    });

    it('exposes the in-flight refresh as a shared promise', async () => {
      setTokens({ accessToken: 'stale', refreshToken: 'refresh-1' });
      installFetch((call) => {
        if (call.url.includes(REFRESH_URL)) {
          return jsonResponse(200, { accessToken: 'fresh', refreshToken: 'refresh-2' });
        }
        return jsonResponse(200, {});
      });

      const [first, second] = await Promise.all([refreshAccessToken(), refreshAccessToken()]);
      expect(first).toBe(true);
      expect(second).toBe(true);
    });
  });

  it('aborts on timeout', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const error = new Error('aborted');
              error.name = 'AbortError';
              reject(error);
            });
          }),
      ),
    );

    await expect(apiClient.get('/api/tasks', { timeoutMs: 10 })).rejects.toMatchObject({
      status: 0,
      code: 'TIMEOUT',
    });
  });
});
