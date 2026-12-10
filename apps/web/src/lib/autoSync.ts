/**
 * `autoSync` — pulls freshly finished recordings into the local archive folder.
 *
 * The user-facing switch lives in `ServerDrawer` → 本地增强 →
 * 「录制完成后自动同步到本地」 (`DesktopSettings.autoSyncDownloads`). This module
 * is the *consumer* of that flag: it watches the authoritative `task_update`
 * stream and, the first time a task reaches `completed`, resolves the file that
 * task produced and asks the Electron main process to stream it to disk.
 *
 * Why a coordinator instead of a component effect:
 *   - the desktop download path must survive route changes (a user can navigate
 *     away from `/` while a recording finishes), so it cannot live in a page;
 *   - it must be testable without an Electron bridge, so every side effect is an
 *     injectable dependency ({@link AutoSyncCoordinatorOptions});
 *   - it must be **exactly once** per task/file. WS reconnects, `wsBridge`'s
 *     reconnect invalidation and the 15s task poll can all deliver the same
 *     `completed` frame several times, so a module-level in-memory
 *     `Set<string>` records what has already been attempted. Failures are
 *     recorded too: a broken download must not turn into a retry loop.
 *
 * Security: nothing here invents a URL. The download always goes through
 * `POST /api/files/:id/ticket` and the resulting absolute, short-lived,
 * self-authorising URL is handed to the main process (which performs the HTTP
 * request itself) — no JWT is ever embedded in a URL or a file path.
 */

import type { DownloadTicketResponse, MediaFile, TaskRecord } from '@m3u8-studio/shared';

import { filesApi } from './api';
import {
  desktopFiles,
  desktopSettings,
  getDesktopInfo,
  isDesktop,
  onDesktopSettingsChange,
  type DesktopSettings,
  type DownloadRequest,
  type DownloadResult,
} from './desktopBridge';
import { onTaskUpdate } from './wsBridge';
import { toast } from '@/stores/uiStore';

/* -------------------------------------------------------------------------- */
/* Types                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Every way {@link AutoSyncCoordinator.handleTaskUpdate} can end.
 *
 * Exported so tests (and any future UI badge) can assert *why* nothing
 * downloaded instead of only observing the absence of a side effect.
 *
 * Skips (`skipped-*`) are retried up to {@link MAX_SKIP_ATTEMPTS} times because
 * nothing is broken — the file may simply not be registered yet; every other
 * outcome is terminal for that task/file in this session.
 */
export type AutoSyncOutcome =
  /** Browser build — the local archive does not exist. */
  | 'ignored-web'
  /** `autoSyncDownloads` is off. */
  | 'ignored-disabled'
  /** Not a `completed` transition. */
  | 'ignored-not-completed'
  /** Same task/file already attempted in this session. */
  | 'ignored-duplicate'
  /** Desktop bridge answered `null` for the settings read. */
  | 'ignored-no-settings'
  /** Neither a configured nor a default archive directory is available. */
  | 'skipped-no-directory'
  /** The server has not registered a file for this task (yet). */
  | 'skipped-no-file'
  | 'downloaded'
  | 'failed';

export interface AutoSyncNotifier {
  success: (title: string, description?: string) => void;
  error: (title: string, description?: string) => void;
  warning: (title: string, description?: string) => void;
}

export interface AutoSyncCoordinatorOptions {
  /** Feature detection; `false` in a plain browser. */
  isDesktop: () => boolean;
  /** Read `DesktopSettings` (IPC in desktop, `null` in the browser). */
  readSettings: () => Promise<DesktopSettings | null>;
  /** Resolve a ticket-bearing download URL (relative → absolute). */
  absoluteUrl: (ticketUrl: string) => string;
  /** Find the media file a task produced, or `null` when not registered yet. */
  resolveFileForTask: (task: TaskRecord) => Promise<MediaFile | null>;
  /** `POST /api/files/:id/ticket`. */
  requestTicket: (fileId: string) => Promise<DownloadTicketResponse>;
  /** Hand the ticketed URL to the Electron main process. */
  downloadFile: (request: DownloadRequest) => Promise<DownloadResult | null>;
  /** `defaultDownloadDir()` from the main process, when `downloadDir` is unset. */
  defaultDownloadDir: () => Promise<string | null>;
  notify: AutoSyncNotifier;
}

function errorMessage(error: unknown): string | undefined {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  if (typeof error === 'string' && error.trim() !== '') return error;
  return undefined;
}

/* -------------------------------------------------------------------------- */
/* Coordinator                                                               */
/* -------------------------------------------------------------------------- */

/**
 * How often a *skipped* task may be retried before it is given up on.
 *
 * A skip is not a failure: the file may not be registered yet, or the user had
 * no archive folder at that moment. Forgetting those immediately would let every
 * replayed frame re-query `/api/files`, so the retries are capped — enough for
 * "user picks a folder a second later", not enough to poll.
 */
const MAX_SKIP_ATTEMPTS = 3;

/** Upper bound on remembered dedupe keys (older ones are evicted first). */
const MAX_ATTEMPT_MEMORY = 500;

