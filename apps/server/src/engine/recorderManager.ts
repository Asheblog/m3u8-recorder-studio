import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';

import { and, eq, inArray, sql } from 'drizzle-orm';
import type { RecordingOptions, TaskRecord, TaskStatus } from '@m3u8-studio/shared';
import { formatBytes } from '@m3u8-studio/shared';

import type { DbHandle } from '../db/client.js';
import { mediaFiles, scheduledRecordings, tasks } from '../db/schema.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { buildRecorderArgs, formatCommandForLog } from './argsBuilder.js';
import { probeHlsVariants, selectVariantForPolicy } from '../services/hlsProbe.js';
import { killProcessTree, spawnOptionsFor, type KillResult } from './processKiller.js';
import { LogRingBuffer } from './ringBuffer.js';
import { assertEgressAllowed } from '../security/egressGuard.js';
import { SsrfError } from '../security/ssrf.js';
import type { SettingsService } from '../services/settings.js';
import type { StorageService } from '../services/storage.js';
import { mimeTypeFor } from '../services/storage.js';
import type { AuditService } from '../services/audit.js';
import type { WsHub } from '../ws/hub.js';
import { toTaskRecord } from '../services/mappers.js';
import { toIso } from '../lib/time.js';

/**
 * The recording scheduler / process supervisor.
 *
 * Responsibilities:
 * - **Concurrency**: per-user limit (from the user's group) *and* a global limit,
 *   enforced against reality (rows in `running`/`muxing`), not a counter that can
 *   drift. Over-limit creations land in `queued` and are picked up when a slot frees.
 * - **Storage quota**: real `du` over the user's finished + temp trees, compared with
 *   the effective quota, before a task is allowed to start.
 * - **Lifecycle**: `spawn` -> `running` -> `muxing` (heuristic on log output) ->
 *   `completed`/`failed`; `close` (not `exit`) is awaited so stdout is drained,
 *   then the output file is probed and a `media_files` row is written.
 * - **Crash reconciliation**: `reconcileOnBoot()` marks leftovers `failed` and
 *   re-queues/parks them, then kicks the scheduler.
 * - **Shutdown**: every live process tree is killed (POSIX group SIGTERM->SIGKILL,
 *   Windows `taskkill /t /f`).
 */

type StopReason = 'user' | 'admin' | 'shutdown' | 'delete';

interface RunningTask {
  readonly taskId: string;
  readonly userId: string;
  readonly child: ChildProcess;
  readonly logs: LogRingBuffer;
  startedAt: number;
  status: TaskStatus;
  lastEmittedLineCount: number;
  sizePollTimer: NodeJS.Timeout | null;
  readonly liveMerge: boolean;
  /** First live-stream notice for this attempt, not process startup. */
  liveStartedAt: number | null;
  /** Cap for a limited live recording, in seconds; `null` = unlimited. */
  readonly liveLimitSeconds: number | null;
  readonly closed: Promise<void>;
  closing: boolean;
  stopReason: StopReason | null;
  kill: Promise<KillResult> | null;
}

export interface RecorderManagerDeps {
  readonly dbh: DbHandle;
  readonly storage: StorageService;
  readonly settings: SettingsService;
  readonly audit: AuditService;
  readonly hub: WsHub | null;
  readonly recorderBin: string;
  /** Leading args baked into `RECORDER_BIN` (e.g. a node wrapper script). */
  readonly recorderArgs?: readonly string[];
  readonly ffmpegBin: string;
  /** Global concurrent recording limit. */
  readonly globalConcurrency: number;
  /** Grace period between SIGTERM and SIGKILL, ms. */
  readonly killGracePeriodMs?: number;
  /**
   * Loopback URL of the SSRF egress filter every child process must use, e.g.
   * `http://127.0.0.1:54321`.
   *
   * When present it is passed as `--custom-proxy` *and* exported as
   * `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` (upper- and lowercase) with
   * `NO_PROXY`/`no_proxy` emptied, so `N_m3u8DL-RE` **and** the `ffmpeg` it spawns
   * cannot reach any host the filter would refuse — including redirect targets and
   * individual segments the server never sees.
   */
  readonly egressProxyUrl?: string | null;
  readonly log?: (message: string) => void;
}

export interface CreateTaskInput {
  readonly userId: string;
  readonly url: string;
  readonly title?: string | null;
  readonly groupId?: string | null;
  readonly presetId?: string | null;
  readonly priority?: number;
  readonly autoStart?: boolean;
  readonly options?: RecordingOptions;
}

export type EnqueueOutcome = 'started' | 'queued';

const LOG_BUFFER_CAPACITY = 1000;
const SIZE_POLL_INTERVAL_MS = 2000;
const MAX_TASKS_PER_SCHEDULE_PASS = 8;

/** `1.2MB/s`, `800KBps`, `3MBps` — the recorder writes both spellings. */
const SPEED_RE = /(\d+(?:\.\d+)?)\s*([KMGT]?i?B)(?:\/s|ps)\b/i;
/** `12.3MB / 45.6MB` — transferred / total for a finite (VOD) download. */
const TRANSFER_RE = /(\d+(?:\.\d+)?)\s*([KMGT]?i?B)\s*\/\s*(\d+(?:\.\d+)?)\s*([KMGT]?i?B)/i;
/**
 * Only an explicit remux/merge notice means the task really is muxing. The
 * earlier, looser test matched the start banner (`ffmpeg` appears in the
 * command echo) and marked every task as muxing immediately.
 */
const MERGE_START_RE = /^\d{2}:\d{2}:\d{2}\.\d{3}\s+WARN\s*:\s+Muxing to\s/;
const LIVE_START_RE = /^\s*\d{2}:\d{2}:\d{2}\.\d{3}\s+WARN\s*:\s+(?:Live stream found|set refresh interval to \d+ seconds)$/;
/** Minimum speed delta worth a websocket frame (~256 KiB/s). */
const SPEED_EMIT_STEP_BYTES = 256 * 1024;

export class RecorderManager {
  private readonly running = new Map<string, RunningTask>();
  private readonly logs = new Map<string, LogRingBuffer>();
  private readonly deps: RecorderManagerDeps;
  private scheduling = false;
  private shuttingDown = false;
  /** Set by `dispose()`; every DB-touching callback becomes a no-op afterwards. */
  private disposed = false;
  private scheduleTimer: NodeJS.Timeout | null = null;

  constructor(deps: RecorderManagerDeps) {
    this.deps = deps;
  }

  private get dbh(): DbHandle {
    return this.deps.dbh;
  }

