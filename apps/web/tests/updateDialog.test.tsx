/**
 * `UpdateDialog` + `connectDesktopUpdater()` wiring.
 *
 * The dialog is the user-facing half of the self-updater. These tests drive it
 * through the public store/bridge seam (never the internal setState) so they
 * prove the real behaviours the request asked for: an update is proactively
 * announced, a skipped version stays silent, and each action reaches the main
 * process exactly once.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { UpdateDialog } from '@/components/layout/UpdateDialog';
import { __resetDesktopBridgeForTests } from '@/lib/desktopBridge';
import { __resetUiForTests } from '@/stores/uiStore';
import { __resetUpdateStoreForTests, connectDesktopUpdater, useUpdateStore } from '@/stores/updateStore';
import type { DesktopUpdateState, StreamForgeDesktopBridge } from '@/types/desktop';

const AVAILABLE: DesktopUpdateState = {
  status: 'available',
  currentVersion: '0.1.0',
  installKind: 'nsis',
  latestVersion: '2.3.0',
  releaseName: 'StreamForge 2.3.0',
  releaseNotes: '新增 IPTV 快速验源与在线升级',
  releaseUrl: 'https://github.com/Asheblog/m3u8-recorder-studio/releases/tag/v2.3.0',
  publishedAt: '2026-01-01T00:00:00Z',
  assetName: 'StreamForge-Setup-2.3.0-x64.exe',
  totalBytes: 1000,
  downloadedBytes: 0,
  percent: null,
  downloadedPath: null,
  error: null,
  lastCheckedAt: '2026-01-01T00:00:00Z',
};

interface UpdaterHandles {
  getUpdateState: ReturnType<typeof vi.fn>;
  checkForUpdates: ReturnType<typeof vi.fn>;
  downloadUpdate: ReturnType<typeof vi.fn>;
  cancelUpdateDownload: ReturnType<typeof vi.fn>;
  installUpdate: ReturnType<typeof vi.fn>;
  /** Fire the registered onUpdateStateChange listener (as the main process would). */
  broadcast: (state: DesktopUpdateState) => void;
}

function installUpdaterBridge(
  initialState: DesktopUpdateState = AVAILABLE,
  overrides: Partial<Record<string, unknown>> = {},
): UpdaterHandles {
  let listener: ((state: DesktopUpdateState) => void) | null = null;

  const getUpdateState = vi.fn(async () => initialState);
  const checkForUpdates = vi.fn(async () => initialState);
  const downloadUpdate = vi.fn(async () => ({ ...initialState, status: 'downloaded' as const }));
  const cancelUpdateDownload = vi.fn(async () => true);
  const installUpdate = vi.fn(async () => undefined);
  const onUpdateStateChange = vi.fn((cb: (state: DesktopUpdateState) => void) => {
    listener = cb;
    return () => {
      listener = null;
    };
  });

  window.streamForgeDesktop = {
    isDesktop: true,
    version: '0.1.0',
    getUpdateState,
    checkForUpdates,
    downloadUpdate,
    cancelUpdateDownload,
    installUpdate,
    onUpdateStateChange,
    ...overrides,
  } as unknown as StreamForgeDesktopBridge;

  return {
    getUpdateState,
    checkForUpdates,
    downloadUpdate,
    cancelUpdateDownload,
    installUpdate,
    broadcast: (state) => listener?.(state),
  };
}

/** Connect the updater and flush the initial `getState()` microtask chain. */
async function connect(): Promise<() => void> {
  let stop: () => void = () => undefined;
  await act(async () => {
    stop = connectDesktopUpdater();
    await Promise.resolve();
    await Promise.resolve();
  });
  return stop;
}

let stopUpdater: () => void = () => undefined;

beforeEach(() => {
  __resetUiForTests();
  __resetDesktopBridgeForTests();
  __resetUpdateStoreForTests();
});

afterEach(() => {
  cleanup();
  stopUpdater();
  stopUpdater = () => undefined;
  delete window.streamForgeDesktop;
  __resetDesktopBridgeForTests();
  __resetUpdateStoreForTests();
  __resetUiForTests();
});

