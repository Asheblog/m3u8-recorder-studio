import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { auth, createHarness, createUserAndLogin, login, type TestHarness } from './helpers/harness.js';

/**
 * Authentication / RBAC integration coverage.
 *
 * The assertions mirror the real attack surface: token forgery, refresh-token
 * replay, privilege escalation to /api/admin, and accidental password-hash
 * disclosure through the user list.
 */

let harness: TestHarness;

beforeAll(async () => {
  harness = await createHarness();
});

afterAll(async () => {
  await harness.close();
});

describe('GET /api/health', () => {
  it('is public and reports the recorder + ffmpeg probes', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);

    const body = response.json<{
      status: string;
      version: string;
      uptimeSeconds: number;
      dependencies: Array<{ name: string; status: string; message?: string }>;
    }>();
    expect(body.status).toBe('ok');
    expect(typeof body.version).toBe('string');
    expect(body.dependencies.map((dep) => dep.name)).toEqual(
      expect.arrayContaining(['N_m3u8DL-RE', 'ffmpeg']),
    );
    const recorder = body.dependencies.find((dep) => dep.name === 'N_m3u8DL-RE');
    expect(recorder?.status).toBe('ok');
    // The fake recorder prints its version; the probe must surface it.
    expect(recorder?.message).toContain('0.6.0');
  });

  it('reports degraded when the recorder binary is missing', async () => {
    // A harness whose recorder path does not exist.
    const broken = await createHarness({ env: { RECORDER_BIN: '/nonexistent/definitely-missing' } });
    try {
      const response = await broken.app.inject({ method: 'GET', url: '/api/health' });
      const body = response.json<{ status: string; dependencies: Array<{ name: string; status: string }> }>();
      expect(body.status).toBe('degraded');
      expect(body.dependencies.find((dep) => dep.name === 'N_m3u8DL-RE')?.status).toBe('error');
    } finally {
      await broken.close();
    }
  });
});

describe('POST /api/auth/login', () => {
  it('issues an access + refresh token pair for valid credentials', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: harness.adminPassword },
    });
    expect(response.statusCode).toBe(200);

    const body = response.json<{
      accessToken: string;
      refreshToken: string;
      tokenType: string;
      expiresIn: number;
      user: { username: string; role: string };
    }>();
    expect(body.tokenType).toBe('Bearer');
    expect(body.expiresIn).toBe(15 * 60);
    expect(body.user.username).toBe('admin');
    expect(body.user.role).toBe('admin');
    // No password material may ever appear in a response.
    expect(response.body).not.toContain('passwordHash');
    expect(response.body).not.toContain('password_hash');

    // The refresh token is also set as an HttpOnly cookie.
    const cookies = response.cookies;
    const refreshCookie = cookies.find((cookie) => cookie.name === 'm3u8_refresh');
    expect(refreshCookie).toBeDefined();
    expect(refreshCookie?.httpOnly).toBe(true);
    expect(refreshCookie?.path).toBe('/api/auth');
  });

  it('rejects a wrong password without revealing whether the account exists', async () => {
    const wrongPassword = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: 'definitely-wrong' },
    });
    const unknownUser = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'ghost-account', password: 'definitely-wrong' },
    });

    expect(wrongPassword.statusCode).toBe(401);
    expect(unknownUser.statusCode).toBe(401);
    const a = wrongPassword.json<{ error: { code: string; message: string } }>();
    const b = unknownUser.json<{ error: { code: string; message: string } }>();
    expect(a.error.code).toBe('INVALID_CREDENTIALS');
    expect(a.error).toEqual(b.error);
  });

  it('rejects a malformed payload with the standard envelope', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin' },
    });
    expect(response.statusCode).toBe(400);
    const body = response.json<{ error: { code: string; message: string } }>();
    expect(body.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('GET /api/auth/me', () => {
  it('returns the authenticated identity', async () => {
    const session = await login(harness.app, 'admin', harness.adminPassword);
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: auth(session.accessToken),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ username: string; role: string; storageQuotaBytes: number }>();
    expect(body.username).toBe('admin');
    expect(body.role).toBe('admin');
    expect(response.body).not.toContain('password');
  });

  it('rejects a request without a token', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(response.statusCode).toBe(401);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('UNAUTHENTICATED');
  });

  it('rejects a forged JWT signed with the wrong key', async () => {
    // Structurally valid, semantically forged.
    const jwt = await import('jsonwebtoken');
    const forged = jwt.default.sign(
      { sub: 'admin', usr: 'admin', rol: 'admin', typ: 'access' },
      'wrong-secret-key-that-is-long-enough-1234',
      {
        algorithm: 'HS256',
        expiresIn: 900,
        issuer: 'm3u8-recorder-studio',
        audience: 'm3u8-recorder-studio-api',
      },
    );

    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: auth(forged),
    });
    expect(response.statusCode).toBe(401);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('UNAUTHENTICATED');
  });

  it('rejects an "alg: none" token', async () => {
    // Hand-rolled unsigned token: header.payload. with an empty signature.
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: 'admin',
        usr: 'admin',
        rol: 'admin',
        typ: 'access',
        iss: 'm3u8-recorder-studio',
        aud: 'm3u8-recorder-studio-api',
        exp: Math.floor(Date.now() / 1000) + 900,
      }),
    ).toString('base64url');
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: auth(`${header}.${payload}.`),
    });
    expect(response.statusCode).toBe(401);
  });

  it('rejects a refresh token used as an access token', async () => {
    const session = await login(harness.app, 'admin', harness.adminPassword);
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: auth(session.refreshToken),
    });
    expect(response.statusCode).toBe(401);
  });
});