  private log(message: string): void {
    this.deps.log?.(message);
  }

  /* ---------------------------------------------------------------------- */
  /* Log access                                                             */
  /* ---------------------------------------------------------------------- */

  /** Get (or lazily create) the ring buffer for a task. */
  logsFor(taskId: string): LogRingBuffer {
    let buffer = this.logs.get(taskId);
    if (!buffer) {
      buffer = new LogRingBuffer({ capacity: LOG_BUFFER_CAPACITY });
      this.logs.set(taskId, buffer);
    }
    return buffer;
  }

  /** Newest `limit` log lines for a task (used by `GET /api/tasks/:id/logs`). */
  getLogLines(taskId: string, limit = LOG_BUFFER_CAPACITY): string[] {
    return this.logsFor(taskId).last(Math.min(LOG_BUFFER_CAPACITY, Math.max(1, limit)));
  }

  getLogSnapshot(taskId: string): string[] {
    return this.logsFor(taskId).toArray();
  }

  /** Drop the in-memory log buffer (task deleted). */
  forgetLogs(taskId: string): void {
    this.logs.delete(taskId);
  }

  isRunning(taskId: string): boolean {
    return this.running.has(taskId);
  }

  /** Ids of every task that currently owns a live process. */
  activeTaskIds(): string[] {
    return [...this.running.keys()];
  }

  getRunningSnapshot(): Array<{ taskId: string; userId: string; pid: number | null; startedAt: number }> {
    return [...this.running.values()].map((entry) => ({
      taskId: entry.taskId,
      userId: entry.userId,
      pid: entry.child.pid ?? null,
      startedAt: entry.startedAt,
    }));
  }

  /* ---------------------------------------------------------------------- */
  /* Task creation                                                          */
  /* ---------------------------------------------------------------------- */

  /** Persist a task row and try to start it immediately. */
  enqueue(input: CreateTaskInput): { task: TaskRecord; outcome: EnqueueOutcome } {
    const taskId = newId();
    const options = input.options ?? {};
    const muxFormat = options.muxFormat ?? 'mp4';
    const createdAt = nowIso();

    this.dbh.db
      .insert(tasks)
      .values({
        id: taskId,
        userId: input.userId,
        groupId: input.groupId ?? null,
        url: input.url,
        title: input.title ?? null,
        status: 'queued',
        progress: 0,
        downloadedBytes: 0,
        muxFormat,
        optionsJson: JSON.stringify(options),
        presetId: input.presetId ?? null,
        priority: input.priority ?? 50,
        createdAt,
        updatedAt: createdAt,
      })
      .run();

    const row = this.requireTaskRow(taskId);
    const record = toTaskRecord(row);

    if (input.autoStart !== false) {
      this.schedule();
      const current = this.requireTaskRow(taskId);
      return { task: toTaskRecord(current), outcome: this.running.has(taskId) ? 'started' : 'queued' };
    }
    return { task: record, outcome: 'queued' };
  }

  /** Persist many tasks at once (all-or-nothing at the validation layer). */
  enqueueBatch(inputs: readonly CreateTaskInput[]): TaskRecord[] {
    const created: TaskRecord[] = [];
    for (const input of inputs) {
      const { task } = this.enqueue({ ...input, autoStart: false });
      created.push(task);
    }
    this.schedule();
    return created.map((task) => toTaskRecord(this.requireTaskRow(task.id)));
  }

