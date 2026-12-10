/**
 * `autoSync` coordinator tests.
 *
 * The contract under test is the one the Codex review flagged as missing: a
 * finished recording is pulled to the local archive **once** — desktop only,
 * `autoSyncDownloads` on, first `completed` transition — and never twice, no
 * matter how many times the WS layer replays the same frame (reconnects,
 * `wsBridge` invalidation, the 15s task poll).
 *
 * Every side effect is injected, so no Electron bridge, no network and no
 * TanStack Query cache is involved.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTicketResponse, MediaFile, TaskRecord } from '@m3u8-studio/shared';

import {
  createAutoSyncCoordinator,
  startAutoSync,
  type AutoSyncCoordinator,
  type AutoSyncCoordinatorOptions,
  type AutoSyncNotifier,
} from '@/lib/autoSync';
import { __resetDesktopBridgeForTests, isDesktop } from '@/lib/desktopBridge';
import type { onTaskUpdate } from '@/lib/wsBridge';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                  */
/* -------------------------------------------------------------------------- */

const BASE_TASK: TaskRecord = {
  id: 'task-1',
  userId: 'user-1',
  url: 'https://example.com/live/index.m3u8',
  title: '客厅直播',
  status: 'completed',
  progress: 100,
  downloadedBytes: 1024,
  muxFormat: 'mp4',
  options: {},
  fileName: '客厅直播.mp4',
  createdAt: '2026-01-01T00:00:00.000+00:00',
  updatedAt: '2026-01-01T00:10:00.000+00:00',
};

const BASE_FILE: MediaFile = {
  id: 'file-1',
  userId: 'user-1',
  taskId: 'task-1',
  name: '客厅直播.mp4',
  relativePath: 'downloads/客厅直播.mp4',
  sizeBytes: 2048,
  extension: 'mp4',
  createdAt: '2026-01-01T00:10:00.000+00:00',
  updatedAt: '2026-01-01T00:10:00.000+00:00',
};

const TICKET: DownloadTicketResponse = {
  ticket: 'ticket-abc',
  url: 'http://nas.local:3000/api/files/download/ticket-abc',
  fileId: 'file-1',
  expiresAt: '2026-01-01T00:15:00.000+00:00',
  expiresIn: 300,
  fileName: '客厅直播.mp4',
};

function makeTask(patch: Partial<TaskRecord> = {}): TaskRecord {
  return { ...BASE_TASK, ...patch };
}

function makeFile(patch: Partial<MediaFile> = {}): MediaFile {
  return { ...BASE_FILE, ...patch };
}

interface Harness {
  coordinator: AutoSyncCoordinator;
  options: AutoSyncCoordinatorOptions;
  notify: { success: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn>; warning: ReturnType<typeof vi.fn> };
}

function harness(overrides: Partial<AutoSyncCoordinatorOptions> = {}): Harness {
  const notify: AutoSyncNotifier & {
    success: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    warning: ReturnType<typeof vi.fn>;
  } = {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  };

  const options: AutoSyncCoordinatorOptions = {
    isDesktop: () => true,
    readSettings: async () => ({
      downloadDir: 'C:\\Users\\me\\Videos\\StreamForge',
      playerKind: 'potplayer',
      playerPath: null,
      autoSyncDownloads: true,
      minimizeToTray: true,
      launchAtLogin: false,
    }),
    absoluteUrl: (ticketUrl) => ticketUrl,
    resolveFileForTask: async () => makeFile(),
    requestTicket: async () => TICKET,
    downloadFile: async () => ({
      id: 'download-1',
      savedPath: 'C:\\Users\\me\\Videos\\StreamForge\\客厅直播.mp4',
      sizeBytes: 2048,
      fileName: '客厅直播.mp4',
    }),
    defaultDownloadDir: async () => 'C:\\Users\\me\\Videos\\StreamForge',
    notify,
    ...overrides,
  };

  return { coordinator: createAutoSyncCoordinator(options), options, notify };
}

beforeEach(() => {
  __resetDesktopBridgeForTests();
});

/* -------------------------------------------------------------------------- */
/* Guard clauses                                                             */
/* -------------------------------------------------------------------------- */

