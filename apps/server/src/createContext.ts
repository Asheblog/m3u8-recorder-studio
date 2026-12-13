import fs from 'node:fs';

import type { Env } from './config/env.js';
import { closeDatabase, initDatabase, openDatabase, type DbHandle } from './db/client.js';
import { RecorderManager } from './engine/recorderManager.js';
import { AuditService } from './services/audit.js';
import { bootstrapFirstRun } from './services/bootstrap.js';
import { ScheduleManager } from './services/scheduler.js';
import { SettingsService } from './services/settings.js';
import { IptvHealthChecker } from './services/iptvHealthChecker.js';
import { StorageService } from './services/storage.js';
import { TicketService } from './services/tickets.js';
import { resolveExecutableOnPath } from './lib/executable.js';
import { TokenService } from './security/jwt.js';
import { buildRbac } from './security/rbac.js';
import { SsrfProxy } from './security/ssrfProxy.js';
import { WsHub } from './ws/hub.js';
import type { AppContext } from './context.js';

/**
 * Wiring for a full application context.
 *
 * `createContext` is separated from `buildApp` so integration tests can construct
 * a context against a temp directory + a fake recorder command, then call
 * `app.inject()` without ever binding a port. Several contexts may coexist in one
 * process (each owning its own SQLite handle); the process-wide singleton is only
 * used by the real entry point.
 */

export const APP_VERSION = '0.1.0';

export interface CreateContextOptions {
  readonly env: Env;
  readonly log?: (message: string) => void;
  /** Reuse an already-open handle (tests). Otherwise a dedicated one is created. */
  readonly dbh?: DbHandle;
  /** Skip first-run provisioning (tests that seed their own data). */
  readonly skipBootstrap?: boolean;
  /** Skip boot reconciliation of stale tasks (tests). */
  readonly skipReconcile?: boolean;
  /** Override the global concurrency limit. */
  readonly globalConcurrency?: number;
  /** Use the process-wide DB singleton instead of a dedicated handle. */
  readonly useProcessSingleton?: boolean;
  /**
   * Force the recording-egress SSRF proxy on or off.
   *
   * Always on in production. Tests may turn it off when they assert on an exact
   * argv array; when off the child process still gets `HTTP_PROXY` only if a proxy
   * exists, so nothing silently bypasses a *running* filter.
   */
  readonly ssrfProxy?: boolean;
}

export interface CreatedContext {
  readonly ctx: AppContext;
  /** True when this call created (and therefore owns) the DB handle. */
  readonly ownsDb: boolean;
  /** Close the DB handle if this context owns it. */
  close(): void;
  /** Stop the egress proxy (idempotent; also called by `close`). */
  closeSsrfProxy(): Promise<void>;
  /** Stop the background schedule loop (idempotent). */
  stopScheduler(): void;
  /** Abort any in-flight IPTV availability sweep (idempotent). */
  stopHealthChecker(): void;
}