  private requireTaskRow(taskId: string) {
    const row = this.dbh.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) throw new Error(`Task ${taskId} vanished from the database`);
    return row;
  }

  /* ---------------------------------------------------------------------- */
  /* Concurrency & quota                                                    */
  /* ---------------------------------------------------------------------- */

  /** Effective per-user concurrency: group setting, else system default. */
  private perUserLimit(userId: string): number {
    const row = this.dbh.sqlite
      .prepare(
        `SELECT g.max_concurrent_tasks AS groupLimit
           FROM users u
      LEFT JOIN user_groups g ON g.id = u.group_id
          WHERE u.id = ?`,
      )
      .get(userId) as { groupLimit: number | null } | undefined;

    const groupLimit = Number(row?.groupLimit ?? 0);
    if (Number.isFinite(groupLimit) && groupLimit > 0) return Math.min(64, groupLimit);
    return Math.min(64, Math.max(1, this.deps.settings.get().defaultMaxConcurrentTasks));
  }

  /** Number of rows actually in a live state for this user. */
  private liveTaskCountForUser(userId: string): number {
    const row = this.dbh.sqlite
      .prepare(
        `SELECT COUNT(*) AS count FROM tasks
          WHERE user_id = ? AND status IN ('running','muxing')`,
      )
      .get(userId) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  private liveTaskCountGlobal(): number {
    const row = this.dbh.sqlite
      .prepare(`SELECT COUNT(*) AS count FROM tasks WHERE status IN ('running','muxing')`)
      .get() as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /** Effective storage quota in bytes; `0` = unlimited. */
  effectiveQuotaBytes(userId: string): number {
    const row = this.dbh.sqlite
      .prepare(
        `SELECT u.storage_quota_bytes AS userQuota,
                g.storage_quota_bytes AS groupQuota,
                s.default_storage_quota_bytes AS defaultQuota
           FROM users u
      LEFT JOIN user_groups g ON g.id = u.group_id
      CROSS JOIN (SELECT default_storage_quota_bytes FROM system_settings WHERE id = 'default') s
          WHERE u.id = ?`,
      )
      .get(userId) as
      | { userQuota: number | null; groupQuota: number | null; defaultQuota: number | null }
      | undefined;

    if (!row) return 0;
    const userQuota = Number(row.userQuota ?? 0);
    if (userQuota > 0) return userQuota;
    const groupQuota = Number(row.groupQuota ?? 0);
    if (groupQuota > 0) return groupQuota;
    return Number(row.defaultQuota ?? 0);
  }

  /** Real on-disk usage: finished files (DB) + the user's temp segments. */
  async usageBytes(userId: string): Promise<number> {
    const finished = this.dbh.sqlite
      .prepare(
        `SELECT COALESCE(SUM(size_bytes), 0) AS total
           FROM media_files
          WHERE user_id = ? AND is_deleted = 0`,
      )
      .get(userId) as { total: number } | undefined;

    const temp = await this.deps.storage.directorySize(this.deps.storage.userTempRoot(userId));
    return Number(finished?.total ?? 0) + temp;
  }

  private async hasQuotaFor(userId: string): Promise<boolean> {
    const quota = this.effectiveQuotaBytes(userId);
    if (quota <= 0) return true;
    const used = await this.usageBytes(userId);
    return used < quota;
  }

  /* ---------------------------------------------------------------------- */
  /* Scheduling                                                             */
  /* ---------------------------------------------------------------------- */

  /**
   * Start as many queued tasks as the limits allow.
   *
   * Re-entry safe: a second call while a pass is in flight is a no-op, and the
   * pass is `async` because the quota check hits the filesystem.
   */
  schedule(): void {
    if (this.shuttingDown) return;
    if (this.scheduling) return;
    void this.runSchedulePass();
  }

  private async runSchedulePass(): Promise<void> {
    if (this.scheduling) return;
    this.scheduling = true;
    try {
      let started = 0;
      for (let pass = 0; pass < MAX_TASKS_PER_SCHEDULE_PASS; pass += 1) {
        const globalLive = this.liveTaskCountGlobal();
        if (globalLive >= this.deps.globalConcurrency) break;

        const candidates = this.dbh.db
          .select()
          .from(tasks)
          .where(eq(tasks.status, 'queued'))
          .orderBy(sql`priority ASC`, sql`created_at ASC`)
          .limit(32)
          .all();

        let progressed = false;
        for (const candidate of candidates) {
          const globalNow = this.liveTaskCountGlobal();
          if (globalNow >= this.deps.globalConcurrency) break;

          const userLive = this.liveTaskCountForUser(candidate.userId);
          if (userLive >= this.perUserLimit(candidate.userId)) continue;

          if (!(await this.hasQuotaFor(candidate.userId))) {
            if (this.shuttingDown) return;
            const current = this.dbh.db.select({ status: tasks.status }).from(tasks)
              .where(eq(tasks.id, candidate.id)).get();
            if (current?.status === 'queued') {
              this.failTask(
                candidate.id,
                'QUOTA_EXCEEDED',
                `Storage quota of ${formatBytes(this.effectiveQuotaBytes(candidate.userId))} reached; ` +
                  'delete files or ask an administrator to raise the quota.',
              );
            }
            progressed = true;
            continue;
          }

          const ok = await this.startTask(candidate.id);
          progressed = true;
          if (ok) started += 1;
          // One at a time keeps the global counter honest.
          break;
        }

        if (!progressed) break;
      }
      if (started > 0) this.log(`[recorder] scheduler started ${started} task(s)`);
    } catch (error) {
      this.log(`[recorder] scheduler pass failed: ${(error as Error).message}`);
    } finally {
      this.scheduling = false;
    }
  }

  /** Debounced scheduling kick (used right after a task finishes). */
  private kickScheduleSoon(): void {
    if (this.shuttingDown) return;
    if (this.scheduleTimer) return;
    this.scheduleTimer = setTimeout(() => {
      this.scheduleTimer = null;
      this.schedule();
    }, 150);
    this.scheduleTimer.unref?.();
  }

  /* ---------------------------------------------------------------------- */
  /* Starting / supervising a task                                          */
  /* ---------------------------------------------------------------------- */

  /**
   * Resolve a capped quality policy (`max_1080p` / `max_720p` / `max_480p`) into
   * the concrete variant the recorder should pin.
   *
   * Why this cannot happen up front, at task creation:
   * - the manifest can change between queueing and starting, and
   * - a queued task must not hold a network probe's latency against the caller.
   *
   * A probe failure is deliberately **not** fatal: `probeHlsVariants` already
   * maps transport errors to `unreachable`, and anything it could not read simply
   * leaves the options untouched so the engine's own `--auto-select` runs. The
   * recorder stays the authoritative fetch; probing only ever narrows a choice.
   *
   * @returns the options to build the argv from, or `null` when the task changed
   *          while the probe was in flight (the caller must abort this start).
   */
  private async resolveQualityPolicy(
    taskId: string,
    userId: string,
    url: string,
    options: RecordingOptions,
    rawOptionsJson: string,
  ): Promise<RecordingOptions | null> {
    const policy = options.qualityPolicy;
    if (options.selectedVariant !== undefined) return options;
    if (policy !== 'max_1080p' && policy !== 'max_720p' && policy !== 'max_480p') return options;

    let probe;
    try {
      probe = await probeHlsVariants({
        url,
        allowPrivate: this.deps.settings.get().iptvAllowPrivateProxy === true,
        proxyUrl: options.customProxy ?? null,
        headers: options.headers,
        // A queued task should not wait long for a nicety; the engine still
        // re-fetches the manifest itself when it starts.
        timeoutMs: 2500,
      });
    } catch (error) {
      this.log(`[recorder] task ${taskId} quality probe failed: ${(error as Error).message}`);
      return options;
    }

    if (this.shuttingDown) return null;
    const current = this.dbh.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (
      current?.status !== 'queued' ||
      current.userId !== userId ||
      current.url !== url ||
      current.optionsJson !== rawOptionsJson
    ) {
      return null;
    }

    if (probe.kind !== 'master') return options;
    const variant = selectVariantForPolicy(probe.variants, policy);
    if (variant === null) return options;
    this.log(
      `[recorder] task ${taskId} quality ${policy} -> ${variant.label ?? variant.resolution ?? 'auto'}`,
    );
    return { ...options, selectedVariant: variant };
  }

  private async startTask(taskId: string): Promise<boolean> {
    if (this.shuttingDown) return false;
    const row = this.dbh.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row || row.status !== 'queued') return false;
    if (this.running.has(taskId)) return false;

    const options = this.parseOptions(row.optionsJson);
    let blockedReason: string | undefined;

    // Re-validate immediately before spawn (layer 1, second pass): the task may
    // have been queued while the admin setting was different, or written by an
    // older build/reconciler. `iptvAllowPrivateProxy` is the single switch for
    // "private/LAN recording and proxies are acceptable".
    try {
      await assertEgressAllowed(
        { url: row.url, customProxy: options.customProxy },
        this.deps.settings.get().iptvAllowPrivateProxy === true,
      );
    } catch (error) {
      if (!(error instanceof SsrfError)) throw error;
      blockedReason = error.reason;
    }
    const hasQuota = blockedReason === undefined && await this.hasQuotaFor(row.userId);

    // Apply the preflight result only to the queued task we inspected. It may
    // have been stopped, deleted or edited while quota and DNS I/O were pending.
    if (this.shuttingDown) return false;
    const current = this.dbh.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (
      current?.status !== 'queued' ||
      current.url !== row.url ||
      current.optionsJson !== row.optionsJson ||
      current.title !== row.title
    ) {
      return false;
    }

    if (blockedReason !== undefined) {
      this.failTask(taskId, 'SSRF_BLOCKED', `Blocked target: ${blockedReason}`);
      return false;
    }
    if (!hasQuota) {
      this.failTask(
        taskId,
        'QUOTA_EXCEEDED',
        `Storage quota of ${formatBytes(this.effectiveQuotaBytes(row.userId))} reached; ` +
          'delete files or ask an administrator to raise the quota.',
      );
      return false;
    }
    let args: string[];
    let expectedFileName: string;
    let saveDir: string;
    let tmpDir: string;
    // A capped policy (`max_720p` …) can only become an argv filter once the
    // manifest has been read, so the probe happens here — right before spawn,
    // inside the same "is this task still the one we inspected?" window.
    const resolvedOptions = await this.resolveQualityPolicy(
      taskId,
      row.userId,
      row.url,
      options,
      row.optionsJson,
    );
    if (resolvedOptions === null) return false;
    try {
      saveDir = this.deps.storage.userTaskDownloadDir(row.userId, taskId);
      tmpDir = this.deps.storage.userTaskTempDir(row.userId, taskId);
      const built = buildRecorderArgs({
        url: row.url,
        saveDir,
        tmpDir,
        saveName: options.saveName ?? row.title ?? `recording-${taskId.slice(0, 8)}`,
        options: resolvedOptions,
        ffmpegBin: this.deps.ffmpegBin,
        // Layer 2: the child may only ever talk to the SSRF filter, which is why a
        // user `customProxy` is overridden rather than chained (a chain would let
        // the child reach arbitrary hosts through the user's proxy unvalidated).
        forcedProxyUrl: this.deps.egressProxyUrl ?? null,
      });
      // The argv array is fully built here, before spawn, and never mutated after.
      args = built.args;
      expectedFileName = built.expectedFileName;
    } catch (error) {
      this.failTask(taskId, 'INVALID_ARGUMENTS', (error as Error).message);
      return false;
    }

    const logs = this.logsFor(taskId);
    logs.clear();
    const startedAt = nowIso();

    this.dbh.db
      .update(tasks)
      .set({
        status: 'running',
        isLive: false,
        progress: 0,
        downloadedBytes: 0,
        totalBytes: null,
        errorCode: null,
        errorMessage: null,
        startedAt,
        finishedAt: null,
        fileName: expectedFileName,
        outputPath: null,
        updatedAt: startedAt,
      })
      .where(eq(tasks.id, taskId))
      .run();

    this.emitTaskUpdate(taskId);

    let child: ChildProcess;
    try {
      child = spawn(this.deps.recorderBin, [...(this.deps.recorderArgs ?? []), ...args], {
        ...spawnOptionsFor(),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: this.childEnv(),
      });
    } catch (error) {
      this.failTask(taskId, 'SPAWN_FAILED', (error as Error).message);
      return false;
    }

    // The same close handler owns both natural completion and manual stop.
    const closed = new Promise<void>((resolve) => {
      child.once('close', (code, signal) => {
        resolve(this.handleClose(entry, code, signal, expectedFileName));
      });
    });
    const entry: RunningTask = {
      taskId,
      userId: row.userId,
      child,
      logs,
      startedAt: Date.now(),
      status: 'running',
      lastEmittedLineCount: 0,
      sizePollTimer: null,
      liveMerge: args.includes('--live-real-time-merge'),
      liveStartedAt: null,
      liveLimitSeconds: parseDurationToSeconds(options.liveRecordLimit),
      closed,
      closing: false,
      stopReason: null,
      kill: null,
    };
    this.running.set(taskId, entry);

    if (child.pid !== undefined) {
      this.dbh.db
        .update(tasks)
        .set({ pid: child.pid, updatedAt: nowIso() })
        .where(eq(tasks.id, taskId))
        .run();
    }

    this.log(
      `[recorder] task ${taskId} started (pid ${String(child.pid ?? '?')}, user ${row.userId}): ` +
        formatCommandForLog(this.deps.recorderBin, args),
    );
    logs.appendChunk(`$ ${formatCommandForLog(this.deps.recorderBin, args)}`);
    this.broadcastLogChunk(taskId, logs.last(1));

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.handleOutput(taskId, chunk));
    child.stderr?.on('data', (chunk: string) => this.handleOutput(taskId, chunk));

    // A rejected spawn (ENOENT for a missing binary) surfaces here, not as a throw.
    child.on('error', (error: NodeJS.ErrnoException) => {
      const message =
        error.code === 'ENOENT'
          ? `Recorder binary "${this.deps.recorderBin}" was not found in PATH. ` +
            'Set RECORDER_BIN or install N_m3u8DL-RE.'
          : `Failed to spawn recorder: ${error.message}`;
      logs.appendChunk(message);
      this.broadcastLogChunk(taskId, logs.last(1));
      this.failTask(taskId, 'SPAWN_FAILED', message);
      this.running.delete(taskId);
      this.kickScheduleSoon();
    });

    return true;
  }

  /**
   * Environment for the recorder child process.
   *
   * Security contract:
   * 1. This is an **allow-list** — the server's own environment (JWT secret, DB
   *    path, ...) is never inherited.
   * 2. The proxy variables are *forced* (not merged) whenever the egress filter is
   *    running, and `NO_PROXY` is emptied. A non-empty `NO_PROXY` would let the
   *    child reach, say, `localhost` or the metadata IP directly, bypassing every
   *    check — the exact hole this whole mechanism exists to close.
   * 3. Both the upper- and lowercase spellings are set: .NET / Go tooling reads
   *    uppercase, curl and libav* read lowercase.
   */
  private childEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME ?? process.env.USERPROFILE,
      LANG: process.env.LANG ?? 'C.UTF-8',
      LC_ALL: process.env.LC_ALL ?? 'C.UTF-8',
      TMPDIR: process.env.TMPDIR,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      SystemRoot: process.env.SystemRoot,
      // ffmpeg location hint for N_m3u8DL-RE.
      PATH_EXTRA: process.env.PATH_EXTRA,
      // TLS trust store must still come from the image, not from us.
      SSL_CERT_FILE: process.env.SSL_CERT_FILE,
      SSL_CERT_DIR: process.env.SSL_CERT_DIR,
      NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
    };

    const proxy = this.deps.egressProxyUrl ?? null;
    if (proxy !== null && proxy.length > 0) {
      env.HTTP_PROXY = proxy;
      env.HTTPS_PROXY = proxy;
      env.ALL_PROXY = proxy;
      env.http_proxy = proxy;
      env.https_proxy = proxy;
      env.all_proxy = proxy;
      // Explicitly empty: any value here would punch a hole through the filter.
      env.NO_PROXY = '';
      env.no_proxy = '';
    }

    for (const key of Object.keys(env)) {
      if (env[key] === undefined) delete env[key];
    }
    return env;
  }

  private handleOutput(taskId: string, chunk: string): void {
    const entry = this.running.get(taskId);
    const buffer = entry?.logs ?? this.logsFor(taskId);
    const produced = buffer.appendChunk(chunk);
    if (produced.length > 0) {
      this.broadcastLogChunk(taskId, produced);
      this.trackProgress(taskId, produced);
    }
  }

  /**
   * Parse the recorder's progress output.
   *
   * Three cases have to be told apart, because reporting a live recording as
   * "100% merging" is exactly what made the old progress bar unreadable:
   *
   * - **On-demand (VOD)**: the engine knows the total size, so the reported
   *   percentage is the real download progress.
   * - **Limited live**: no total size exists, so progress is derived from the
   *   elapsed recording time against the configured cap.
   * - **Unlimited live**: there is no meaningful percentage at all; progress is
   *   pinned to 0 and the UI shows elapsed time + live size instead.
   *
   * `muxing` is only entered on an explicit remux/merge message: the previous
   * `/mux|remux|ffmpeg/` test matched the recorder's own start banner and flipped
   * the status to `muxing` within the first second of every recording.
   */
  private trackProgress(taskId: string, lines: readonly string[]): void {
    const entry = this.running.get(taskId);
    if (!entry) return;

    let progress: number | null = null;
    let speed: number | null = null;
    let downloaded: number | null = null;
    let total: number | null = null;
    let sawMuxing = false;
    const liveStartedAt = entry.liveStartedAt === null && lines.some((line) => LIVE_START_RE.test(line)) ? Date.now() : null;
    if (liveStartedAt !== null) entry.liveStartedAt = liveStartedAt;

    for (const line of lines) {
      const percent = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(line);
      if (percent?.[1]) {
        const value = Number.parseFloat(percent[1]);
        if (Number.isFinite(value)) progress = Math.min(100, Math.max(0, value));
      }
      const speedMatch = SPEED_RE.exec(line);
      if (speedMatch?.[1] && speedMatch[2]) {
        speed = Math.round(Number.parseFloat(speedMatch[1]) * unitMultiplier(speedMatch[2]));
      }
      const downloadedMatch = TRANSFER_RE.exec(line);
      if (downloadedMatch) {
        downloaded = Math.round(
          Number.parseFloat(downloadedMatch[1] ?? '0') * unitMultiplier(downloadedMatch[2] ?? 'B'),
        );
        total = Math.round(
          Number.parseFloat(downloadedMatch[3] ?? '0') * unitMultiplier(downloadedMatch[4] ?? 'B'),
        );
      }
      if (MERGE_START_RE.test(line)) sawMuxing = true;
    }

    const patch: Record<string, unknown> = { updatedAt: nowIso() };
    if (speed !== null) patch.speedBytesPerSecond = speed;
    if (entry.liveStartedAt === null) {
      if (downloaded !== null) patch.downloadedBytes = downloaded;
      if (total !== null && total > 0) patch.totalBytes = total;
    } else {
      // Live renderer percentages describe a segment batch, not the recording.
      progress = null;
      if (liveStartedAt !== null) {
        patch.isLive = true;
        patch.downloadedBytes = 0;
        patch.totalBytes = null;
        progress = 0;
        this.startSizePolling(entry, liveStartedAt);
      }
    }
    if (progress !== null) patch.progress = Math.round(progress);

    let nextStatus: TaskStatus | null = null;
    if (sawMuxing && entry.status === 'running') {
      nextStatus = 'muxing';
      entry.status = 'muxing';
      patch.status = 'muxing';
      patch.speedBytesPerSecond = 0;
    }

    if (Object.keys(patch).length > 1 || nextStatus !== null) {
      this.dbh.db.update(tasks).set(patch).where(eq(tasks.id, taskId)).run();
      // Throttle WS task_update frames: only push when the integer percentage,
      // the status or the rounded speed actually changed (the size stream covers
      // fine-grained progress).
      const lastProgress = this.lastEmittedProgress.get(taskId) ?? -1;
      const lastSpeed = this.lastEmittedSpeed.get(taskId) ?? -1;
      const currentProgress = typeof patch.progress === 'number' ? patch.progress : lastProgress;
      const currentSpeed = speed ?? lastSpeed;
      const speedChanged =
        speed !== null && Math.abs(currentSpeed - lastSpeed) >= SPEED_EMIT_STEP_BYTES;
      if (liveStartedAt !== null || nextStatus !== null || currentProgress !== lastProgress || speedChanged) {
        this.lastEmittedProgress.set(taskId, currentProgress);
        if (speed !== null) this.lastEmittedSpeed.set(taskId, speed);
        this.emitTaskUpdate(taskId);
      }
    }
  }

  private readonly lastEmittedProgress = new Map<string, number>();
  private readonly lastEmittedSpeed = new Map<string, number>();

  /**
   * Poll the on-disk size of a running task so the UI can show a live figure.
   *
   * The previous implementation only looked at `row.fileName` (the *final* muxed
   * file), which for a live recording does not exist until the very end — hence
   * "you only see the size after pressing stop". Now the merged output file is
   * probed first and the temp segment directory is used as a fallback, so a
   * figure is available from the first polling tick.
   */
  private startSizePolling(entry: RunningTask, liveStartedAt: number): void {
    const { taskId, userId, liveLimitSeconds } = entry;
    const { storage } = this.deps;
    const outputPath = storage.userTaskDownloadPath(userId, taskId);
    const tempPath = storage.userTaskTempPath(userId, taskId);
    const active = (): boolean =>
      !this.disposed && !entry.closing && entry.status === 'running' && this.running.get(taskId) === entry;
    const schedule = (): void => {
      entry.sizePollTimer = setTimeout(() => {
        void poll();
      }, SIZE_POLL_INTERVAL_MS).unref();
    };
    const poll = async (): Promise<void> => {
      if (!active()) return;
      const size = await storage.directorySize(outputPath) || await storage.directorySize(tempPath);
      if (!active()) return;

      const row = this.requireTaskRow(taskId);
      const elapsedSeconds = Math.max(0, (Date.now() - liveStartedAt) / 1000);
      const progress = liveLimitSeconds === null
        ? 0
        : Math.min(99, Math.floor(elapsedSeconds / liveLimitSeconds * 100));
      const downloadedBytes = size || row.downloadedBytes;
      if (downloadedBytes !== row.downloadedBytes || progress !== row.progress) {
        this.dbh.db.update(tasks).set({ downloadedBytes, progress, updatedAt: nowIso() })
          .where(eq(tasks.id, taskId)).run();
        this.emitTaskUpdate(taskId);
      }
      if (size > 0) {
        this.deps.hub?.broadcastToTaskSubscribers(taskId, {
          type: 'file_size_update', taskId, fileSizeBytes: size, formattedSize: formatBytes(size),
        });
      }
      schedule();
    };
    schedule();
  }

  /* ---------------------------------------------------------------------- */
  /* Completion                                                             */
  /* ---------------------------------------------------------------------- */

  private async handleClose(
    entry: RunningTask,
    code: number | null,
    signal: NodeJS.Signals | null,
    expectedFileName: string,
  ): Promise<void> {
    if (this.disposed) return;
    const { taskId } = entry;
    entry.closing = true;
    if (entry.sizePollTimer) clearTimeout(entry.sizePollTimer);
    this.lastEmittedProgress.delete(taskId);
    this.lastEmittedSpeed.delete(taskId);
    try {
      await this.handleCloseInner(entry, code, signal, expectedFileName);
    } catch (error) {
      this.log(`[recorder] task ${taskId} close handling failed: ${(error as Error).message}`);
      if (!this.disposed) this.failTask(taskId, 'OUTPUT_PROBE_FAILED', (error as Error).message);
    } finally {
      this.running.delete(taskId);
      this.kickScheduleSoon();
    }
  }

  private async handleCloseInner(
    entry: RunningTask,
    code: number | null,
    signal: NodeJS.Signals | null,
    expectedFileName: string,
  ): Promise<void> {
    const { taskId } = entry;
    const row = this.dbh.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row || row.status === 'completed' || row.status === 'cancelled' || row.status === 'failed') return;

    entry.logs.flush();
    const saveDir = this.deps.storage.userTaskDownloadDir(row.userId, taskId);
    const [produced] = await this.findOutputFiles(saveDir, expectedFileName);
    if (this.disposed) return;

    // A concurrent delete can take priority while the output probe is pending.
    const reason = entry.stopReason;
    if (reason !== null) {
      if ((reason === 'user' || reason === 'admin') && entry.liveMerge && produced !== undefined) {
        // A manual stop of a real-time-merged capture keeps the playable file. The
        // `liveStartedAt` flag is deliberately not required any more: it is derived
        // from a single startup log line, and losing a finished recording because
        // that line was truncated would be unacceptable.
        this.finalizeProducedFile(taskId, row, produced);
      } else if (!this.disposed) {
        this.finishTask(taskId, row.userId, 'cancelled', {
          errorCode: reason === 'shutdown' ? 'SERVER_SHUTDOWN' : null,
          errorMessage: reason === 'shutdown' ? 'Cancelled because the server shut down.' : null,
        });
      }
      return;
    }

    if (signal !== null) {
      this.finishTask(taskId, row.userId, 'failed', {
        errorCode: 'SIGNALED',
        errorMessage: `Recorder was terminated by signal ${signal}`,
      });
    } else if (produced !== undefined) {
      this.finalizeProducedFile(taskId, row, produced);
    } else if (code !== 0) {
      const tail = entry.logs.last(5).join(' | ');
      this.finishTask(taskId, row.userId, 'failed', {
        errorCode: `EXIT_${String(code ?? 'UNKNOWN')}`,
        errorMessage: tail.length > 0 ? tail.slice(0, 2000) : `Recorder exited with code ${String(code)}`,
      });
    } else {
      this.finishTask(taskId, row.userId, 'failed', {
        errorCode: 'NO_OUTPUT',
        errorMessage: 'Recorder finished but no output file was found in the task directory. Check the log for stream errors.',
      });
    }
  }

  /** Register the output and publish the completed state without yielding between them. */
  private finalizeProducedFile(
    taskId: string,
    row: typeof tasks.$inferSelect,
    produced: { name: string; size: number },
  ): void {
    const extension = produced.name.split('.').pop()?.toLowerCase() ?? row.muxFormat;
    const relativePath = this.deps.storage.relativePathFor(row.userId, taskId, produced.name);
    const finishedAt = nowIso();

    const existing = this.dbh.db
      .select()
      .from(mediaFiles)
      .where(and(eq(mediaFiles.taskId, taskId), eq(mediaFiles.isDeleted, false)))
      .get();

    if (existing) {
      this.dbh.db
        .update(mediaFiles)
        .set({
          name: produced.name,
          relativePath,
          sizeBytes: produced.size,
          mimeType: mimeTypeFor(extension),
          extension,
          updatedAt: finishedAt,
        })
        .where(eq(mediaFiles.id, existing.id))
        .run();
    } else {
      this.dbh.db
        .insert(mediaFiles)
        .values({
          id: newId(),
          userId: row.userId,
          taskId,
          name: produced.name,
          relativePath,
          sizeBytes: produced.size,
          mimeType: mimeTypeFor(extension),
          extension,
          createdAt: finishedAt,
          updatedAt: finishedAt,
        })
        .run();
    }

    this.recalcUserUsage(row.userId);

    this.dbh.db
      .update(tasks)
      .set({
        status: 'completed',
        progress: 100,
        speedBytesPerSecond: 0,
        downloadedBytes: produced.size,
        totalBytes: produced.size,
        outputPath: relativePath,
        fileName: produced.name,
        finishedAt,
        updatedAt: finishedAt,
        pid: null,
        errorCode: null,
        errorMessage: null,
      })
      .where(eq(tasks.id, taskId))
      .run();

    this.emitTaskUpdate(taskId);
    this.log(`[recorder] task ${taskId} completed: ${relativePath} (${formatBytes(produced.size)})`);
    this.recordScheduleOutcome(taskId, 'success', null, finishedAt);
    this.deps.audit.record({
      userId: row.userId,
      action: 'task.completed',
      targetType: 'task',
      targetId: taskId,
      details: { fileName: produced.name, sizeBytes: produced.size },
    });

    void this.deps.storage.removeDirectory(this.deps.storage.userTaskTempDir(row.userId, taskId));
  }

  /** Find the produced media file(s) in the task directory, newest first. */
  private async findOutputFiles(saveDir: string, expectedFileName: string): Promise<Array<{ name: string; path: string; size: number }>> {
    const preferred = `${saveDir}/${expectedFileName}`;
    const out: Array<{ name: string; path: string; size: number }> = [];
    try {
      const entries = await fsp.readdir(saveDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const lower = entry.name.toLowerCase();
        if (lower.endsWith('.part') || lower.endsWith('.tmp') || lower.endsWith('.download')) continue;
        if (!/\.(mp4|mkv|ts|m4v|webm|mov)$/.test(lower)) continue;
        const full = `${saveDir}/${entry.name}`;
        try {
          const stat = await fsp.stat(full);
          if (stat.size <= 0) continue;
          out.push({ name: entry.name, path: full, size: stat.size });
        } catch {
          /* ignore */
        }
      }
    } catch {
      return [];
    }
    out.sort((a, b) => {
      if (a.path === preferred) return -1;
      if (b.path === preferred) return 1;
      return b.size - a.size;
    });
    return out;
  }

  /** Recompute and persist `users.storage_used_bytes` from real data. */
  recalcUserUsage(userId: string): number {
    const finished = this.dbh.sqlite
      .prepare(
        `SELECT COALESCE(SUM(size_bytes), 0) AS total
           FROM media_files
          WHERE user_id = ? AND is_deleted = 0`,
      )
      .get(userId) as { total: number } | undefined;
    const used = Number(finished?.total ?? 0);
    this.dbh.db
      .update(tasks)
      .set({ updatedAt: nowIso() })
      .where(and(eq(tasks.userId, userId), eq(tasks.status, 'running')));
    this.dbh.sqlite
      .prepare(`UPDATE users SET storage_used_bytes = ?, updated_at = ? WHERE id = ?`)
      .run(used, nowIso(), userId);
    return used;
  }

  /* ---------------------------------------------------------------------- */
  /* Stopping / failing                                                     */
  /* ---------------------------------------------------------------------- */

  /** Stop the process and wait for its final task/file state. */
  async stopTask(taskId: string, reason: StopReason = 'user'): Promise<boolean> {
    const entry = this.running.get(taskId);
    const row = this.dbh.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) return false;

    if (!entry) {
      if (row.status !== 'queued') return false;
      this.finishTask(taskId, row.userId, 'cancelled', { errorCode: null, errorMessage: null });
      return true;
    }

    if (entry.stopReason === null || reason === 'delete') entry.stopReason = reason;
    if (!entry.closing) {
      const gracePeriodMs = this.deps.killGracePeriodMs ?? 5000;
      entry.kill ??= killProcessTree(entry.child, {
        gracePeriodMs: reason === 'shutdown' ? Math.min(3000, gracePeriodMs) : gracePeriodMs,
        onLog: (message) => this.log(message),
      });
      const result = await entry.kill;
      this.log(`[recorder] task ${taskId} stop requested (${reason}): ${result.detail}`);
      if (!result.ok && !entry.closing) {
        entry.kill = null;
        entry.stopReason = null;
        throw new AppError('INTERNAL_ERROR', 'Could not stop the recording process');
      }
    }
    await entry.closed;
    return true;
  }

  /** Mark a task failed with a code/message and release its slot. */
  failTask(taskId: string, code: string, message: string): void {
    const row = this.dbh.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) return;
    const buffer = this.logsFor(taskId);
    buffer.appendChunk(`ERROR [${code}] ${message}`);
    this.broadcastLogChunk(taskId, buffer.last(1));
    this.finishTask(taskId, row.userId, 'failed', {
      errorCode: code.slice(0, 64),
      errorMessage: message.slice(0, 2000),
    });
  }

  private finishTask(
    taskId: string,
    userId: string,
    status: Extract<TaskStatus, 'completed' | 'failed' | 'cancelled'>,
    extra: { errorCode: string | null; errorMessage: string | null },
  ): void {
    const finishedAt = nowIso();
    this.dbh.db
      .update(tasks)
      .set({
        status,
        speedBytesPerSecond: 0,
        finishedAt,
        updatedAt: finishedAt,
        pid: null,
        errorCode: extra.errorCode,
        errorMessage: extra.errorMessage,
        ...(status === 'completed' ? { progress: 100 } : {}),
      })
      .where(eq(tasks.id, taskId))
      .run();

    this.emitTaskUpdate(taskId);

    this.recordScheduleOutcome(taskId, status === 'failed' ? 'failed' : status === 'completed' ? 'success' : 'skipped', extra.errorMessage, finishedAt);
    if (status === 'failed') {
      this.deps.audit.record({
        userId,
        action: 'task.failed',
        targetType: 'task',
        targetId: taskId,
        details: { errorCode: extra.errorCode, errorMessage: extra.errorMessage?.slice(0, 300) ?? null },
      });
    }
    void this.deps.storage
      .removeDirectory(this.deps.storage.userTaskTempDir(userId, taskId))
      .catch(() => undefined);
  }

  private recordScheduleOutcome(taskId: string, status: 'success' | 'failed' | 'skipped', lastError: string | null, updatedAt: string): void {
    this.dbh.db.update(scheduledRecordings).set({ lastStatus: status, lastError, updatedAt })
      .where(eq(scheduledRecordings.lastTaskId, taskId)).run();
  }

  /** Cancel every task of a task-group. Returns how many were affected. */
  async stopGroup(userId: string, groupId: string): Promise<number> {
    const rows = this.dbh.db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.userId, userId),
          eq(tasks.groupId, groupId),
          inArray(tasks.status, ['queued', 'running', 'muxing']),
        ),
      )
      .all();
    let stopped = 0;
    for (const row of rows) {
      if (await this.stopTask(row.id, 'user')) stopped += 1;
    }
    this.kickScheduleSoon();
    return stopped;
  }

  /* ---------------------------------------------------------------------- */
  /* WS fan-out helpers                                                     */
  /* ---------------------------------------------------------------------- */

  private emitTaskUpdate(taskId: string): void {
    const hub = this.deps.hub;
    if (!hub) return;
    const row = this.dbh.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) return;
    hub.broadcastTaskUpdate(row.userId, toTaskRecord(row));
  }

  private broadcastLogChunk(taskId: string, lines: readonly string[]): void {
    if (lines.length === 0) return;
    this.deps.hub?.broadcastToTaskSubscribers(taskId, {
      type: 'log_chunk',
      taskId,
      lines: lines.slice(-LOG_BUFFER_CAPACITY),
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Boot reconciliation / shutdown                                         */
  /* ---------------------------------------------------------------------- */

  /**
   * Reconcile state left behind by a crash or an unclean container stop.
   *
   * - `running`/`muxing` with no live process => `failed` (the process is gone;
   *   claiming it still runs would block the user's concurrency slot forever).
   * - `queued` rows stay queued and the scheduler is kicked.
   * - Orphaned temp dirs are cleaned; `storage_used_bytes` is recomputed.
   */
  async reconcileOnBoot(): Promise<{
    failedTasks: number;
    queuedTasks: number;
    cleanedTemp: { freedBytes: number; removedDirs: number };
  }> {
    const stale = this.dbh.db
      .select()
      .from(tasks)
      .where(inArray(tasks.status, ['running', 'muxing']))
      .all();

    let failedTasks = 0;
    const bootTime = nowIso();
    for (const row of stale) {
      this.dbh.db
        .update(tasks)
        .set({
          status: 'failed',
          speedBytesPerSecond: 0,
          errorCode: 'SERVER_RESTART',
          errorMessage:
            'The server restarted while this task was running; the recording was interrupted.',
          finishedAt: bootTime,
          updatedAt: bootTime,
          pid: null,
        })
        .where(eq(tasks.id, row.id))
        .run();
      this.emitTaskUpdate(row.id);
      failedTasks += 1;
    }

    const queuedRows = this.dbh.db
      .select()
      .from(tasks)
      .where(eq(tasks.status, 'queued'))
      .all();

    // Wipe scratch trees that no live task owns.
    const cleanedTemp = await this.deps.storage.cleanTemp((id) => this.isRunning(id));

    // Drop rows whose file vanished from disk (manual deletion).
    const fileRows = this.dbh.db.select().from(mediaFiles).where(eq(mediaFiles.isDeleted, false)).all();
    for (const file of fileRows) {
      try {
        const full = this.deps.storage.resolveMediaFile(file);
        if (!fs.existsSync(full)) {
          this.dbh.db
            .update(mediaFiles)
            .set({ isDeleted: true, updatedAt: nowIso() })
            .where(eq(mediaFiles.id, file.id))
            .run();
        }
      } catch {
        this.dbh.db
          .update(mediaFiles)
          .set({ isDeleted: true, updatedAt: nowIso() })
          .where(eq(mediaFiles.id, file.id))
          .run();
      }
    }

    // Recompute usage for every user so the quota view is truthful after a crash.
    const userIds = this.dbh.sqlite.prepare(`SELECT id FROM users`).all() as Array<{ id: string }>;
    for (const user of userIds) {
      this.recalcUserUsage(user.id);
    }

    if (failedTasks > 0 || cleanedTemp.removedDirs > 0) {
      this.log(
        `[recorder] boot reconcile: ${failedTasks} stale task(s) marked failed, ` +
          `${cleanedTemp.removedDirs} temp dir(s) cleaned (${formatBytes(cleanedTemp.freedBytes)})`,
      );
    }

    this.schedule();

    return { failedTasks, queuedTasks: queuedRows.length, cleanedTemp };
  }

  /** Kill every live process tree. Called from the Fastify `onClose` hook. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.scheduleTimer) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = null;
    }

    const entries = [...this.running.values()];
    if (entries.length === 0) {
      this.disposed = true;
      return;
    }
    this.log(`[recorder] shutting down: terminating ${entries.length} recording process tree(s)`);

    await Promise.all(
      entries.map(({ taskId }) => this.stopTask(taskId, 'shutdown').catch((error: unknown) => {
        this.log(`[recorder] task ${taskId} shutdown stop failed: ${String(error)}`);
      })),
    );
    this.running.clear();
    this.disposed = true;
  }

  /**
   * Stop accepting child-process events without touching the DB again.
   * Used by tests that simulate a hard crash (the `close` events still fire).
   */
  dispose(): void {
    this.disposed = true;
    this.shuttingDown = true;
    if (this.scheduleTimer) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = null;
    }
    for (const entry of this.running.values()) {
      if (entry.sizePollTimer) clearTimeout(entry.sizePollTimer);
    }
    this.running.clear();
    this.logs.clear();
  }

  /* ---------------------------------------------------------------------- */
  /* Aggregates                                                             */
  /* ---------------------------------------------------------------------- */

  /** Real numbers for `GET /api/tasks/stats`. */
  async stats(): Promise<{
    runningCount: number;
    queuedCount: number;
    activeUserCount: number;
    totalSpeedBytesPerSecond: number;
    concurrentLimit: number;
    perUserConcurrentLimit: number;
    diskFreeBytes: number | null;
    diskTotalBytes: number | null;
  }> {
    const running = this.dbh.sqlite
      .prepare(
        `SELECT COUNT(*) AS count,
                COALESCE(SUM(speed_bytes_per_second), 0) AS speed,
                COUNT(DISTINCT user_id) AS users
           FROM tasks WHERE status IN ('running','muxing')`,
      )
      .get() as { count: number; speed: number; users: number } | undefined;

    const queued = this.dbh.sqlite
      .prepare(`SELECT COUNT(*) AS count FROM tasks WHERE status = 'queued'`)
      .get() as { count: number } | undefined;

    const disk = await this.deps.storage.diskSpace();

    return {
      runningCount: Number(running?.count ?? 0),
      queuedCount: Number(queued?.count ?? 0),
      activeUserCount: Number(running?.users ?? 0),
      totalSpeedBytesPerSecond: Number(running?.speed ?? 0),
      concurrentLimit: this.deps.globalConcurrency,
      perUserConcurrentLimit: Math.min(64, Math.max(1, this.deps.settings.get().defaultMaxConcurrentTasks)),
      diskFreeBytes: disk.freeBytes,
      diskTotalBytes: disk.totalBytes,
    };
  }

  private parseOptions(raw: string | null): RecordingOptions {
    if (!raw) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed !== null && typeof parsed === 'object' ? (parsed as RecordingOptions) : {};
    } catch {
      return {};
    }
  }
}

function unitMultiplier(unit: string): number {
  const upper = unit.toUpperCase().replace('I', '');
  switch (upper.charAt(0)) {
    case 'K':
      return 1024;
    case 'M':
      return 1024 * 1024;
    case 'G':
      return 1024 * 1024 * 1024;
    case 'T':
      return 1024 * 1024 * 1024 * 1024;
    default:
      return 1;
  }
}

/**
 * Parse a live recording cap (`HH:MM:SS` or plain seconds) into seconds.
 *
 * Returns `null` for an absent, malformed or zero value, which the caller reads
 * as "unlimited live recording".
 */
export function parseDurationToSeconds(value: string | undefined | null): number | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^\d{1,6}$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return seconds > 0 ? seconds : null;
  }
  const match = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return seconds > 0 ? seconds : null;
}


/** `toIso` re-export keeps `mappers.ts` and this module consistent. */
export const __internal = { toIso };