/** Outcomes that mean "nothing was downloaded, but nothing is broken either". */
const RETRYABLE_SKIPS: ReadonlySet<AutoSyncOutcome> = new Set<AutoSyncOutcome>([
  'skipped-no-directory',
  'skipped-no-file',
]);

export class AutoSyncCoordinator {
  /**
   * Keys whose download was actually started (or attempted).
   *
   * Insertion-ordered, and capped at {@link MAX_ATTEMPT_MEMORY} entries so a
   * multi-day desktop session cannot grow it without bound. Evicting the oldest
   * key is safe: by then the file has long been on disk and no `completed`
   * frame for it is still in flight.
   */
  private readonly attempted = new Set<string>();
  /** Per-task skip counter, so bounded retries are possible. */
  private readonly skipCounts = new Map<string, number>();

  private settings: DesktopSettings | null = null;
  private settingsLoaded = false;

  constructor(private readonly options: AutoSyncCoordinatorOptions) {}

  /** Keys already attempted (`task:<id>` / `file:<id>`). Test/introspection hook. */
  getAttemptedKeys(): string[] {
    return Array.from(this.attempted);
  }

  /** Drop every memoised key — used by tests and on a server switch. */
  reset(): void {
    this.attempted.clear();
    this.skipCounts.clear();
    this.settings = null;
    this.settingsLoaded = false;
  }

  /**
   * Keep the cached settings in sync with the drawer's switch.
   *
   * Called from the `onDesktopSettingsChange` subscription so flipping the
   * toggle takes effect on the very next `task_update` — no re-read required.
   */
  setSettings(settings: DesktopSettings | null): void {
    this.settings = settings;
    this.settingsLoaded = settings !== null;
  }

  /** Warm the settings cache so the first completion needs no extra IPC hop. */
  async prime(): Promise<void> {
    void (await this.ensureSettings());
  }

  /**
   * Consider one `task_update` frame.
   *
   * The `has` + `add` pair on {@link attempted} has **no await between them**, so
   * two frames delivered in the same tick can never both get past it — the
   * second one is a no-op regardless of how the microtask queue interleaves.
   */
  async handleTaskUpdate(
    task: TaskRecord,
    previous?: TaskRecord | undefined,
  ): Promise<AutoSyncOutcome> {
    if (!this.options.isDesktop()) return 'ignored-web';
    if (task.status !== 'completed') return 'ignored-not-completed';
    // `wsBridge` only knows the previous record when the task was cached; a
    // reconnect therefore yields `undefined`, which is *not* a reason to skip.
    if (previous !== undefined && previous.status === 'completed') return 'ignored-duplicate';

    const settings = await this.ensureSettings();
    if (settings === null) return 'ignored-no-settings';
    if (!settings.autoSyncDownloads) return 'ignored-disabled';

    const taskKey = `task:${task.id}`;
    if (this.attempted.has(taskKey)) return 'ignored-duplicate';
    // Claim the key *synchronously* (no await between the check and the write)
    // so a second frame in the same tick cannot queue a parallel download.
    this.remember(taskKey);

    const outcome = await this.sync(task, settings);
    if (RETRYABLE_SKIPS.has(outcome)) {
      const skips = (this.skipCounts.get(taskKey) ?? 0) + 1;
      if (skips < MAX_SKIP_ATTEMPTS) {
        this.skipCounts.set(taskKey, skips);
        // Release the claim so a later frame can succeed once the file exists /
        // a folder was chosen. Bounded by MAX_SKIP_ATTEMPTS.
        this.attempted.delete(taskKey);
      }
    }
    return outcome;
  }

  /* ------------------------------------------------------------------ */

  /** Insert a dedupe key, evicting the oldest ones past {@link MAX_ATTEMPT_MEMORY}. */
  private remember(key: string): void {
    this.attempted.add(key);
    while (this.attempted.size > MAX_ATTEMPT_MEMORY) {
      const oldest = this.attempted.values().next();
      if (oldest.done === true) break;
      this.attempted.delete(oldest.value);
    }
  }

  private async ensureSettings(): Promise<DesktopSettings | null> {
    if (this.settingsLoaded) return this.settings;
    const loaded = await this.options.readSettings();
    if (loaded !== null) this.setSettings(loaded);
    return loaded;
  }

  /**
   * `downloadDir === null` means "use the platform default" for the main
   * process. Resolve it here so the user gets a precise toast when neither is
   * available (a skipped sync should never be silent).
   */
  private async resolveSaveDir(settings: DesktopSettings): Promise<string | null> {
    const configured = settings.downloadDir;
    if (configured !== null && configured.trim() !== '') return configured;
    try {
      const fallback = await this.options.defaultDownloadDir();
      if (fallback !== null && fallback.trim() !== '') return fallback;
    } catch {
      /* fall through to the warning below */
    }
    return null;
  }

