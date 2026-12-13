import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/app.js';
import { createContext, disposeContext, type CreatedContext } from '../../src/createContext.js';
import { loadEnv } from '../../src/config/env.js';

/**
 * Integration test harness.
 *
 * Each test file gets its own temp root (data / downloads / temp / a fake recorder
 * binary), so tests are hermetic and can run in parallel processes.
 */

export interface TestHarness {
  readonly app: FastifyInstance;
  readonly owned: CreatedContext;
  readonly root: string;
  readonly downloadsDir: string;
  readonly tempDir: string;
  readonly recorderBin: string;
  readonly adminUsername: string;
  readonly adminPassword: string;
  /** Graceful shutdown (kills recorders, closes the DB, removes the temp root). */
  close(): Promise<void>;
  /** Simulate a hard crash: kill recorders with SIGKILL and drop the DB handle. */
  crash(): void;
}

/** A recorder stand-in that writes a small output file and prints plausible logs. */
const FAKE_RECORDER_SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('N_m3u8DL-RE v0.6.0-beta (fake)');
  process.exit(0);
}
const valueOf = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
};
const saveDir = valueOf('--save-dir');
const saveName = valueOf('--save-name') || 'out';
console.log('INFO: fetching playlist ' + args[0]);
console.log('Vid 1280x720 | 1.0MB / 4.0MB (25.0%) 1.0MB/s');
setTimeout(() => {
  try {
    fs.mkdirSync(saveDir, { recursive: true });
    const target = path.join(saveDir, saveName + '.mp4');
    fs.writeFileSync(target, Buffer.alloc(2048, 7));
    console.log('12:34:56.789 WARN : Muxing to ' + target);
    console.log('Vid 1280x720 | 4.0MB / 4.0MB (100.0%) 1.0MB/s');
    console.log('INFO: done');
    process.exit(0);
  } catch (error) {
    console.error('ERROR: fake recorder failed: ' + error.message);
    process.exit(1);
  }
}, 120);
`;

/**
 * A recorder stand-in that behaves like a real downloader with respect to the
 * egress filter: it reads its configured proxy (`--custom-proxy` and `HTTP_PROXY`)
 * and then tries to reach **private** targets through it.
 *
 * The point is to prove the layer-2 guarantee end to end: whatever the child does
 * with the URL it was given (segments, keys, redirects — modelled here by a private
 * literal and a metadata address), the filter refuses at connect time.
 */
const SSRF_PROBE_RECORDER_SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('N_m3u8DL-RE v0.6.0-beta (ssrf probe)');
  process.exit(0);
}
const valueOf = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
};
const saveDir = valueOf('--save-dir');
const saveName = valueOf('--save-name') || 'out';
const customProxy = valueOf('--custom-proxy');
const httpProxy = process.env.HTTP_PROXY;
const httpsProxy = process.env.HTTPS_PROXY;
const noProxy = process.env.NO_PROXY;

const line = (text) => console.log('SSRF_PROBE ' + text);

line('custom-proxy=' + String(customProxy));
line('http-proxy=' + String(httpProxy));
line('https-proxy=' + String(httpsProxy));
line('no-proxy=' + JSON.stringify(noProxy === undefined ? null : noProxy));

function parseProxy(url) {
  const parsed = new URL(url);
  return { host: parsed.hostname, port: Number(parsed.port || 80) };
}

/** Speak HTTP/1.1 to the proxy so the raw status line and headers are visible. */
function rawRequest(proxy, requestText) {
  return new Promise((resolve) => {
    let data = '';
    const socket = net.connect(proxy.port, proxy.host);
    const finish = () => {
      socket.destroy();
      const statusMatch = /^HTTP\\/1\\.1 (\\d{3})/.exec(data);
      resolve({ status: statusMatch ? Number(statusMatch[1]) : 0, raw: data });
    };
    socket.setTimeout(5000, finish);
    socket.on('connect', () => socket.write(requestText));
    socket.on('data', (chunk) => { data += chunk.toString('utf8'); });
    socket.on('end', finish);
    socket.on('error', finish);
  });
}

(async () => {
  const proxyUrl = customProxy || httpProxy;
  if (!proxyUrl) {
    line('result=NO_PROXY_CONFIGURED');
    process.exit(0);
  }
  const proxy = parseProxy(proxyUrl);

  // 1. plain HTTP forward request to a private (loopback) target.
  const loopback = await rawRequest(
    proxy,
    'GET http://127.0.0.1:9999/segment.ts HTTP/1.1\\r\\n' +
      'Host: 127.0.0.1:9999\\r\\nConnection: close\\r\\n\\r\\n',
  );
  line(
    'http-loopback status=' + loopback.status +
      ' blocked=' + (/x-streamforge-ssrf-blocked: *1/i.test(loopback.raw) ? '1' : '0'),
  );

  // 2. plain HTTP forward request to the cloud metadata service.
  const metadata = await rawRequest(
    proxy,
    'GET http://169.254.169.254/latest/meta-data/ HTTP/1.1\\r\\n' +
      'Host: 169.254.169.254\\r\\nConnection: close\\r\\n\\r\\n',
  );
  line(
    'http-metadata status=' + metadata.status +
      ' blocked=' + (/x-streamforge-ssrf-blocked: *1/i.test(metadata.raw) ? '1' : '0'),
  );

  // 3. CONNECT tunnel to the metadata service (what the TLS path would do).
  const tunnel = await rawRequest(
    proxy,
    'CONNECT 169.254.169.254:443 HTTP/1.1\\r\\nHost: 169.254.169.254:443\\r\\n\\r\\n',
  );
  line(
    'connect-metadata status=' + tunnel.status +
      ' blocked=' + (/x-streamforge-ssrf-blocked: *1/i.test(tunnel.raw) ? '1' : '0'),
  );

  // 4. CONNECT tunnel to a loopback port.
  const connectLoopback = await rawRequest(
    proxy,
    'CONNECT 127.0.0.1:9999 HTTP/1.1\\r\\nHost: 127.0.0.1:9999\\r\\n\\r\\n',
  );
  line(
    'connect-loopback status=' + connectLoopback.status +
      ' blocked=' + (/x-streamforge-ssrf-blocked: *1/i.test(connectLoopback.raw) ? '1' : '0'),
  );

  try {
    fs.mkdirSync(saveDir, { recursive: true });
    fs.writeFileSync(path.join(saveDir, saveName + '.mp4'), Buffer.alloc(1024, 5));
    line('result=DONE');
    process.exit(0);
  } catch (error) {
    console.error('ERROR: ssrf probe recorder failed: ' + error.message);
    process.exit(1);
  }
})();
`;

