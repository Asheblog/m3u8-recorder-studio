/**
 * Desktop self-update state (renderer side).
 *
 * The Electron main process owns the real updater; this store mirrors its state
 * so any surface (titlebar pill, settings drawer, upgrade dialog) reads one
 * consistent snapshot.
 *
 * Two behaviours matter for the user request「提示要进行升级」:
 *
 * 1. **Proactive prompt.** `connectDesktopUpdater()` opens the dialog by itself
 *    the first time a newer version appears — no click required, and only once
 *    per version so a "later" answer is not punished by a nagging loop.
 * 2. **Honest degradation.** In a browser, or against an older main process that
 *    has no updater, every action resolves to a no-op and `isSupported()` is
 *    `false`, so callers hide the surface instead of showing a dead button.
 */

import { create } from 'zustand';

import { desktopUpdater } from '@/lib/desktopBridge';
import type { DesktopUpdateState } from '@/types/desktop';
import { toast } from '@/stores/uiStore';

const SKIPPED_VERSION_KEY = 'sf_skipped_update_version';

function readSkippedVersion(): string | null {
  try {
    const value = window.localStorage.getItem(SKIPPED_VERSION_KEY);
    return value !== null && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function writeSkippedVersion(version: string | null): void {
  try {
    if (version === null) window.localStorage.removeItem(SKIPPED_VERSION_KEY);
    else window.localStorage.setItem(SKIPPED_VERSION_KEY, version);
  } catch {
    /* private mode / storage disabled: the skip is session-only */
  }
}

export interface UpdateStoreState {
  state: DesktopUpdateState | null;
  dialogOpen: boolean;
  /** Version the user asked not to be reminded about again. */
  skippedVersion: string | null;
  /** Version this session already prompted for (prevents a prompt loop). */
  promptedVersion: string | null;
  busy: boolean;
}

export interface UpdateStoreActions {
  openDialog: () => void;
  closeDialog: () => void;
  skipVersion: (version: string) => void;
  checkNow: (options?: { manual?: boolean }) => Promise<void>;
  startDownload: () => Promise<void>;
  cancelDownload: () => Promise<void>;
  installNow: () => Promise<void>;
}

export const useUpdateStore = create<UpdateStoreState & UpdateStoreActions>((set, get) => ({
  state: null,
  dialogOpen: false,
  skippedVersion: readSkippedVersion(),
  promptedVersion: null,
  busy: false,

  openDialog: () => set({ dialogOpen: true }),

  closeDialog: () => set({ dialogOpen: false }),

  skipVersion: (version) => {
    writeSkippedVersion(version);
    set({ skippedVersion: version, dialogOpen: false });
  },

  checkNow: async (options = {}) => {
    if (get().busy) return;
    set({ busy: true });
    try {
      const next = await desktopUpdater.check();
      if (next !== null) set({ state: next });
      if (next === null) {
        if (options.manual === true) {
          toast.error('检查更新失败', '当前客户端不支持在线升级或暂时无法连接更新服务器');
        }
        return;
      }
      if (next.status === 'available' || next.status === 'downloaded') {
        set({ dialogOpen: true, promptedVersion: next.latestVersion });
        return;
      }
      if (options.manual === true) {
        if (next.status === 'up-to-date') {
          toast.success('当前已是最新版本', `v${next.currentVersion}`);
        } else if (next.status === 'error') {
          toast.error('检查更新失败', next.error ?? undefined);
        }
      }
    } finally {
      set({ busy: false });
    }
  },

  startDownload: async () => {
    if (get().busy) return;
    set({ busy: true });
    try {
      const next = await desktopUpdater.download();
      if (next !== null) set({ state: next });
      if (next?.status === 'downloaded') {
        toast.success('更新已下载', `v${next.latestVersion ?? ''} · 新版本已就绪`);
      } else if (next?.status === 'error') {
        toast.error('下载更新失败', next.error ?? undefined);
      }
    } finally {
      set({ busy: false });
    }
  },

  cancelDownload: async () => {
    const cancelled = await desktopUpdater.cancelDownload();
    const next = await desktopUpdater.getState();
    if (next !== null) set({ state: next });
    if (cancelled) toast.info('已取消下载');
  },

  installNow: async () => {
    if (get().busy) return;
    const portable = get().state?.installKind === 'portable';
    set({ busy: true });
    try {
      if (!(await desktopUpdater.install())) {
        toast.error(portable ? '无法打开更新文件夹' : '无法启动安装程序', '请稍后重试，或前往发布页手动下载');
      }
    } finally {
      set({ busy: false });
    }
  },
}));

/** Test hook: restore the initial shape between cases. */
export function __resetUpdateStoreForTests(): void {
  try {
    window.localStorage.removeItem(SKIPPED_VERSION_KEY);
  } catch {
    /* ignore */
  }
  useUpdateStore.setState({
    state: null,
    dialogOpen: false,
    skippedVersion: null,
    promptedVersion: null,
    busy: false,
  });
}

/**
 * Wire the main-process updater into the store.
 *
 * @returns An unsubscribe function (no-op in a browser or older client).
 */
export function connectDesktopUpdater(): () => void {
  if (!desktopUpdater.isSupported()) return () => undefined;

  const apply = (next: DesktopUpdateState | null): void => {
    if (next === null) return;
    useUpdateStore.setState({ state: next });

    // Proactively prompt once per discovered version. A skipped version stays
    // silent, and `promptedVersion` stops a re-render storm from re-opening the
    // dialog the user just dismissed.
    if (next.status !== 'available' && next.status !== 'downloaded') return;
    const latest = next.latestVersion;
    if (latest === null) return;
    const { skippedVersion, promptedVersion } = useUpdateStore.getState();
    if (latest === skippedVersion || latest === promptedVersion) return;
    useUpdateStore.setState({ promptedVersion: latest, dialogOpen: true });
  };

  let connected = true;
  let receivedEvent = false;
  const unsubscribe = desktopUpdater.onStateChange((next) => {
    receivedEvent = true;
    apply(next);
  });
  void desktopUpdater.getState().then((next) => {
    if (connected && !receivedEvent) apply(next);
  });

  return () => {
    connected = false;
    unsubscribe();
    useUpdateStore.setState({ state: null, dialogOpen: false });
  };
}
