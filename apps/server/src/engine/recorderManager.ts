import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';

import { and, eq, inArray, sql } from 'drizzle-orm';
import type { RecordingOptions, TaskRecord, TaskStatus } from '@m3u8-studio/shared';
import { formatBytes } from '@m3u8-studio/shared';

import type { DbHandle } from '../db/client.js';
import { mediaFiles, tasks } from '../db/schema.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { buildRecorderArgs, formatCommandForLog } from './argsBuilder.js';
import { killProcessTree, spawnOptionsFor } from './processKiller.js';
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

export interface RunningTask {
  readonly taskId: string;
  readonly userId: string;
  readonly child: ChildProcess;
  readonly logs: LogRingBuffer;
  startedAt: number;
  status: TaskStatus;
  lastEmittedLineCount: number;
  sizePollTimer: NodeJS.Timeout | null;
  killRequested: boolean;
  /** Set when the task is being deleted: no produced file is kept. */
  deleteRequested?: boolean;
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
    try {
      saveDir = this.deps.storage.userTaskDownloadDir(row.userId, taskId);
      tmpDir = this.deps.storage.userTaskTempDir(row.userId, taskId);
      const built = buildRecorderArgs({
        url: row.url,
        saveDir,
        tmpDir,
        saveName: options.saveName ?? row.title ?? `recording-${taskId.slice(0, 8)}`,
        options,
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
        progress: 0,
        downloadedBytes: 0,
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

    const entry: RunningTask = {
      taskId,
      userId: row.userId,
      child,
      logs,
      startedAt: Date.now(),
      status: 'running',
      lastEmittedLineCount: 0,
      sizePollTimer: null,
      killRequested: false,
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

    // `close` (not `exit`) guarantees the stdio streams have been flushed, so the
    // log tail and the last progress line are complete when we probe the output.
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      void this.handleClose(taskId, code, signal, expectedFileName);
    });

    this.startSizePolling(entry, taskId);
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
   * Parse the recorder's progress output. N_m3u8DL-RE prints lines such as
   * `Vid 1920x1080 | 12.3MB / 45.6MB (27.1%) 1.2MB/s` and
   * `Muxing...` when it starts remuxing.
   */
  private trackProgress(taskId: string, lines: readonly string[]): void {
    const entry = this.running.get(taskId);
    if (!entry) return;

    let progress: number | null = null;
    let speed: number | null = null;
    let downloaded: number | null = null;
    let total: number | null = null;
    let sawMuxing = false;

    for (const line of lines) {
      const percent = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(line);
      if (percent?.[1]) {
        const value = Number.parseFloat(percent[1]);
        if (Number.isFinite(value)) progress = Math.min(100, Math.max(0, value));
      }
      const speedMatch = /(\d+(?:\.\d+)?)\s*([KMGT]i?B)\/s/i.exec(line);
      if (speedMatch?.[1] && speedMatch[2]) {
        speed = Math.round(Number.parseFloat(speedMatch[1]) * unitMultiplier(speedMatch[2]));
      }
      const downloadedMatch = /(\d+(?:\.\d+)?)\s*([KMGT]i?B)\s*\/\s*(\d+(?:\.\d+)?)\s*([KMGT]i?B)/i.exec(line);
      if (downloadedMatch) {
        downloaded = Math.round(
          Number.parseFloat(downloadedMatch[1] ?? '0') * unitMultiplier(downloadedMatch[2] ?? 'B'),
        );
        total = Math.round(
          Number.parseFloat(downloadedMatch[3] ?? '0') * unitMultiplier(downloadedMatch[4] ?? 'B'),
        );
      }
      if (/mux|remux|ffmpeg/i.test(line) && /start|begin|merg/i.test(line)) {
        sawMuxing = true;
      }
    }

    const patch: Record<string, unknown> = { updatedAt: nowIso() };
    if (progress !== null) patch.progress = Math.round(progress);
    if (speed !== null) patch.speedBytesPerSecond = speed;
    if (downloaded !== null) patch.downloadedBytes = downloaded;
    if (total !== null) patch.totalBytes = total;

    let nextStatus: TaskStatus | null = null;
    if (sawMuxing && entry.status === 'running') {
      nextStatus = 'muxing';
      entry.status = 'muxing';
      patch.status = 'muxing';
      patch.speedBytesPerSecond = 0;
    }

    if (Object.keys(patch).length > 1 || nextStatus !== null) {
      this.dbh.db.update(tasks).set(patch).where(eq(tasks.id, taskId)).run();
      // Throttle WS task_update frames: only push when the integer percentage or
      // the status actually changed (the size stream covers fine-grained updates).
      const lastProgress = this.lastEmittedProgress.get(taskId) ?? -1;
      const currentProgress = typeof patch.progress === 'number' ? patch.progress : lastProgress;
      if (nextStatus !== null || currentProgress !== lastProgress) {
        this.lastEmittedProgress.set(taskId, currentProgress);
        this.emitTaskUpdate(taskId);
      }
    }
  }

  private readonly lastEmittedProgress = new Map<string, number>();

  private startSizePolling(entry: RunningTask, taskId: string): void {
    const stop = (): void => {
      if (entry.sizePollTimer) {
        clearInterval(entry.sizePollTimer);
        entry.sizePollTimer = null;
      }
    };
    entry.sizePollTimer = setInterval(() => {
      void (async () => {
        try {
          const row = this.dbh.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
          if (!row || row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled') {
            stop();
            return;
          }
          const fileName = row.fileName;
          if (!fileName) return;
          const dir = this.deps.storage.userTaskDownloadDir(row.userId, taskId);
          const size = await this.deps.storage.fileSize(`${dir}/${fileName}`);
          if (size === null) return;
          this.deps.hub?.broadcastToTaskSubscribers(taskId, {
            type: 'file_size_update',
            taskId,
            fileSizeBytes: size,
            formattedSize: formatBytes(size),
          });
        } catch {
          /* polling is best-effort */
        }
      })();
    }, SIZE_POLL_INTERVAL_MS);
    entry.sizePollTimer.unref?.();
    this.running.set(taskId, entry);
  }

  /* ---------------------------------------------------------------------- */
  /* Completion                                                             */
  /* ---------------------------------------------------------------------- */

  private async handleClose(
    taskId: string,
    code: number | null,
    signal: NodeJS.Signals | null,
    expectedFileName: string,
  ): Promise<void> {
    // A `close` event can arrive after the manager (and the DB handle) has been
    // disposed — during shutdown, or in tests that simulate a crash. Every DB
    // access below is therefore guarded: an unhandled rejection here would escape
    // into the event loop and crash the process.
    if (this.disposed) return;
    try {
      await this.handleCloseInner(taskId, code, signal, expectedFileName);
    } catch (error) {
      this.log(`[recorder] task ${taskId} close handling failed: ${(error as Error).message}`);
    }
  }

  private async handleCloseInner(
    taskId: string,
    code: number | null,
    signal: NodeJS.Signals | null,
    expectedFileName: string,
  ): Promise<void> {
    const entry = this.running.get(taskId);
    if (entry?.sizePollTimer) clearInterval(entry.sizePollTimer);
    this.running.delete(taskId);
    this.lastEmittedProgress.delete(taskId);

    const row = this.dbh.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) {
      this.kickScheduleSoon();
      return;
    }

    const buffer = this.logsFor(taskId);
    buffer.flush();

    // Terminal state already written (stop/delete raced the close).
    if (row.status === 'completed' || row.status === 'cancelled' || row.status === 'failed') {
      this.emitTaskUpdate(taskId);
      this.kickScheduleSoon();
      return;
    }

    const killRequested = entry?.killRequested === true;
    if (killRequested) {
      // A stop of a LIVE recording still has real value on disk: with
      // `--live-real-time-merge` the engine has already written a playable file.
      // Keep it instead of discarding the recording the user just made.
      if (entry?.deleteRequested !== true) {
        const saveDirForStop = this.deps.storage.userTaskDownloadDir(row.userId, taskId);
        const stopCandidates = await this.findOutputFiles(saveDirForStop, row.fileName ?? '');
        const stopProduced = stopCandidates[0];
        if (stopProduced !== undefined) {
          const registered = await this.finalizeProducedFile(taskId, row, stopProduced);
          if (registered) {
            this.kickScheduleSoon();
            return;
          }
        }
      }
      this.finishTask(taskId, row.userId, 'cancelled', { errorCode: null, errorMessage: null });
      this.kickScheduleSoon();
      return;
    }

    if (signal !== null) {
      this.finishTask(taskId, row.userId, 'failed', {
        errorCode: 'SIGNALED',
        errorMessage: `Recorder was terminated by signal ${signal}`,
      });
      this.kickScheduleSoon();
      return;
    }

    // Probe the output: N_m3u8DL-RE may exit 0 while producing only segments.
    const saveDir = this.deps.storage.userTaskDownloadDir(row.userId, taskId);
    const candidates = await this.findOutputFiles(saveDir, expectedFileName);
    const produced = candidates[0];

    if (code !== 0 && produced === undefined) {
      const tail = buffer.last(5).join(' | ');
      this.finishTask(taskId, row.userId, 'failed', {
        errorCode: `EXIT_${String(code ?? 'UNKNOWN')}`,
        errorMessage: tail.length > 0 ? tail.slice(0, 2000) : `Recorder exited with code ${String(code)}`,
      });
      this.kickScheduleSoon();
      return;
    }

    if (produced === undefined) {
      this.finishTask(taskId, row.userId, 'failed', {
        errorCode: 'NO_OUTPUT',
        errorMessage:
          'Recorder finished but no output file was found in the task directory. ' +
          'Check the log for stream errors.',
      });
      this.kickScheduleSoon();
      return;
    }

    // Register the produced media file (shared with the manual-stop path).
    await this.finalizeProducedFile(taskId, row, produced);
    this.kickScheduleSoon();
  }

  /**
   * Register an already-produced media file and mark the task completed.
   *
   * Shared by the natural `close` path and the manual-stop path: a stopped LIVE
   * recording has a real, playable file on disk (`--live-real-time-merge`), which
   * must land in the library instead of being thrown away.
   *
   * @returns `true` when the file was registered and the task marked completed.
   */
  private async finalizeProducedFile(
    taskId: string,
    row: typeof tasks.$inferSelect,
    produced: { name: string; path: string; size: number },
  ): Promise<boolean> {
    try {
      const stat = await fsp.stat(produced.path);
      const extension = produced.name.split('.').pop()?.toLowerCase() ?? (row.muxFormat as string);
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
            sizeBytes: stat.size,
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
            sizeBytes: stat.size,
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
          downloadedBytes: stat.size,
          totalBytes: stat.size,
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
      this.log(`[recorder] task ${taskId} completed: ${relativePath} (${formatBytes(stat.size)})`);
      this.deps.audit.record({
        userId: row.userId,
        action: 'task.completed',
        targetType: 'task',
        targetId: taskId,
        details: { fileName: produced.name, sizeBytes: stat.size },
      });

      await this.deps.storage.removeDirectory(this.deps.storage.userTaskTempDir(row.userId, taskId));
      return true;
    } catch (error) {
      this.finishTask(taskId, row.userId, 'failed', {
        errorCode: 'OUTPUT_PROBE_FAILED',
        errorMessage: (error as Error).message,
      });
      return false;
    }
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

  /** Request cancellation. Resolves once the process tree got its signal. */
  async stopTask(taskId: string, reason: 'user' | 'admin' | 'shutdown' | 'delete' = 'user'): Promise<boolean> {
    const entry = this.running.get(taskId);
    const row = this.dbh.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) return false;

    if (!entry) {
      // Not running: a `queued` task simply never starts.
      if (row.status === 'queued') {
        this.dbh.db
          .update(tasks)
          .set({ status: 'cancelled', finishedAt: nowIso(), updatedAt: nowIso(), speedBytesPerSecond: 0 })
          .where(eq(tasks.id, taskId))
          .run();
        this.emitTaskUpdate(taskId);
        return true;
      }
      return false;
    }

    entry.killRequested = true;
    if (reason === 'delete') entry.deleteRequested = true;

    // Do NOT mark the task terminal before the process tree is gone: with
    // `--live-real-time-merge` the engine flushes a playable file while it is
    // being stopped, and `handleCloseInner` / the probe below must be able to see
    // a non-terminal row in order to keep that recording.
    const result = await killProcessTree(entry.child, {
      gracePeriodMs: this.deps.killGracePeriodMs ?? 5000,
      onLog: (message) => this.log(message),
    });
    this.log(`[recorder] task ${taskId} stop requested (${reason}): ${result.detail}`);

    // Let the `close` handler finish first when it wins the race.
    const afterKill = this.dbh.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!afterKill) return true;
    if (afterKill.status === 'completed') {
      this.emitTaskUpdate(taskId);
      return true;
    }

    // A stopped live recording already has bytes on disk: keep them.
    if (reason !== 'delete' && afterKill.status !== 'failed') {
      const saveDir = this.deps.storage.userTaskDownloadDir(afterKill.userId, taskId);
      const candidates = await this.findOutputFiles(saveDir, afterKill.fileName ?? '');
      const produced = candidates[0];
      if (produced !== undefined) {
        const registered = await this.finalizeProducedFile(taskId, afterKill, produced);
        if (registered) {
          this.kickScheduleSoon();
          return true;
        }
      }
    }

    this.dbh.db
      .update(tasks)
      .set({
        status: 'cancelled',
        speedBytesPerSecond: 0,
        finishedAt: nowIso(),
        updatedAt: nowIso(),
        errorCode: reason === 'shutdown' ? 'SERVER_SHUTDOWN' : null,
        errorMessage: reason === 'shutdown' ? 'Cancelled because the server shut down' : null,
      })
      .where(eq(tasks.id, taskId))
      .run();

    this.emitTaskUpdate(taskId);
    this.kickScheduleSoon();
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

    // Recompute usage for every user so the quota view is truthful after a crash.
    const userIds = this.dbh.sqlite.prepare(`SELECT id FROM users`).all() as Array<{ id: string }>;
    for (const user of userIds) {
      this.recalcUserUsage(user.id);
    }

    // Drop rows whose file vanished from disk (manual deletion).
    const fileRows = this.dbh.db.select().from(mediaFiles).where(eq(mediaFiles.isDeleted, false)).all();
    for (const file of fileRows) {
      try {
        const full = this.deps.storage.resolveStoredFile(file.relativePath);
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
      entries.map(async (entry) => {
        entry.killRequested = true;
        if (entry.sizePollTimer) clearInterval(entry.sizePollTimer);
        const result = await killProcessTree(entry.child, {
          gracePeriodMs: Math.min(3000, this.deps.killGracePeriodMs ?? 5000),
          onLog: (message) => this.log(message),
        });
        try {
          const finishedAt = nowIso();
          this.dbh.db
            .update(tasks)
            .set({
              status: 'cancelled',
              speedBytesPerSecond: 0,
              errorCode: 'SERVER_SHUTDOWN',
              errorMessage: 'Cancelled because the server shut down.',
              finishedAt,
              updatedAt: finishedAt,
              pid: null,
            })
            .where(eq(tasks.id, entry.taskId))
            .run();
        } catch {
          /* the DB may already be gone */
        }
        this.log(`[recorder] task ${entry.taskId} terminated on shutdown: ${result.detail}`);
      }),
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
      if (entry.sizePollTimer) clearInterval(entry.sizePollTimer);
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

/** `toIso` re-export keeps `mappers.ts` and this module consistent. */
export const __internal = { toIso };