describe('AutoSyncCoordinator — guard clauses', () => {
  it('never touches the archive in a browser build', async () => {
    const requestTicket = vi.fn();
    const downloadFile = vi.fn();
    const { coordinator } = harness({
      isDesktop: () => false,
      requestTicket,
      downloadFile,
    });

    const outcome = await coordinator.handleTaskUpdate(makeTask());

    expect(outcome).toBe('ignored-web');
    expect(requestTicket).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it('ignores non-terminal and non-completed statuses', async () => {
    const requestTicket = vi.fn();
    const { coordinator } = harness({ requestTicket });

    for (const status of ['queued', 'running', 'muxing', 'failed', 'cancelled'] as const) {
      await expect(coordinator.handleTaskUpdate(makeTask({ status }))).resolves.toBe(
        'ignored-not-completed',
      );
    }
    expect(requestTicket).not.toHaveBeenCalled();
  });

  it('does nothing while 录制完成后自动同步到本地 is off', async () => {
    const requestTicket = vi.fn();
    const downloadFile = vi.fn();
    const { coordinator } = harness({
      readSettings: async () => ({
        downloadDir: 'C:\\archive',
        playerKind: null,
        playerPath: null,
        autoSyncDownloads: false,
        minimizeToTray: true,
        launchAtLogin: false,
      }),
      requestTicket,
      downloadFile,
    });

    await expect(coordinator.handleTaskUpdate(makeTask())).resolves.toBe('ignored-disabled');
    expect(requestTicket).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
    // Not consumed: turning the switch on later must still sync this task.
    expect(coordinator.getAttemptedKeys()).toEqual([]);
  });

  it('honours a settings change without a re-read (drawer toggle)', async () => {
    const requestTicket = vi.fn(async () => TICKET);
    const readSettings = vi.fn(async () => null);
    const { coordinator } = harness({ readSettings, requestTicket });

    // No settings yet → nothing can happen.
    await expect(coordinator.handleTaskUpdate(makeTask())).resolves.toBe('ignored-no-settings');

    // The drawer's `desktopSettings.subscribe` push lands here.
    coordinator.setSettings({
      downloadDir: 'C:\\archive',
      playerKind: null,
      playerPath: null,
      autoSyncDownloads: true,
      minimizeToTray: true,
      launchAtLogin: false,
    });

    await expect(coordinator.handleTaskUpdate(makeTask())).resolves.toBe('downloaded');
    expect(requestTicket).toHaveBeenCalledTimes(1);
    expect(readSettings).toHaveBeenCalledTimes(1);
  });
});

/* -------------------------------------------------------------------------- */
/* Happy path + idempotency                                                  */
/* -------------------------------------------------------------------------- */

describe('AutoSyncCoordinator — completed task', () => {
  it('requests exactly one ticket and one desktop download, then stops', async () => {
    const requestTicket = vi.fn(async () => TICKET);
    const downloadFile = vi.fn(async () => ({
      id: 'download-1',
      savedPath: 'C:\\archive\\客厅直播.mp4',
      sizeBytes: 2048,
      fileName: '客厅直播.mp4',
    }));
    const { coordinator, notify } = harness({ requestTicket, downloadFile });

    const outcome = await coordinator.handleTaskUpdate(makeTask());

    expect(outcome).toBe('downloaded');
    expect(requestTicket).toHaveBeenCalledTimes(1);
    expect(requestTicket).toHaveBeenCalledWith('file-1');
    expect(downloadFile).toHaveBeenCalledTimes(1);
    expect(downloadFile).toHaveBeenCalledWith({
      url: TICKET.url,
      fileName: TICKET.fileName,
      ticket: TICKET.ticket,
      saveDir: 'C:\\Users\\me\\Videos\\StreamForge',
    });
    expect(notify.success).toHaveBeenCalledWith('已自动同步到本地', 'C:\\archive\\客厅直播.mp4');
    expect(notify.error).not.toHaveBeenCalled();
  });

  it('syncs the first completion frame even if a REST refresh already cached it', async () => {
    const requestTicket = vi.fn(async () => TICKET);
    const { coordinator } = harness({ requestTicket });
    const consumeFrame: Parameters<typeof onTaskUpdate>[0] =
      coordinator.handleTaskUpdate.bind(coordinator);

    await consumeFrame(makeTask(), makeTask());

    expect(requestTicket.mock.calls).toEqual([['file-1']]);
  });

  it('is idempotent across replayed completion frames', async () => {
    const requestTicket = vi.fn(async () => TICKET);
    const downloadFile = vi.fn(async () => ({
      id: 'download-1',
      savedPath: 'C:\\archive\\a.mp4',
      sizeBytes: 1,
      fileName: 'a.mp4',
    }));
    const { coordinator } = harness({ requestTicket, downloadFile });

    expect(await coordinator.handleTaskUpdate(makeTask())).toBe('downloaded');
    expect(await coordinator.handleTaskUpdate(makeTask())).toBe('ignored-duplicate');

    expect(requestTicket).toHaveBeenCalledTimes(1);
    expect(downloadFile).toHaveBeenCalledTimes(1);
  });

  it('does not start two downloads when two frames land in the same tick', async () => {
    // A gate the ticket call blocks on, so both frames are in flight at once.
    // (`Promise.withResolvers` is ES2024; this suite targets ES2022.)
    let openGate = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });

    const requestTicket = vi.fn(async () => {
      await gate;
      return TICKET;
    });
    const downloadFile = vi.fn(async () => ({
      id: 'download-1',
      savedPath: 'C:\\archive\\a.mp4',
      sizeBytes: 1,
      fileName: 'a.mp4',
    }));
    const { coordinator } = harness({ requestTicket, downloadFile });

    const first = coordinator.handleTaskUpdate(makeTask());
    const second = coordinator.handleTaskUpdate(makeTask());

    // Let both calls pass the (async) settings read before the gate opens.
    await Promise.resolve();
    await Promise.resolve();
    openGate();

    await expect(first).resolves.toBe('downloaded');
    await expect(second).resolves.toBe('ignored-duplicate');

    expect(requestTicket).toHaveBeenCalledTimes(1);
    expect(downloadFile).toHaveBeenCalledTimes(1);
  });

  it('does not download the same file twice within a recording attempt', async () => {
    const requestTicket = vi.fn(async () => TICKET);
    const downloadFile = vi.fn(async () => ({
      id: 'download-1',
      savedPath: 'C:\\archive\\a.mp4',
      sizeBytes: 1,
      fileName: 'a.mp4',
    }));
    const { coordinator } = harness({ requestTicket, downloadFile });

    await coordinator.handleTaskUpdate(makeTask());
    // Even if file resolution returns the same artefact for a second task.
    const duplicateFile = await coordinator.handleTaskUpdate(makeTask({ id: 'task-2' }));

    expect(duplicateFile).toBe('ignored-duplicate');
    expect(requestTicket).toHaveBeenCalledTimes(1);
    expect(downloadFile).toHaveBeenCalledTimes(1);
  });

  it('syncs the new recording when a retry reuses the task and file IDs', async () => {
    const requestTicket = vi.fn(async () => TICKET);
    const { coordinator } = harness({ requestTicket });

    expect(await coordinator.handleTaskUpdate(makeTask({ retryCount: 0 }))).toBe('downloaded');

    const retry = makeTask({ retryCount: 1 });
    await expect(coordinator.handleTaskUpdate(retry)).resolves.toBe('downloaded');
    await expect(coordinator.handleTaskUpdate(retry)).resolves.toBe('ignored-duplicate');
    expect(requestTicket).toHaveBeenCalledTimes(2);
  });
});

