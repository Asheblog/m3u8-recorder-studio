#!/usr/bin/env node
/* global console, process, fetch, WebSocket, Buffer, setTimeout -- Node 22 runtime globals;
 * the project's flat ESLint config does not pull in the `globals` package, so every
 * built-in this script actually touches is declared explicitly. Declaring an unused
 * name here is itself a `no-unused-vars` error, hence the exact list. */
/**
 * End-to-end smoke check against a *compiled* server (`dist/index.js`).
 *
 * This is deliberately independent of Vitest and of `app.inject()`: it spawns the
 * real entry point as a child process, waits for the health probe, then exercises
 * the public HTTP + WebSocket contract over loopback sockets. It is the check that
 * would have caught a broken build, a missing `dist` file, or an env-fail-fast
 * regression.
 *
 * Usage (from `apps/server`):
 *   node tests/smoke.e2e.mjs
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(here, '..');
const entry = path.join(serverRoot, 'dist', 'index.js');

if (!fs.existsSync(entry)) {
  console.error(`[smoke] missing ${entry}; run "pnpm build" first`);
  process.exit(1);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-smoke-'));
const binDir = path.join(root, 'bin');
fs.mkdirSync(binDir, { recursive: true });

// A fake recorder that writes a real output file.
const recorderScript = path.join(binDir, 'recorder.mjs');
fs.writeFileSync(
  recorderScript,
  `import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('N_m3u8DL-RE v0.6.0-beta (smoke)'); process.exit(0); }
const at = (flag) => { const i = args.indexOf(flag); return i === -1 ? undefined : args[i + 1]; };
const saveDir = at('--save-dir');
const saveName = at('--save-name') || 'out';
console.log('INFO: smoke recorder running');

// Prove the egress isolation end to end: the child only knows a loopback proxy and
// that proxy must refuse a private target on its behalf.
const proxyUrl = at('--custom-proxy') || process.env.HTTP_PROXY;
console.log('EGRESS custom-proxy=' + String(at('--custom-proxy')));
console.log('EGRESS http-proxy=' + String(process.env.HTTP_PROXY));
console.log('EGRESS https-proxy=' + String(process.env.HTTPS_PROXY));
console.log('EGRESS no-proxy=' + JSON.stringify(process.env.NO_PROXY));

function probe(proxy, requestText) {
  return new Promise((resolve) => {
    let data = '';
    const socket = net.connect(proxy.port, proxy.host);
    const finish = () => {
      socket.destroy();
      const status = /^HTTP\\/1\\.1 (\\d{3})/.exec(data);
      resolve(status ? Number(status[1]) : 0);
    };
    socket.setTimeout(4000, finish);
    socket.on('connect', () => socket.write(requestText));
    socket.on('data', (chunk) => { data += chunk.toString('utf8'); });
    socket.on('end', finish);
    socket.on('error', finish);
  });
}

const proxy = proxyUrl ? new URL(proxyUrl) : null;
if (proxy === null) {
  console.log('EGRESS probe=NO_PROXY_CONFIGURED');
} else {
  const target = { host: proxy.hostname, port: Number(proxy.port || 80) };
  console.log('EGRESS private-http-status=' + String(await probe(target,
    'GET http://169.254.169.254/latest/meta-data/ HTTP/1.1\\r\\nHost: 169.254.169.254\\r\\nConnection: close\\r\\n\\r\\n')));
  console.log('EGRESS private-connect-status=' + String(await probe(target,
    'CONNECT 127.0.0.1:22 HTTP/1.1\\r\\nHost: 127.0.0.1:22\\r\\n\\r\\n')));
}

setTimeout(() => {
  fs.mkdirSync(saveDir, { recursive: true });
  fs.writeFileSync(path.join(saveDir, saveName + '.mp4'), Buffer.alloc(4096, 3));
  console.log('INFO: done');
  process.exit(0);
}, 100);
`,
);

const ffmpegScript = path.join(binDir, 'ffmpeg.mjs');
fs.writeFileSync(
  ffmpegScript,
  `if (process.argv.includes('-version')) { console.log('ffmpeg version 7.0.2-smoke'); process.exit(0); }
process.exit(0);
`,
);

const port = await freePort();
const baseUrl = `http://127.0.0.1:${port}`;

const child = spawn(
  process.execPath,
  [
    entry,
  ],
  {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: path.join(root, 'data'),
      DOWNLOADS_DIR: path.join(root, 'downloads'),
      TEMP_DIR: path.join(root, 'temp'),
      // A real 64-hex secret so the production fail-fast path is exercised.
      JWT_SECRET: 'a3f19c7e4b20d856f1a9e3b7d24c80f5a6b1e9d3c7f2a48b5d60e1f384a7c92b',
      INITIAL_ADMIN_USERNAME: 'admin',
      INITIAL_ADMIN_PASSWORD: 'SmokeTestPassword123!',
      RECORDER_BIN: `"${process.execPath}" "${recorderScript}"`,
      FFMPEG_BIN: `"${process.execPath}" "${ffmpegScript}"`,
      LOG_LEVEL: 'warn',
      MAX_CONCURRENT_TASKS: '2',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);

let serverLog = '';
child.stdout.on('data', (chunk) => {
  serverLog += String(chunk);
});
child.stderr.on('data', (chunk) => {
  serverLog += String(chunk);
});

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const assigned = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(assigned));
    });
  });
}

async function waitForHealth(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return await response.json();
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`server did not become healthy; log:\n${serverLog}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function json(method, urlPath, { token, body, headers = {} } = {}) {
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed, headers: response.headers, raw: text };
}

function parseWsFrames(buffer) {
  // Minimal WebSocket text-frame parser (server -> client frames are unfragmented).
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const opcode = first & 0x0f;
    if (opcode === 0x8) break;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      length = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    if (masked) cursor += 4;
    if (cursor + length > buffer.length) break;
    const payload = buffer.subarray(cursor, cursor + length);
    if (opcode === 0x1) frames.push(JSON.parse(payload.toString('utf8')));
    offset = cursor + length;
  }
  return frames;
}

async function main() {
  const health = await waitForHealth();
  record('GET /api/health (public)', health.status === 'ok', `status=${health.status}`);
  record(
    'health probes both binaries',
    Array.isArray(health.dependencies) &&
      health.dependencies.some((dep) => dep.name === 'N_m3u8DL-RE') &&
      health.dependencies.some((dep) => dep.name === 'ffmpeg'),
  );

  // --- unauthenticated access is refused -----------------------------------
  record('GET /api/tasks without token -> 401', (await json('GET', '/api/tasks')).status === 401);
  record(
    'GET /api/admin/users without token -> 401',
    (await json('GET', '/api/admin/users')).status === 401,
  );
  record('GET /api/files without token -> 401', (await json('GET', '/api/files')).status === 401);

  // --- login -------------------------------------------------------------
  const login = await json('POST', '/api/auth/login', {
    body: { username: 'admin', password: 'SmokeTestPassword123!' },
  });
  record('POST /api/auth/login', login.status === 200);
  assert.equal(login.status, 200, `login failed: ${login.raw}`);
  const adminToken = login.body.accessToken;
  const refreshToken = login.body.refreshToken;
  record('login returns Bearer tokens', typeof adminToken === 'string' && typeof refreshToken === 'string');
  record('login sets an HttpOnly refresh cookie', /m3u8_refresh=.*HttpOnly/i.test(login.headers.get('set-cookie') ?? ''));

  // --- refresh rotation --------------------------------------------------
  const refreshed = await json('POST', '/api/auth/refresh', { body: { refreshToken } });
  record('POST /api/auth/refresh rotates', refreshed.status === 200 && refreshed.body.refreshToken !== refreshToken);
  const replay = await json('POST', '/api/auth/refresh', { body: { refreshToken } });
  record('replayed refresh token -> 401', replay.status === 401);
  const adminToken2 = refreshed.body.accessToken;

  // --- RBAC --------------------------------------------------------------
  const created = await json('POST', '/api/admin/users', {
    token: adminToken2,
    body: { username: 'smokeuser', password: 'SmokeUserPassword123!', role: 'user', status: 'approved' },
  });
  record('POST /api/admin/users', created.status === 201);
  const userLogin = await json('POST', '/api/auth/login', {
    body: { username: 'smokeuser', password: 'SmokeUserPassword123!' },
  });
  record('regular user can log in', userLogin.status === 200);
  const userToken = userLogin.body.accessToken;
  const forbidden = await json('GET', '/api/admin/users', { token: userToken });
  record('regular user -> /api/admin/users 403', forbidden.status === 403, `code=${forbidden.body?.error?.code}`);
  const users = await json('GET', '/api/admin/users', { token: adminToken2 });
  record('admin user list omits password hashes', users.status === 200 && !users.raw.includes('passwordHash') && !users.raw.includes('$2a$'));

  // --- CLI whitelist -----------------------------------------------------
  const whitelist = await json('POST', '/api/tasks', {
    token: userToken,
    body: { url: 'https://example.com/a.m3u8', options: { 'ffmpeg-binary-path': '/bin/sh' } },
  });
  record('CLI whitelist rejects ffmpeg-binary-path -> 400', whitelist.status === 400);
  const saveDir = await json('POST', '/api/tasks', {
    token: userToken,
    body: { url: 'https://example.com/a.m3u8', options: { 'save-dir': '/etc' } },
  });
  record('CLI whitelist rejects save-dir -> 400', saveDir.status === 400);

  // --- SSRF --------------------------------------------------------------
  const ssrf = await json('GET', `/api/iptv/image-proxy?url=${encodeURIComponent('http://169.254.169.254/x.png')}`, {
    token: adminToken2,
  });
  record('image proxy blocks a metadata IP', ssrf.status === 400 || ssrf.status === 403, `status=${ssrf.status}`);

  // --- SSRF: recording egress (layer 1 at the API, layer 2 in the child) ---
  for (const [label, target] of [
    ['metadata service', 'http://169.254.169.254/latest/meta-data'],
    ['loopback', 'http://127.0.0.1:8080/live/index.m3u8'],
    ['private 10/8', 'http://10.0.0.1/live/index.m3u8'],
  ]) {
    const blocked = await json('POST', '/api/tasks', {
      token: userToken,
      body: { url: target },
    });
    record(
      `POST /api/tasks rejects a ${label} URL with SSRF_BLOCKED`,
      blocked.status === 400 && blocked.body?.error?.code === 'SSRF_BLOCKED',
      `status=${blocked.status} code=${blocked.body?.error?.code}`,
    );
  }

  const privateProxy = await json('POST', '/api/tasks', {
    token: adminToken2,
    body: {
      url: 'https://example.com/a.m3u8',
      options: { customProxy: 'socks5://127.0.0.1:1080' },
    },
  });
  record(
    'POST /api/tasks rejects a private customProxy with SSRF_BLOCKED',
    privateProxy.status === 400 && privateProxy.body?.error?.code === 'SSRF_BLOCKED',
    `status=${privateProxy.status} code=${privateProxy.body?.error?.code}`,
  );

  // The recorder child must be confined to the loopback egress proxy.
  record(
    'recording egress proxy is started',
    /\[security\] recording egress proxy: http:\/\/127\.0\.0\.1:\d+/.test(serverLog),
    serverLog.split('\n').find((line) => line.includes('recording egress proxy')) ?? 'not logged',
  );

  // --- recording + signed download ---------------------------------------
  const task = await json('POST', '/api/tasks', {
    token: userToken,
    body: { url: 'https://example.com/smoke/index.m3u8', title: 'smoke', options: { saveName: 'smoke-out' } },
  });
  record('POST /api/tasks', task.status === 201);
  assert.equal(task.status, 201, `task creation failed: ${task.raw}`);
  const taskId = task.body.id;

  // Wait for completion.
  const deadline = Date.now() + 30_000;
  let finalTask = null;
  for (;;) {
    const response = await json('GET', `/api/tasks/${taskId}`, { token: userToken });
    finalTask = response.body;
    if (['completed', 'failed', 'cancelled'].includes(finalTask.status)) break;
    if (Date.now() > deadline) throw new Error('task did not finish in time');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  record('task completes', finalTask.status === 'completed', `status=${finalTask.status}`);

  const logs = await json('GET', `/api/tasks/${taskId}/logs`, { token: userToken });
  record('task logs retained', logs.status === 200 && Array.isArray(logs.body.lines) && logs.body.lines.length > 0);

  // --- child-process egress isolation (layer 2) --------------------------
  const taskLog = (logs.body?.lines ?? []).join('\n');
  const egressProxy = /EGRESS custom-proxy=(http:\/\/127\.0\.0\.1:\d+)/.exec(taskLog)?.[1] ?? '';
  record(
    'recorder child is given the loopback egress proxy as --custom-proxy',
    egressProxy.length > 0,
    `proxy=${egressProxy || 'absent'}`,
  );
  record(
    'recorder child inherits HTTP_PROXY / HTTPS_PROXY pointing at the same proxy',
    egressProxy.length > 0 &&
      taskLog.includes(`EGRESS http-proxy=${egressProxy}`) &&
      taskLog.includes(`EGRESS https-proxy=${egressProxy}`),
  );
  record('recorder child has NO_PROXY emptied', taskLog.includes('EGRESS no-proxy=""'));
  record(
    'egress proxy blocks a private HTTP target for the child (403)',
    taskLog.includes('EGRESS private-http-status=403'),
    (taskLog.split('\n').find((line) => line.includes('private-http-status')) ?? '').trim(),
  );
  record(
    'egress proxy blocks a CONNECT tunnel to loopback for the child (403)',
    taskLog.includes('EGRESS private-connect-status=403'),
    (taskLog.split('\n').find((line) => line.includes('private-connect-status')) ?? '').trim(),
  );

  const files = await json('GET', '/api/files', { token: userToken });
  record('GET /api/files lists the output', files.status === 200 && files.body.length > 0);
  const file = files.body.find((entry) => entry.taskId === taskId) ?? files.body[0];
  assert.ok(file, 'no media file produced');

  const ticket = await json('POST', `/api/files/${file.id}/ticket`, { token: userToken });
  record('POST /api/files/:id/ticket', ticket.status === 200);
  const downloadUrl = ticket.body.url;
  const download = await fetch(downloadUrl);
  const bytes = Buffer.from(await download.arrayBuffer());
  record(
    'signed download works without a JWT',
    download.status === 200 && bytes.byteLength === 4096,
    `status=${download.status} bytes=${bytes.byteLength}`,
  );
  const ranged = await fetch(downloadUrl, { headers: { range: 'bytes=0-99' } });
  record('download supports Range/206', ranged.status === 206 && ranged.headers.get('content-range') !== null);

  const badTicket = await fetch(`${baseUrl}/api/files/download/forged-ticket`);
  record('forged ticket -> 404', badTicket.status === 404);

  // --- no static downloads tree -----------------------------------------
  for (const urlPath of ['/downloads/', '/downloads/leak.mp4']) {
    const response = await fetch(`${baseUrl}${urlPath}`);
    record(`static ${urlPath} is not served`, response.status === 404, `status=${response.status}`);
  }

  // --- WebSocket --------------------------------------------------------
  const anonStatus = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.addEventListener('open', () => {
      ws.close();
      resolve('open');
    });
    ws.addEventListener('error', () => resolve('rejected'));
    setTimeout(() => resolve('timeout'), 5000);
  });
  record('anonymous /ws is rejected', anonStatus === 'rejected', `result=${anonStatus}`);

  // The browser WebSocket API cannot expose frames without listeners; use the raw
  // parser via a tiny TCP client instead.
  const frames = await rawWsSession(port, userToken, taskId);
  record(
    'authenticated /ws answers ping with pong',
    frames.some((frame) => frame.type === 'pong'),
  );
  record(
    'authenticated /ws delivers subscribed + log_snapshot',
    frames.some((frame) => frame.type === 'subscribed') &&
      frames.some((frame) => frame.type === 'log_snapshot'),
  );
  record(
    'all /ws frames are valid JSON with a known type',
    frames.every((frame) => typeof frame.type === 'string'),
  );

  // --- SPA / unknown API ------------------------------------------------
  const unknownApi = await fetch(`${baseUrl}/api/definitely-not-a-route`);
  record('unknown /api route -> JSON 404', unknownApi.status === 404);

  // --- summary ---------------------------------------------------------
  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n[smoke] ${results.length - failed.length}/${results.length} checks passed`);
  if (serverLog.trim().length > 0) {
    console.log('\n--- server log ---');
    console.log(serverLog.trim().split('\n').slice(-40).join('\n'));
  }
  if (failed.length > 0) {
    console.error('\nFAILED checks:');
    for (const entry of failed) console.error(` - ${entry.name} ${entry.detail}`);
    process.exitCode = 1;
  }
}

/** Minimal raw WebSocket client so frames are observable in plain Node. */
async function rawWsSession(port, token, taskId) {
  const socket = net.connect(port, '127.0.0.1');
  const frames = [];
  let buffer = Buffer.alloc(0);
  let handshakeDone = false;

  await new Promise((resolve, reject) => {
    socket.once('connect', () => {
      socket.write(
        `GET /ws?token=${encodeURIComponent(token)} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
          'Sec-WebSocket-Version: 13\r\n\r\n',
      );
    });

    socket.on('data', (chunk) => {
      if (!handshakeDone) {
        buffer = Buffer.concat([buffer, chunk]);
        const marker = buffer.indexOf('\r\n\r\n');
        if (marker === -1) return;
        const head = buffer.subarray(0, marker).toString('utf8');
        if (!head.startsWith('HTTP/1.1 101')) {
          reject(new Error(`handshake failed: ${head.split('\r\n')[0]}`));
          return;
        }
        handshakeDone = true;
        buffer = buffer.subarray(marker + 4);
        // Send ping + subscribe as masked client frames.
        socket.write(clientFrame(JSON.stringify({ type: 'ping', timestamp: 7 })));
        socket.write(clientFrame(JSON.stringify({ type: 'subscribe', taskId })));
        // Continue parsing anything already buffered.
        frames.push(...parseWsFrames(buffer));
        buffer = Buffer.alloc(0);
        resolve();
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      frames.push(...parseWsFrames(buffer));
      // `parseWsFrames` consumed everything it could; keep the remainder simple by
      // clearing (frames on this test are always complete within a chunk).
      buffer = Buffer.alloc(0);
    });

    socket.on('error', reject);
  });

  await new Promise((resolve) => setTimeout(resolve, 1500));
  socket.destroy();
  return frames;
}

function clientFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i % 4];
  const header = Buffer.alloc(2);
  header[0] = 0x81; // FIN + text
  if (payload.length < 126) {
    header[1] = 0x80 | payload.length;
    return Buffer.concat([header, mask, masked]);
  }
  header[1] = 0x80 | 126;
  const length = Buffer.alloc(2);
  length.writeUInt16BE(payload.length);
  return Buffer.concat([header, length, mask, masked]);
}

try {
  await main();
} catch (error) {
  console.error(`\n[smoke] FAILED: ${error.message}`);
  console.error(serverLog);
  process.exitCode = 1;
} finally {
  child.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 500));
  if (!child.killed) child.kill('SIGKILL');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
