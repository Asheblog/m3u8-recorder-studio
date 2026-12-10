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
    console.log('INFO: muxing with ffmpeg started');
    console.log('Vid 1280x720 | 4.0MB / 4.0MB (100.0%) 1.0MB/s');
    console.log('INFO: done');
    process.exit(0);
  } catch (error) {
    console.error('ERROR: fake recorder failed: ' + error.message);
    process.exit(1);
  }
}, 120);
`;

/** A recorder stand-in that hangs, so the stop path can be exercised. */
const HANGING_RECORDER_SCRIPT = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('N_m3u8DL-RE v0.6.0-beta (hanging fake)');
  process.exit(0);
}
console.log('INFO: downloading forever');
setInterval(() => console.log('Vid 1280x720 | 1.0MB / 9.9MB (10.0%) 0.5MB/s'),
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
  /** Override env values forwarded to `loadEnv`. */
  readonly env?: Record<string, string | undefined>;
  readonly globalConcurrency?: number;
  /** Reopen an existing root instead of creating a new one (restart simulation). */
  readonly reuseRoot?: string;
  /** Do not delete the root directory on `close()` (restart simulation). */
  readonly keepRootOnClose?: boolean;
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
    options.hangingRecorder === true ? HANGING_RECORDER_SCRIPT : FAKE_RECORDER_SCRIPT,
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
