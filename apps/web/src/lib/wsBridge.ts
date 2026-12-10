/**
 * `wsBridge` — connects the singleton WebSocket to the rest of the app.
 *
 * Responsibilities (deliberately narrow):
 *   - push `task_update` frames into the TanStack Query cache so the task list
 *     updates without a refetch, and invalidate the aggregate queries
 *     (`stats`, `usage`) that a single frame cannot patch;
 *   - push `log_snapshot` / `log_chunk` into the ring buffer in `terminalStore`;
 *   - expose a `task_update` stream so pages can react (toasts on failure).
 *
 * It owns no React state: it is started once from `main.tsx` and stopped on
 * teardown. Every subscription it makes is returned and released.
 */

import type { QueryClient } from '@tanstack/react-query';
import type { TaskRecord, WsServerMessage } from '@m3u8-studio/shared';

import { getWsClient, type WsConnectionState } from './wsClient';
import { queryKeys } from './queryClient';
import { appendTaskLog, replaceTaskLog } from '@/stores/terminalStore';

export interface WsBridgeOptions {
  queryClient: QueryClient;
  /** Called for every `task_update` (status transitions drive toasts). */
  onTaskUpdate?: (task: TaskRecord, previous: TaskRecord | undefined) => void;
  /** Called for every `task_update`; cheap file-size frames. */
  onFileSize?: (taskId: string, formattedSize: string) => void;
  onStateChange?: (state: WsConnectionState) => void;
}

type TaskUpdateListener = (task: TaskRecord, previous: TaskRecord | undefined) => void;
const taskUpdateListeners = new Set<TaskUpdateListener>();

/**
 * Subscribe to authoritative task updates.
 *
 * Pages use this instead of duplicating the WS wiring; the returned function
 * must be called on unmount (it removes exactly one listener).
 */
export function onTaskUpdate(listener: TaskUpdateListener): () => void {
  taskUpdateListeners.add(listener);
  return () => {
    taskUpdateListeners.delete(listener);
  };
}

/** Live per-task output size, keyed by task id (updated from `file_size_update`). */
const fileSizes = new Map<string, string>();
const fileSizeListeners = new Set<(taskId: string, formattedSize: string) => void>();

export function getFileSizeLabel(taskId: string): string | undefined {
  return fileSizes.get(taskId);
}

export function onFileSizeUpdate(listener: (taskId: string, formattedSize: string) => void): () => void {
  fileSizeListeners.add(listener);
  return () => {
    fileSizeListeners.delete(listener);
  };
}

/* -------------------------------------------------------------------------- */
/* Cache patching                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Replace a task inside every cached list that contains it.
 *
 * Writing through the cache (instead of invalidating) keeps the list stable
 * while a download is running at several updates per second — no flicker, no
 * refetch storm. Aggregate queries are invalidated instead, throttled by the
 * scheduler inside TanStack Query.
 */
function patchTaskInCaches(queryClient: QueryClient, task: TaskRecord): TaskRecord | undefined {
  let previous: TaskRecord | undefined;

  queryClient.setQueriesData<TaskRecord[]>({ queryKey: queryKeys.tasks.all }, (current) => {
    if (!Array.isArray(current)) return current;
    const index = current.findIndex((item) => item.id === task.id);
    if (index === -1) return current;
    const existing = current[index];
    if (existing !== undefined) previous = existing;
    const next = current.slice();
    next[index] = task;
    return next;
  });

  // The admin monitoring view keeps its own list under a different root key.
  queryClient.setQueriesData<TaskRecord[]>({ queryKey: ['admin', 'tasks'] }, (current) => {
    if (!Array.isArray(current)) return current;
    const index = current.findIndex((item) => item.id === task.id);
    if (index === -1) return current;
    const next = current.slice();
    next[index] = task;
    return next;
  });

  // Detail caches.
  queryClient.setQueryData<TaskRecord>(queryKeys.tasks.detail(task.id), (current) =>
    current === undefined ? current : task,
  );

  return previous;
}

/** Queries whose value is an aggregate over many tasks; refresh them lazily. */
function invalidateAggregates(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.stats });
  void queryClient.invalidateQueries({ queryKey: queryKeys.auth.quota });
  void queryClient.invalidateQueries({ queryKey: queryKeys.files.usage });
}

/* -------------------------------------------------------------------------- */
/* Bridge lifecycle                                                          */
/* -------------------------------------------------------------------------- */

let teardown: (() => void) | null = null;

/**
 * Attach the WS client to the query cache + terminal ring buffer.
 *
 * Idempotent: calling it twice returns immediately, so React 19 StrictMode's
 * double mount cannot create two sockets.
 */
export function startWsBridge(options: WsBridgeOptions): () => void {
  if (teardown !== null) return teardown;

  const { queryClient } = options;
  const client = getWsClient();

  let statsTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleAggregateRefresh = (): void => {
    if (statsTimer !== null) return;
    statsTimer = setTimeout(() => {
      statsTimer = null;
      invalidateAggregates(queryClient);
    }, 1500);
  };

  const removeHandlers = client.addHandlers({
    onStateChange: (state) => {
      options.onStateChange?.(state);
      // A reconnect may have missed frames while we were offline.
      if (state === 'open') {
        void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
        scheduleAggregateRefresh();
      }
    },

    onMessage: (message: WsServerMessage) => {
      // Central place to observe every frame (devtools, debugging).
      if (import.meta.env.DEV && message.type === 'error') {
        console.warn('[ws] server error', message.code, message.message);
      }
    },

    onLogSnapshot: (taskId, lines) => {
      replaceTaskLog(taskId, lines);
    },

    onLogChunk: (taskId, lines) => {
      appendTaskLog(taskId, lines);
    },

    onTaskUpdate: (task) => {
      const previous = patchTaskInCaches(queryClient, task);
      for (const listener of Array.from(taskUpdateListeners)) {
        try {
          listener(task, previous);
        } catch {
          /* a broken listener must not stop the stream */
        }
      }
      options.onTaskUpdate?.(task, previous);
      // Only transitions that change the aggregate picture need a refresh.
      if (previous === undefined || previous.status !== task.status) {
        scheduleAggregateRefresh();
      }
    },

    onFileSizeUpdate: (update) => {
      fileSizes.set(update.taskId, update.formattedSize);
      for (const listener of Array.from(fileSizeListeners)) {
        try {
          listener(update.taskId, update.formattedSize);
        } catch {
          /* ignore */
        }
      }
      options.onFileSize?.(update.taskId, update.formattedSize);
    },

    onError: (code, message) => {
      if (import.meta.env.DEV) console.warn('[ws] protocol error', code, message);
    },
  });

  client.start();

  teardown = () => {
    removeHandlers();
    if (statsTimer !== null) {
      clearTimeout(statsTimer);
      statsTimer = null;
    }
    client.stop();
    taskUpdateListeners.clear();
    fileSizeListeners.clear();
    fileSizes.clear();
    teardown = null;
  };

  return teardown;
}

/**
 * Drop cached knowledge about tasks that no longer exist (deleted, or filtered
 * out of the server's answer).
 */
export function forgetTaskCache(taskId: string): void {
  fileSizes.delete(taskId);
}