describe('POST /api/auth/refresh', () => {
  it('rotates the refresh token and returns a new access token', async () => {
    const session = await login(harness.app, 'admin', harness.adminPassword);
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: session.refreshToken },
    });
    expect(response.statusCode).toBe(200);

    const body = response.json<{ accessToken: string; refreshToken: string }>();
    expect(body.accessToken).not.toBe(session.accessToken);
    expect(body.refreshToken).not.toBe(session.refreshToken);

    // The new access token works.
    const me = await harness.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: auth(body.accessToken),
    });
    expect(me.statusCode).toBe(200);
  });

  it('detects replay of an already-rotated token and revokes the whole family', async () => {
    const session = await login(harness.app, 'admin', harness.adminPassword);

    const first = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: session.refreshToken },
    });
    expect(first.statusCode).toBe(200);
    const rotated = first.json<{ refreshToken: string }>();

    // Replaying the original token is theft until proven otherwise.
    const replay = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: session.refreshToken },
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json<{ error: { code: string } }>().error.code).toBe('INVALID_REFRESH_TOKEN');

    // ... and the whole family is now dead, including the rotated token.
    const afterReplay = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: rotated.refreshToken },
    });
    expect(afterReplay.statusCode).toBe(401);
  });

  it('rejects a structurally valid but forged refresh token', async () => {
    const jwt = await import('jsonwebtoken');
    const forged = jwt.default.sign(
      { sub: 'admin', typ: 'refresh', fam: 'attacker-family' },
      'attacker-secret-that-is-definitely-not-ours',
      {
        algorithm: 'HS256',
        expiresIn: 3600,
        issuer: 'm3u8-recorder-studio',
        audience: 'm3u8-recorder-studio-refresh',
      },
    );
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: forged },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('INVALID_REFRESH_TOKEN');
  });

  it('rejects a refresh token minted with the right secret but the wrong audience', async () => {
    // Even with the real secret an access-audience token must not be accepted on
    // the refresh endpoint.
    const session = await login(harness.app, 'admin', harness.adminPassword);
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: session.accessToken },
    });
    expect(response.statusCode).toBe(401);
  });

  it('rejects a missing token', async () => {
    const response = await harness.app.inject({ method: 'POST', url: '/api/auth/refresh', payload: {} });
    expect(response.statusCode).toBe(401);
  });
});

describe('POST /api/auth/logout', () => {
  it('revokes the presented refresh token', async () => {
    const session = await login(harness.app, 'admin', harness.adminPassword);

    const logout = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      payload: { refreshToken: session.refreshToken },
    });
    expect(logout.statusCode).toBe(204);

    const refresh = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: session.refreshToken },
    });
    expect(refresh.statusCode).toBe(401);
  });
});