describe('UpdateDialog — proactive prompt', () => {
  it('keeps the newest broadcast when the initial IPC snapshot arrives late', async () => {
    let resolveSnapshot!: (state: DesktopUpdateState) => void;
    const snapshot = new Promise<DesktopUpdateState>((resolve) => { resolveSnapshot = resolve; });
    const handles = installUpdaterBridge(AVAILABLE, { getUpdateState: () => snapshot });
    render(<UpdateDialog />);
    stopUpdater = await connect();

    await act(async () => {
      handles.broadcast({ ...AVAILABLE, status: 'downloading', percent: 42 });
      resolveSnapshot(AVAILABLE);
    });

    expect(useUpdateStore.getState().state?.status).toBe('downloading');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('opens by itself when a newer version is discovered', async () => {
    installUpdaterBridge(AVAILABLE);
    render(<UpdateDialog />);

    stopUpdater = await connect();

    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
    expect(screen.getByText('发现新版本')).toBeInTheDocument();
    expect(screen.getByText('v0.1.0')).toBeInTheDocument();
    expect(screen.getByText('v2.3.0')).toBeInTheDocument();
    expect(screen.getByText('新增 IPTV 快速验源与在线升级')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '立即在线升级' })).toBeInTheDocument();
  });

  it('does not re-open for a version the user skipped', async () => {
    const handles = installUpdaterBridge(AVAILABLE);
    render(<UpdateDialog />);
    stopUpdater = await connect();

    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '忽略此版本' }));
      await Promise.resolve();
    });

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(useUpdateStore.getState().skippedVersion).toBe('2.3.0');

    // A later broadcast of the same version must stay silent.
    await act(async () => {
      handles.broadcast(AVAILABLE);
      await Promise.resolve();
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('UpdateDialog — actions reach the main process', () => {
  it('reveals a portable update and tells the user how to exit the old version', async () => {
    const handles = installUpdaterBridge({ ...AVAILABLE, status: 'downloaded', installKind: 'portable' });
    render(<UpdateDialog />);
    stopUpdater = await connect();

    fireEvent.click(await screen.findByRole('button', { name: '打开所在文件夹' }));

    expect(screen.queryByRole('button', { name: '立即安装并重启' })).not.toBeInTheDocument();
    expect(screen.getByText(/从系统托盘选择「退出程序」/)).toBeInTheDocument();
    await waitFor(() => expect(handles.installUpdate).toHaveBeenCalledOnce());
  });

  it('no longer offers a download after retrying a check that finds no update', async () => {
    const failed: DesktopUpdateState = { ...AVAILABLE, status: 'error', assetName: null };
    installUpdaterBridge(failed, {
      checkForUpdates: async () => ({ ...failed, status: 'up-to-date', latestVersion: null }),
    });
    render(<UpdateDialog />);
    stopUpdater = await connect();
    act(() => useUpdateStore.getState().openDialog());
    fireEvent.click(screen.getByRole('button', { name: '重新检查' }));

    expect(await screen.findByRole('heading', { name: '已是最新版本' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '立即在线升级' })).not.toBeInTheDocument();
  });

  it('does not launch the installer twice while the first request is pending', async () => {
    let finishInstall!: () => void;
    const installUpdate = vi.fn(() => new Promise<void>((resolve) => { finishInstall = resolve; }));
    installUpdaterBridge({ ...AVAILABLE, status: 'downloaded' }, { installUpdate });
    render(<UpdateDialog />);
    stopUpdater = await connect();
    const button = screen.getByRole('button', { name: '立即安装并重启' });
    fireEvent.click(button);
    fireEvent.click(button);
    await act(async () => finishInstall());
    expect(installUpdate).toHaveBeenCalledTimes(1);
  });

  it('starts the download when 立即在线升级 is clicked', async () => {
    const handles = installUpdaterBridge(AVAILABLE);
    render(<UpdateDialog />);
    stopUpdater = await connect();

    await waitFor(() => expect(screen.getByRole('button', { name: '立即在线升级' })).toBeInTheDocument());

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '立即在线升级' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(handles.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it('shows progress and cancels an in-flight download', async () => {
    const handles = installUpdaterBridge(AVAILABLE);
    render(<UpdateDialog />);
    await act(async () => {
      useUpdateStore.setState({
        state: { ...AVAILABLE, status: 'downloading', downloadedBytes: 420, percent: 42 },
        dialogOpen: true,
      });
    });

    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
    expect(screen.getByText('正在下载更新')).toBeInTheDocument();
    expect(screen.getByText('42%')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '取消下载' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(handles.cancelUpdateDownload).toHaveBeenCalledTimes(1);
  });

  it('installs a downloaded update when 立即安装并重启 is clicked', async () => {
    const handles = installUpdaterBridge(AVAILABLE);
    render(<UpdateDialog />);
    await act(async () => {
      useUpdateStore.setState({
        state: {
          ...AVAILABLE,
          status: 'downloaded',
          downloadedBytes: 1000,
          percent: 100,
          downloadedPath: 'C:\\Users\\me\\AppData\\Roaming\\StreamForge\\updates\\StreamForge-Setup-2.3.0-x64.exe',
        },
        dialogOpen: true,
      });
    });

    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
    expect(screen.getByText('新版本已就绪')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '立即安装并重启' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(handles.installUpdate).toHaveBeenCalledTimes(1);
  });
});