/**
 * A recorder stand-in that reproduces the *exact* production line gluing.
 *
 * `N_m3u8DL-RE` (Spectre.Console) writes its `HH:MM:SS.mmm LEVEL :` sentences and its
 * live progress frames into the same physical line with no separator, which made a
 * strict `^...$` live-detection regex impossible to match. Captured verbatim from a
 * real container recording an IPTV channel.
 */
const GLUED_LIVE_RECORDER_SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('N_m3u8DL-RE v0.6.0-beta (glued fake)');
  process.exit(0);
}
const valueOf = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
};
const saveDir = valueOf('--save-dir');
const saveName = valueOf('--save-name') || 'out';
console.log(
  '13:01:36.153 INFO : Vid Kbps | 20 Segments | ~01m20s' +
  '13:01:36.153 WARN : Live stream found' +
  '13:01:36.154 INFO : Selected streams:',
);
console.log(
  '13:01:36.154 WARN : set refresh interval to 28 seconds' +
  'Vid Kbps 00m00s/01m00s 0/15 Recording   0% -',
);
setInterval(() => {
  try {
    fs.mkdirSync(saveDir, { recursive: true });
    fs.writeFileSync(path.join(saveDir, saveName + '.mp4'), Buffer.alloc(4096, 3));
    console.log('Vid Kbps 00m00s/01m00s 1/15 Recording   6% 175.37KBps');
  } catch (error) {
    console.error('ERROR: glued fake recorder failed: ' + error.message);
  }
}, 200);
`;

/** A recorder stand-in that hangs, so the stop path can be exercised. */
const HANGING_RECORDER_SCRIPT = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('N_m3u8DL-RE v0.6.0-beta (hanging fake)');
  process.exit(0);
}
console.log('INFO: downloading forever');
const live = args[0].endsWith('/live-stream.m3u8');
if (live) console.log('12:34:56.789 WARN : Live stream found');
const frame = live ? 'Vid 1280x720 | 1.0MB / 1.0MB (100.0%) 0.5MB/s'
  : 'Vid 1280x720 | 1.0MB / 9.9MB (10.0%) 0.5MB/s';
setInterval(() => console.log(frame),
  200);
`;

function writeExecutable(file: string, content: string): void {
  fs.writeFileSync(file, content, { mode: 0o755 });
  try {
    fs.chmodSync(file, 0o755);
  } catch {
    /* Windows ignores the mode */
  }
}

export interface HarnessOptions {
  /** Use the hanging recorder to test cancellation. */
  readonly hangingRecorder?: boolean;
  /**
   * Use a recorder that emits the production glued log format and keeps writing a
   * playable file, so live detection plus "manual stop keeps the recording" can be
   * asserted end to end.
   */
  readonly gluedLiveRecorder?: boolean;
  /**
   * Use the SSRF-probe recorder: it reads `--custom-proxy`/`HTTP_PROXY` and tries
   * to reach private + metadata targets through the egress filter.
   */
  readonly ssrfProbeRecorder?: boolean;
  /** Override env values forwarded to `loadEnv`. */
  readonly env?: Record<string, string | undefined>;
  readonly globalConcurrency?: number;
  /** Reopen an existing root instead of creating a new one (restart simulation). */
  readonly reuseRoot?: string;
  /** Do not delete the root directory on `close()` (restart simulation). */
  readonly keepRootOnClose?: boolean;
  /**
   * Start the recording-egress SSRF proxy (default `true`).
   *
   * The filter is on in every harness by default so tests exercise the production
   * wiring; set it to `false` only to inspect an un-proxied argv array.
   */
  readonly ssrfProxy?: boolean;
}