describe('RBAC', () => {
  it('denies /api/admin/users to a regular user with 403 FORBIDDEN', async () => {
    const admin = await login(harness.app, 'admin', harness.adminPassword);
    const user = await createUserAndLogin(harness.app, admin.accessToken, 'rbac-user-1');

    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/admin/users',
      headers: auth(user.accessToken),
    });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('FORBIDDEN');
  });

  it.each([
    ['GET', '/api/admin/stats'],
    ['GET', '/api/admin/users'],
    ['GET', '/api/admin/groups'],
    ['GET', '/api/admin/settings'],
    ['GET', '/api/admin/tasks'],
    ['GET', '/api/admin/audit-logs'],
    ['GET', '/api/admin/iptv-sources'],
  ])('denies %s %s to a regular user', async (method, url) => {
    const admin = await login(harness.app, 'admin', harness.adminPassword);
    // Deterministic, unique and inside the 32-character username limit.
    let hash = 0;
    for (const char of url) hash = (hash * 31 + char.charCodeAt(0)) % 100_000;
    const user = await createUserAndLogin(harness.app, admin.accessToken, `rbac-${hash}`);

    const response = await harness.app.inject({
      method: method as 'GET',
      url,
      headers: auth(user.accessToken),
    });
    // The important part is that a non-admin is never given a 2xx.
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(response.statusCode).not.toBe(200);
  });

  it('allows an admin through', async () => {
    const admin = await login(harness.app, 'admin', harness.adminPassword);
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/admin/users',
      headers: auth(admin.accessToken),
    });
    expect(response.statusCode).toBe(200);
  });

  it('blocks a pending account from logging in', async () => {
    const admin = await login(harness.app, 'admin', harness.adminPassword);
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: auth(admin.accessToken),
      payload: { username: 'pending-user-1', password: 'PendingPassword123!', status: 'pending' },
    });
    expect(created.statusCode).toBe(201);

    const loginAttempt = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'pending-user-1', password: 'PendingPassword123!' },
    });
    expect(loginAttempt.statusCode).toBe(403);
    expect(loginAttempt.json<{ error: { code: string } }>().error.code).toBe('ACCOUNT_PENDING');
  });

  it('blocks a disabled account even with a previously valid token', async () => {
    const admin = await login(harness.app, 'admin', harness.adminPassword);
    const user = await createUserAndLogin(harness.app, admin.accessToken, 'disabled-user-1');

    // Sanity: the token works.
    const before = await harness.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: auth(user.accessToken),
    });
    expect(before.statusCode).toBe(200);

    const disable = await harness.app.inject({
      method: 'PUT',
      url: '/api/admin/users/disabled-user-1',
      headers: auth(admin.accessToken),
      payload: { isActive: false },
    });
    expect(disable.statusCode).toBe(200);

    // The stateless access token must be re-checked against the DB on every call.
    const after = await harness.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: auth(user.accessToken),
    });
    expect(after.statusCode).toBe(403);
    expect(after.json<{ error: { code: string } }>().error.code).toBe('ACCOUNT_DISABLED');
  });
});

describe('GET /api/admin/users — projection safety', () => {
  it('never serialises a password hash', async () => {
    const admin = await login(harness.app, 'admin', harness.adminPassword);
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/admin/users',
      headers: auth(admin.accessToken),
    });
    expect(response.statusCode).toBe(200);

    expect(response.body).not.toContain('passwordHash');
    expect(response.body).not.toContain('password_hash');
    expect(response.body).not.toContain(harness.adminPassword);
    expect(response.body).not.toContain('$2a$');
    expect(response.body).not.toContain('$2b$');

    const rows = response.json<Array<Record<string, unknown>>>();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(Object.keys(row)).not.toContain('passwordHash');
      expect(Object.keys(row)).not.toContain('password_hash');
      expect(row.username).toBeDefined();
    }
    expect(response.headers['x-total-count']).toBeDefined();
  });
});
