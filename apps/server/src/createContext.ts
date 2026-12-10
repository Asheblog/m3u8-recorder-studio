import fs from 'node:fs';

import type { Env } from './config/env.js';
import { closeDatabase, initDatabase, openDatabase, type DbHandle } from './db/client.js';
import { RecorderManager } from './engine/recorderManager.js';
import { AuditService } from './services/audit.js';
import { bootstrapFirstRun } from './services/bootstrap.js';
import { SettingsService } from './services/settings.js';
import { StorageService } from './services/storage.js';
import { TicketService } from './services/tickets.js';
import { TokenService } from './security/jwt.js';
import { buildRbac } from './security/rbac.js';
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
}

export interface CreatedContext {
  readonly ctx: AppContext;
  /** True when this call created (and therefore owns) the DB handle. */
  readonly ownsDb: boolean;
  /** Close the DB handle if this context owns it. */
  close(): void;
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

  const recorder = new RecorderManager({
    dbh: handle,
    storage,
    settings,
    audit,
    hub,
    recorderBin: options.env.recorderBin,
    recorderArgs: options.env.recorderArgs,
    ffmpegBin: options.env.ffmpegBin,
    globalConcurrency,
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
    hub,
    log,
    version: APP_VERSION,
    rbacLoadUser: rbac.loadUserById,
  };

  if (options.skipReconcile !== true) {
    await recorder.reconcileOnBoot();
  }

  return { ctx, ownsDb, close: closeDb };
}

/** Close everything owned by a context (idempotent). */
export function disposeContext(owned: { close: () => void }): void {
  try {
    owned.close();
  } catch {
    /* already closed */
  }
}

/** Convenience: open a throwaway DB handle (integration tests). */
export function openTestDatabase(file: string, log?: (message: string) => void): DbHandle {
  return openDatabase({ file, log });
}