/* -------------------------------------------------------------------------- */
/* Safe skips                                                                */
/* -------------------------------------------------------------------------- */

describe('AutoSyncCoordinator — safe skips', () => {
  it('skips quietly when the server has not registered a file yet', async () => {
    const requestTicket = vi.fn();
    const downloadFile = vi.fn();
    const { coordinator, notify } = harness({
      resolveFileForTask: async () => null,
      requestTicket,
      downloadFile,
    });

    await expect(coordinator.handleTaskUpdate(makeTask())).resolves.toBe('skipped-no-file');
    expect(requestTicket).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();
    expect(notify.success).not.toHaveBeenCalled();
  });

  it('retries a skipped task a bounded number of times, then gives up', async () => {
    let filesReady = false;
    const requestTicket = vi.fn(async () => TICKET);
    const downloadFile = vi.fn(async () => ({
      id: 'download-1',
      savedPath: 'C:\\archive\\a.mp4',
      sizeBytes: 1,
      fileName: 'a.mp4',
    }));
    const { coordinator } = harness({
      // The file row has not been written yet on the first frames.
      resolveFileForTask: async () => (filesReady ? makeFile() : null),
      requestTicket,
      downloadFile,
    });

    // A skip is retryable, so the same task is reconsidered while it is capped.
    await expect(coordinator.handleTaskUpdate(makeTask())).resolves.toBe('skipped-no-file');
    await expect(coordinator.handleTaskUpdate(makeTask())).resolves.toBe('skipped-no-file');
    expect(requestTicket).not.toHaveBeenCalled();

    // Third attempt lands after the file is registered → it syncs.
    filesReady = true;
    await expect(coordinator.handleTaskUpdate(makeTask())).resolves.toBe('downloaded');
    expect(downloadFile).toHaveBeenCalledTimes(1);

    // Once something was actually downloaded the task is never reconsidered.
    await expect(coordinator.handleTaskUpdate(makeTask())).resolves.toBe('ignored-duplicate');
    expect(downloadFile).toHaveBeenCalledTimes(1);
  });

  it('stops retrying a task that never gets a file', async () => {
    const resolveFileForTask = vi.fn(async () => null);
    const { coordinator } = harness({ resolveFileForTask });

    for (let index = 0; index < 10; index += 1) {
      await coordinator.handleTaskUpdate(makeTask());
    }

    // MAX_SKIP_ATTEMPTS (3) probes at most; polling afterwards is a no-op.
    expect(resolveFileForTask.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('warns (instead of guessing a path) when no archive directory exists', async () => {
    const requestTicket = vi.fn();
    const downloadFile = vi.fn();
    const { coordinator, notify } = harness({
      readSettings: async () => ({
        downloadDir: null,
        playerKind: null,
        playerPath: null,
        autoSyncDownloads: true,
        minimizeToTray: true,
        launchAtLogin: false,
      }),
      defaultDownloadDir: async () => null,
      requestTicket,
      downloadFile,
    });

    await expect(coordinator.handleTaskUpdate(makeTask())).resolves.toBe(
      'skipped-no-directory',
    );
    expect(requestTicket).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(notify.warning).toHaveBeenCalledTimes(1);
  });

  it('falls back to the platform default directory when downloadDir is null', async () => {
    const downloadFile = vi.fn(async () => ({
      id: 'download-1',
      savedPath: 'C:\\Users\\me\\Videos\\StreamForge\\a.mp4',
      sizeBytes: 1,
      fileName: 'a.mp4',
    }));
    const { coordinator } = harness({
      readSettings: async () => ({
        downloadDir: null,
        playerKind: null,
        playerPath: null,
        autoSyncDownloads: true,
        minimizeToTray: true,
        launchAtLogin: false,
      }),
      downloadFile,
    });

    await expect(coordinator.handleTaskUpdate(makeTask())).resolves.toBe('downloaded');
    expect(downloadFile).toHaveBeenCalledWith(
      expect.objectContaining({ saveDir: 'C:\\Users\\me\\Videos\\StreamForge' }),
    );
  });

  it('reports a ticket failure once and never retries the same task', async () => {
    const requestTicket = vi.fn(async () => {
      throw new Error('票据已过期');
    });
    const downloadFile = vi.fn();
    const { coordinator, notify } = harness({ requestTicket, downloadFile });

    await expect(coordinator.handleTaskUpdate(makeTask())).resolves.toBe('failed');
    expect(notify.error).toHaveBeenCalledWith('自动同步失败', '票据已过期');
    expect(downloadFile).not.toHaveBeenCalled();

    await expect(coordinator.handleTaskUpdate(makeTask())).resolves.toBe('ignored-duplicate');
    expect(requestTicket).toHaveBeenCalledTimes(1);
  });

  it('reports a bridge rejection from downloadFile verbatim', async () => {
    const downloadFile = vi.fn(async () => {
      throw new Error('The download folder must be an absolute path.');
    });
    const { coordinator, notify } = harness({ downloadFile });

    await expect(coordinator.handleTaskUpdate(makeTask())).resolves.toBe('failed');
    expect(notify.error).toHaveBeenCalledWith(
      '自动同步失败',
      'The download folder must be an absolute path.',
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Mount point                                                               */
/* -------------------------------------------------------------------------- */

describe('startAutoSync', () => {
  it('is a no-op unsubscribe in a plain browser (no Electron bridge)', () => {
    expect(isDesktop()).toBe(false);
    const stop = startAutoSync();
    expect(typeof stop).toBe('function');
    expect(() => stop()).not.toThrow();
  });
});