export async function createContext(options: CreateContextOptions): Promise<CreatedContext> {
  const log = options.log ?? (() => {});

  let dbh = options.dbh;
  let ownsDb = false;
  let closeDb = (): void => {};

  if (!dbh) {
    if (options.env.databaseFile !== ':memory:') {
      fs.mkdirSync(options.env.dataDir, { recursive: true });
    }
    if (options.useProcessSingleton === true) {
      dbh = initDatabase(options.env, log);
      ownsDb = true;
      closeDb = closeDatabase;
    } else {
      const handle = openDatabase({ file: options.env.databaseFile, log });
      dbh = handle;
      ownsDb = true;
      closeDb = () => handle.close();
    }
  }
  const handle = dbh;

  const settings = new SettingsService(handle);
  settings.ensureRow();

  const storage = new StorageService({
    downloadsDir: options.env.downloadsDir,
    tempDir: options.env.tempDir,
    dataDir: options.env.dataDir,
  });
  storage.ensureBaseDirs();

  const audit = new AuditService(handle);
  const tickets = new TicketService(handle);
  const tokens = new TokenService({
    secret: options.env.jwtSecret,
    accessTtlSeconds: options.env.accessTokenTtlSeconds,
    refreshTtlSeconds: options.env.refreshTokenTtlSeconds,
  });

  if (options.skipBootstrap !== true) {
    await bootstrapFirstRun(handle, options.env, settings, log);
  }

  const globalConcurrency =
    options.globalConcurrency ??
    Math.max(2, Math.min(32, Number(process.env.MAX_CONCURRENT_TASKS ?? 4) || 4));

  // ---- egress filter for the recording child processes --------------------
  // Started before the recorder so every `spawn` can be proxied from the very
  // first task. A failure to bind is fatal in production (recordings must never
  // run without the filter) but degrades to a loud log line in dev/test.
  let ssrfProxy: SsrfProxy | null = null;
  if (options.ssrfProxy !== false) {
    try {
      ssrfProxy = await SsrfProxy.start({
        // Re-read on every request so an admin toggle applies without a restart.
        isPrivateAllowed: () => settings.get().iptvAllowPrivateProxy === true,
        log,
      });
    } catch (error) {
      const message =
        `[security] failed to start the recording egress proxy: ${(error as Error).message}. ` +
        'Recording child processes cannot be network-isolated; API-level SSRF checks still apply.';
      if (options.env.isProduction) throw new Error(message);
      log(message);
      ssrfProxy = null;
    }
  }
  const closeSsrfProxy = async (): Promise<void> => {
    const proxy = ssrfProxy;
    ssrfProxy = null;
    if (proxy) await proxy.close();
  };

  // The hub is created first so the recorder can push frames through it; the hub
  // only ever reads log snapshots lazily (after this function returns), which is
  // why the forward reference below is safe. `late` keeps that ordering explicit
  // without a mutable `let`.
  const late: { recorder?: RecorderManager } = {};
  const hub = new WsHub({
    dbh: handle,
    tokens,
    getLogSnapshot: (taskId: string) => late.recorder?.getLogSnapshot(taskId) ?? [],
    log,
  });

  // Resolve the configured binaries to absolute paths before the recorder can
  // spawn anything: `N_m3u8DL-RE` checks `--ffmpeg-binary-path` with `File.Exists`
  // and ignores `PATH`, so a bare `ffmpeg` would abort every MP4/MKV recording.
  const recorderBin = resolveExecutableOnPath(options.env.recorderBin);
  const ffmpegBin = resolveExecutableOnPath(options.env.ffmpegBin);

  const recorder = new RecorderManager({
    dbh: handle,
    storage,
    settings,
    audit,
    hub,
    recorderBin,
    recorderArgs: options.env.recorderArgs,
    ffmpegBin,
    globalConcurrency,
    // Every recording child (and its ffmpeg grandchild) is forced through this
    // loopback proxy, which re-validates each host at connect time.
    egressProxyUrl: ssrfProxy?.url ?? null,
    log,
  });
  late.recorder = recorder;

  const rbac = buildRbac({
    dbh: handle,
    tokens,
    defaultMaxConcurrentTasks: () => settings.get().defaultMaxConcurrentTasks,
  });

  const ctx: AppContext = {
    env: options.env,
    dbh: handle,
    tokens,
    settings,
    storage,
    audit,
    tickets,
    recorder,
    scheduler: new ScheduleManager({ dbh: handle, recorder, settings, audit, log }),
    iptvHealthChecker: new IptvHealthChecker({ dbh: handle, settings, log }),
    ssrfProxy,
    hub,
    log,
    version: APP_VERSION,
    rbacLoadUser: rbac.loadUserById,
  };

  if (options.skipReconcile !== true) {
    await recorder.reconcileOnBoot();
  }

  return { ctx, ownsDb, close: closeDb, closeSsrfProxy, stopScheduler: () => ctx.scheduler.stop(), stopHealthChecker: () => ctx.iptvHealthChecker.stopAll() };
}

/** Close everything owned by a context (idempotent). */
export function disposeContext(owned: { close: () => void }): void {
  try {
    owned.close();
  } catch {
    /* already closed */
  }
}

/**
 * Full teardown: stop the egress proxy first (so no in-flight child request can
 * outlive the server) and then release the DB handle.
 */
export async function disposeContextAsync(owned: {
  close: () => void;
  closeSsrfProxy?: () => Promise<void>;
  stopScheduler?: () => void;
  stopHealthChecker?: () => void;
}): Promise<void> {
  try {
    owned.stopScheduler?.();
  } catch {
    /* best effort during shutdown */
  }
  try {
    owned.stopHealthChecker?.();
  } catch {
    /* best effort during shutdown */
  }
  try {
    await owned.closeSsrfProxy?.();
  } catch {
    /* the proxy is best-effort during shutdown */
  }
  disposeContext(owned);
}

/** Convenience: open a throwaway DB handle (integration tests). */
export function openTestDatabase(file: string, log?: (message: string) => void): DbHandle {
  return openDatabase({ file, log });
}
