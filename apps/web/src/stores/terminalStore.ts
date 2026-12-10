/**
 * `terminalStore` — per-task bounded log buffers.
 *
 * Every task keeps a **fixed-size 1000 line ring buffer**. Appending a chunk
 * overwrites the oldest lines, so memory is bounded by
 * `tasks × 1000 × line length` no matter how long a recording runs, and the
 * virtualised terminal can address any line by absolute index.
 *
 * The store is deliberately outside React state for the hot path: WS frames can
 * arrive dozens of times per second, and copying a 1000-element array per frame
 * would thrash the GC. Instead lines live in a mutable ring and subscribers are
 * notified with a monotonically increasing `version`; only the terminal view
 * subscribes, and it re-renders on its own.
 */

import { create } from 'zustand';

/** Hard cap per task, mirroring the server's `MAX_LOG_LINES`. */
export const MAX_LOG_LINES = 1000;

export interface TaskLogBuffer {
  readonly taskId: string;
  /** Absolute index of the oldest retained line (grows forever). */
  startIndex: number;
  /** Number of retained lines (`<= MAX_LOG_LINES`). */
  size: number;
  /** Bumped on every mutation so the view knows to re-read. */
  version: number;
  /** Monotonic counter of every line ever appended, for "new output" affordances. */
  totalAppended: number;
  /** `true` once a `log_snapshot` has replaced the buffer. */
  hasSnapshot: boolean;
}

/** Ring storage, kept outside the zustand state object on purpose. */
const rings = new Map<string, string[]>();

/** Live buffer metadata, mirrored into the store for cheap subscription. */
const meta = new Map<string, TaskLogBuffer>();

type Listener = (taskId: string, buffer: TaskLogBuffer) => void;
const listeners = new Set<Listener>();

const EMPTY_BUFFER: TaskLogBuffer = Object.freeze({
  taskId: '',
  startIndex: 0,
  size: 0,
  version: 0,
  totalAppended: 0,
  hasSnapshot: false,
});

function ensureRing(taskId: string): string[] {
  let ring = rings.get(taskId);
  if (ring === undefined) {
    ring = [];
    rings.set(taskId, ring);
  }
  return ring;
}

function ensureMeta(taskId: string): TaskLogBuffer {
  let entry = meta.get(taskId);
  if (entry === undefined) {
    entry = { ...EMPTY_BUFFER, taskId };
    meta.set(taskId, entry);
  }
  return entry;
}