export async function createHarness(options: HarnessOptions = {}): Promise<TestHarness> {
  const root =
    options.reuseRoot !== undefined && options.reuseRoot.length > 0
      ? options.reuseRoot
      : fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-server-test-'));
  const dataDir = path.join(root, 'data');
  const downloadsDir = path.join(root, 'downloads');
  const tempDir = path.join(root, 'temp');
  const binDir = path.join(root, 'bin');
  for (const dir of [dataDir, downloadsDir, tempDir, binDir]) fs.mkdirSync(dir, { recursive: true });

  const recorderBin = path.join(binDir, 'fake-recorder');
  writeExecutable(
    recorderBin,
    options.ssrfProbeRecorder === true
      ? SSRF_PROBE_RECORDER_SCRIPT
      : options.gluedLiveRecorder === true
        ? GLUED_LIVE_RECORDER_SCRIPT
        : options.hangingRecorder === true
          ? HANGING_RECORDER_SCRIPT
          : FAKE_RECORDER_SCRIPT,
  );

  // A fake ffmpeg that only answers `-version`.
  const ffmpegBin = path.join(binDir, 'fake-ffmpeg');
  writeExecutable(
    ffmpegBin,
    `#!/usr/bin/env node
if (process.argv.includes('-version')) { console.log('ffmpeg version 7.0.2-fake'); process.exit(0); }
process.exit(0);
`,
  );

  // Windows cannot execute a shebang script directly, so the configured "binary"
  // is `node <script>` there (which is exactly the multi-token RECORDER_BIN form
  // the production config supports).
  const isWindows = process.platform === 'win32';
  const recorderCommand = isWindows ? `"${process.execPath}" "${recorderBin}"` : recorderBin;
  const ffmpegCommand = isWindows ? `"${process.execPath}" "${ffmpegBin}"` : ffmpegBin;

  const env = loadEnv({
    NODE_ENV: 'test',
    PORT: '0',
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    DOWNLOADS_DIR: downloadsDir,
    TEMP_DIR: tempDir,
    JWT_SECRET: 'a'.repeat(64),
    INITIAL_ADMIN_USERNAME: 'admin',
    INITIAL_ADMIN_PASSWORD: 'AdminPassword123!',
    RECORDER_BIN: recorderCommand,
    FFMPEG_BIN: ffmpegCommand,
    LOG_LEVEL: 'silent',
    ...options.env,
  });

  const owned = await createContext({
    env,
    log: () => {},
    globalConcurrency: options.globalConcurrency ?? 2,
    ssrfProxy: options.ssrfProxy,
  });

  const app = await buildApp(owned.ctx);
  await app.ready();

  return {
    app,
    owned,
    root,
    downloadsDir,
    tempDir,
    recorderBin,
    adminUsername: env.initialAdminUsername,
    adminPassword: env.initialAdminPassword ?? '',
    async close(): Promise<void> {
      try {
        await app.close();
      } finally {
        disposeContext(owned);
        // `app.close()` already stopped the proxy via the `onClose` hook; this is
        // the idempotent second pass for harnesses whose app was never built.
        await owned.closeSsrfProxy().catch(() => undefined);
        if (options.keepRootOnClose !== true) {
          fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
      }
    },
    crash(): void {
      // Kill the recorder processes outright and drop the DB handle without ever
      // running the graceful `onClose` hook, so the `running` rows survive.
      for (const entry of owned.ctx.recorder.getRunningSnapshot()) {
        try {
          process.kill(entry.pid ?? 0, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
      // Stop the manager from reacting to the `close` events of the processes we
      // just killed: it must not touch the DB handle we are about to drop.
      owned.ctx.recorder.dispose();
      disposeContext(owned);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* HTTP helpers                                                               */
/* -------------------------------------------------------------------------- */

export interface LoginResult {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly userId: string;
}

export async function login(
  app: FastifyInstance,
  username: string,
  password: string,
): Promise<LoginResult> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username, password },
  });
  if (response.statusCode !== 200) {
    throw new Error(`login failed (${response.statusCode}): ${response.body}`);
  }
  const body = response.json<{
    accessToken: string;
    refreshToken: string;
    user: { id: string };
  }>();
  return { accessToken: body.accessToken, refreshToken: body.refreshToken, userId: body.user.id };
}

export function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

/** Create an approved non-admin user through the admin API and log it in. */
export async function createUserAndLogin(
  app: FastifyInstance,
  adminToken: string,
  username: string,
  password = 'UserPassword123!',
): Promise<LoginResult> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/users',
    headers: auth(adminToken),
    payload: { username, password, role: 'user', status: 'approved' },
  });
  if (created.statusCode !== 201) {
    throw new Error(`user creation failed (${created.statusCode}): ${created.body}`);
  }
  return login(app, username, password);
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((resolve) => {
      setTimeout(resolve, intervalMs);
    });
  }
}