  private async sync(task: TaskRecord, settings: DesktopSettings): Promise<AutoSyncOutcome> {
    const saveDir = await this.resolveSaveDir(settings);
    if (saveDir === null) {
      this.options.notify.warning(
        '自动同步已跳过',
        '未设置本地归档目录，请在「服务器与本地设置 → 本地增强」中选择一个目录',
      );
      return 'skipped-no-directory';
    }

    let file: MediaFile | null;
    try {
      file = await this.options.resolveFileForTask(task);
    } catch (error) {
      this.options.notify.error('自动同步失败', errorMessage(error) ?? '无法查询文件库');
      return 'failed';
    }

    if (file === null) {
      // Either the muxer has not registered the file yet or it was deleted
      // between the frame and this read. Staying quiet is deliberate: the user
      // never asked for this file explicitly, and the task list still shows the
      // recording itself.
      return 'skipped-no-file';
    }

    const fileKey = `file:${file.id}`;
    if (this.attempted.has(fileKey)) return 'ignored-duplicate';
    this.remember(fileKey);

    try {
      const ticket = await this.options.requestTicket(file.id);
      const result = await this.options.downloadFile({
        url: this.options.absoluteUrl(ticket.url),
        fileName: ticket.fileName ?? file.name,
        ticket: ticket.ticket,
        saveDir,
      });

      if (result === null) {
        this.options.notify.warning('自动同步未执行', '桌面下载通道不可用，请检查客户端版本');
        return 'failed';
      }

      this.options.notify.success('已自动同步到本地', result.savedPath);
      return 'downloaded';
    } catch (error) {
      this.options.notify.error('自动同步失败', errorMessage(error));
      return 'failed';
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Default (desktop) dependency wiring                                       */
/* -------------------------------------------------------------------------- */

/**
 * Files are matched **client-side** by `taskId`: the list endpoint is a strict
 * allow-list of query keys (`q` / `extension` / `sort` / `limit` / `offset`) and
 * offers no task filter, so inventing `?taskId=` here would be a 400.
 *
 * Two probes, cheapest first:
 *   1. `?q=<fileName>` when the task recorded an output name — usually one row;
 *   2. the unfiltered list (server default order = newest first).
 *
 * No `sort` is sent on purpose: the server validates it against its own enum
 * (`newest` / `oldest` / `largest` / `smallest` / `name`) while the renderer's
 * `FileListParams` speaks a different vocabulary, so passing one back would be
 * a validation error. Ordering is settled locally instead.
 */
async function findFileForTask(task: TaskRecord): Promise<MediaFile | null> {
  const pick = (files: MediaFile[]): MediaFile | null => {
    const matches = files.filter((file) => file.taskId === task.id);
    if (matches.length === 0) return null;
    // A re-mux can leave an older artefact behind — always take the freshest.
    return matches.reduce((newest, candidate) =>
      new Date(candidate.createdAt).getTime() >= new Date(newest.createdAt).getTime()
        ? candidate
        : newest,
    );
  };

  const fileName = task.fileName;
  if (typeof fileName === 'string' && fileName.trim() !== '') {
    const narrowed = pick(await filesApi.list({ q: fileName }));
    if (narrowed !== null) return narrowed;
  }

  return pick(await filesApi.list());
}

/** Production dependencies (Electron bridge + REST API + toasts). */
export function defaultAutoSyncOptions(): AutoSyncCoordinatorOptions {
  return {
    isDesktop,
    readSettings: () => desktopSettings.get(),
    absoluteUrl: (ticketUrl) => filesApi.absoluteDownloadUrl(ticketUrl),
    resolveFileForTask: findFileForTask,
    requestTicket: (fileId) => filesApi.ticket(fileId),
    downloadFile: (request) => desktopFiles.downloadFile(request),
    defaultDownloadDir: async () => {
      const env = await getDesktopInfo();
      return env.defaultDownloadDir;
    },
    notify: toast,
  };
}

export function createAutoSyncCoordinator(
  options: AutoSyncCoordinatorOptions,
): AutoSyncCoordinator {
  return new AutoSyncCoordinator(options);
}

/* -------------------------------------------------------------------------- */
/* Mount point                                                               */
/* -------------------------------------------------------------------------- */

let activeStop: (() => void) | null = null;

/**
 * Mount the desktop auto-sync listener.
 *
 * Idempotent (`App` is rendered once per document, but React StrictMode mounts
 * effects twice in development) and a no-op in a plain browser: without the
 * Electron bridge there is no local archive to write to.
 *
 * Returns the teardown that removes both subscriptions.
 */
export function startAutoSync(): () => void {
  if (activeStop !== null) return activeStop;
  if (!isDesktop()) return () => undefined;

  const coordinator = createAutoSyncCoordinator(defaultAutoSyncOptions());

  const stopTaskUpdates = onTaskUpdate((task, previous) => {
    void coordinator.handleTaskUpdate(task, previous);
  });

  // Flip the switch → the very next completion honours it, no reload.
  const stopSettings = onDesktopSettingsChange((settings) => coordinator.setSettings(settings));
  void coordinator.prime();

  const stop = (): void => {
    stopTaskUpdates();
    stopSettings();
    if (activeStop === stop) activeStop = null;
  };

  activeStop = stop;
  return stop;
}

/** Stop the listener and forget what was already downloaded (test helper). */
export function __resetAutoSyncForTests(): void {
  activeStop?.();
  activeStop = null;
}