function notify(taskId: string): void {
  const entry = meta.get(taskId);
  if (entry === undefined) return;
  for (const listener of Array.from(listeners)) {
    try {
      listener(taskId, entry);
    } catch {
      /* a broken subscriber must not stop the stream */
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Mutations                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Replace a task's buffer (server `log_snapshot`).
 *
 * Only the **last** {@link MAX_LOG_LINES} lines are kept when the server sends
 * more, matching what the ring could hold anyway.
 */
export function replaceTaskLog(taskId: string, lines: readonly string[]): void {
  const ring = ensureRing(taskId);
  const slice = lines.length > MAX_LOG_LINES ? lines.slice(lines.length - MAX_LOG_LINES) : lines;

  ring.length = 0;
  for (const line of slice) ring.push(line);

  const previous = ensureMeta(taskId);
  const next: TaskLogBuffer = {
    taskId,
    startIndex: Math.max(0, lines.length - slice.length),
    size: ring.length,
    version: previous.version + 1,
    totalAppended: previous.totalAppended + ring.length,
    hasSnapshot: true,
  };
  meta.set(taskId, next);
  notify(taskId);
}

/** Append incremental lines (server `log_chunk`), overwriting the oldest. */
export function appendTaskLog(taskId: string, lines: readonly string[]): void {
  if (lines.length === 0) return;
  const ring = ensureRing(taskId);

  if (lines.length >= MAX_LOG_LINES) {
    const slice = lines.slice(lines.length - MAX_LOG_LINES);
    ring.length = 0;
    for (const line of slice) ring.push(line);
    const previous = ensureMeta(taskId);
    meta.set(taskId, {
      taskId,
      startIndex: previous.startIndex + previous.size + (lines.length - slice.length),
      size: ring.length,
      version: previous.version + 1,
      totalAppended: previous.totalAppended + lines.length,
      hasSnapshot: previous.hasSnapshot,
    });
    notify(taskId);
    return;
  }

  for (const line of lines) {
    if (ring.length < MAX_LOG_LINES) {
      ring.push(line);
    } else {
      ring.shift();
      ring.push(line);
    }
  }

  const previous = ensureMeta(taskId);
  const overflow = Math.max(0, previous.size + lines.length - MAX_LOG_LINES);
  meta.set(taskId, {
    taskId,
    startIndex: previous.startIndex + overflow,
    size: ring.length,
    version: previous.version + 1,
    totalAppended: previous.totalAppended + lines.length,
    hasSnapshot: previous.hasSnapshot,
  });
  notify(taskId);
}

/** Drop a task's buffer (task deleted, page closed without tabs). */
export function clearTaskLog(taskId: string): void {
  rings.delete(taskId);
  meta.delete(taskId);
  notify(taskId);
}

/** Read one line by absolute index; `undefined` when it has been evicted. */
export function getTaskLogLine(taskId: string, absoluteIndex: number): string | undefined {
  const entry = meta.get(taskId);
  const ring = rings.get(taskId);
  if (entry === undefined || ring === undefined) return undefined;
  const offset = absoluteIndex - entry.startIndex;
  if (offset < 0 || offset >= ring.length) return undefined;
  return ring[offset];
}

/** Snapshot the retained lines (used by copy-to-clipboard and tests). */
export function getTaskLogLines(taskId: string): string[] {
  const ring = rings.get(taskId);
  return ring === undefined ? [] : ring.slice();
}

export function getTaskLogMeta(taskId: string): TaskLogBuffer {
  return meta.get(taskId) ?? { ...EMPTY_BUFFER, taskId };
}

/** Subscribe to any buffer mutation. Returns an unsubscribe function. */
export function subscribeTaskLog(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/* -------------------------------------------------------------------------- */
/* React-facing store                                                         */
/* -------------------------------------------------------------------------- */

export interface TerminalState {
  /** Metadata for every buffered task; the terminal tab bar reads this. */
  buffers: Record<string, TaskLogBuffer>;
  /** Task ids currently open as terminal tabs (session-only). */
  openTabs: string[];
  /** The tab being displayed. */
  activeTaskId: string | null;
  /** `true` when the terminal dock is expanded. */
  collapsed: boolean;

  openTab: (taskId: string) => void;
  closeTab: (taskId: string) => void;
  setActiveTab: (taskId: string) => void;
  setCollapsed: (collapsed: boolean) => void;
  toggleCollapsed: () => void;
  /** Pull fresh metadata into the store after a direct ring mutation. */
  syncMeta: (taskId: string) => void;
  /** Force a re-read of a task's metadata (used by the WS bridge). */
  markDirty: (taskId: string) => void;
}

export const useTerminalStore = create<TerminalState>((set, get) => ({
  buffers: {},
  openTabs: [],
  activeTaskId: null,
  collapsed: true,

  openTab: (taskId) => {
    const { openTabs } = get();
    const entry = ensureMeta(taskId);
    if (openTabs.includes(taskId)) {
      set({ activeTaskId: taskId, collapsed: false });
      return;
    }
    set({
      openTabs: [...openTabs, taskId],
      activeTaskId: taskId,
      collapsed: false,
      buffers: { ...get().buffers, [taskId]: entry },
    });
  },

  closeTab: (taskId) => {
    const { openTabs, buffers, activeTaskId } = get();
    const nextTabs = openTabs.filter((id) => id !== taskId);
    const nextBuffers = { ...buffers };
    delete nextBuffers[taskId];
    let nextActive = activeTaskId;
    if (activeTaskId === taskId) {
      nextActive = nextTabs[nextTabs.length - 1] ?? null;
    }
    set({
      openTabs: nextTabs,
      buffers: nextBuffers,
      activeTaskId: nextActive,
      collapsed: nextTabs.length === 0 ? true : get().collapsed,
    });
  },

  setActiveTab: (taskId) => set({ activeTaskId: taskId, collapsed: false }),

  setCollapsed: (collapsed) => set({ collapsed }),

  toggleCollapsed: () => set({ collapsed: !get().collapsed }),

  syncMeta: (taskId) => {
    const entry = ensureMeta(taskId);
    set({ buffers: { ...get().buffers, [taskId]: entry } });
  },

  markDirty: (taskId) => {
    const entry = ensureMeta(taskId);
    set({ buffers: { ...get().buffers, [taskId]: entry } });
  },
}));

/**
 * Bridge from the non-React ring into the zustand metadata map.
 *
 * Called once at app boot. Keeping it separate means `wsClient` can push lines
 * without importing zustand (and therefore without any React coupling).
 */
export function connectTerminalStore(): () => void {
  return subscribeTaskLog((taskId, buffer) => {
    const state = useTerminalStore.getState();
    // Only tasks with an open tab need to appear in React state; everything else
    // stays in the ring until the user opens it.
    if (!state.openTabs.includes(taskId)) return;
    useTerminalStore.setState({ buffers: { ...state.buffers, [taskId]: buffer } });
  });
}

/** Test helper: wipe every buffer, tab and listener. */
export function __resetTerminalForTests(): void {
  rings.clear();
  meta.clear();
  listeners.clear();
  useTerminalStore.setState({ buffers: {}, openTabs: [], activeTaskId: null, collapsed: true });
}
