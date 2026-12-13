/**
 * `ServerDrawer` wiring tests (desktop settings tab).
 *
 * The Codex review called out two behaviours that were silently missing:
 *   1. flipping 「录制完成后自动同步到本地」 must reach `desktopSettings.update`
 *      (and therefore the main process + the auto-sync listener);
 *   2. leaving the `custom` player must persist a **clean** state, i.e. also
 *      clear `playerPath`, otherwise the main process keeps a stale executable
 *      around because it merges patches.
 *
 * The component is rendered against a fake `window.streamForgeDesktop`, so the
 * assertions are about the IPC payloads a real client would send.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { ServerDrawer } from '@/components/layout/ServerDrawer';
import { __resetDesktopBridgeForTests } from '@/lib/desktopBridge';
import { __resetUiForTests, useUiStore } from '@/stores/uiStore';
import { __resetUpdateStoreForTests } from '@/stores/updateStore';
import type { DesktopServerProfile, DesktopSettings, StreamForgeDesktopBridge } from '@/types/desktop';

const PROFILE: DesktopServerProfile = {
  id: 'srv-1',
  name: 'NAS',
  baseUrl: 'https://nas.local:5001',
  wsUrl: 'wss://nas.local:5001/ws',
  accessToken: null,
  refreshToken: null,
  isDefault: true,
  lastLatencyMs: null,
  lastCheckedAt: null,
  serverVersion: null,
  allowInsecureTls: false,
};

const SETTINGS: DesktopSettings = {
  downloadDir: 'C:\\archive',
  playerKind: 'custom',
  playerPath: 'C:\\tools\\mpv.exe',
  autoSyncDownloads: false,
  minimizeToTray: true,
  launchAtLogin: false,
  autoCheckUpdates: true,
};

function installBridge(initial: DesktopSettings = SETTINGS): {
  updateSettings: ReturnType<typeof vi.fn>;
  addServer: ReturnType<typeof vi.fn>;
  checkForUpdates: ReturnType<typeof vi.fn>;
  getUpdateState: ReturnType<typeof vi.fn>;
} {
  let current = { ...initial };
  const updateSettings = vi.fn(async (patch: Partial<DesktopSettings>) => {
    current = { ...current, ...patch };
    return current;
  });
  const addServer = vi.fn(async () => PROFILE);
  const getUpdateState = vi.fn(async () => null);
  const checkForUpdates = vi.fn(async () => null);

  const bridge = {
    isDesktop: true as const,
    version: '0.1.0',
    getPlatformInfo: vi.fn(),
    windowMinimize: vi.fn(),
    windowToggleMaximize: vi.fn(),
    windowClose: vi.fn(),
    onWindowStateChange: vi.fn(() => () => undefined),
    listServers: vi.fn(async () => []),
    getActiveServer: vi.fn(async () => null),
    addServer,
    updateServer: vi.fn(),
    removeServer: vi.fn(async () => undefined),
    setActiveServer: vi.fn(async () => undefined),
    saveTokens: vi.fn(async () => undefined),
    // The "add server" form validates then probes; validation must normalise so
    // the form can derive the display name and the https check.
    probeServer: vi.fn(async () => ({
      ok: true,
      latencyMs: 12,
      version: '0.1.0',
      engineAvailable: true,
      error: null,
      statusCode: 200,
      probedUrl: PROFILE.baseUrl,
    })),
    validateServerUrl: vi.fn(async (input: string) => {
      const trimmed = input.trim().replace(/\/+$/, '');
      if (!/^https?:\/\//i.test(trimmed)) return { ok: false as const, error: '地址无效' };
      return {
        ok: true as const,
        baseUrl: trimmed,
        wsUrl: `${trimmed.replace(/^http/i, 'ws')}/ws`,
      };
    }),
    getSettings: vi.fn(async () => current),
    updateSettings,
    chooseDirectory: vi.fn(async () => null),
    choosePlayerExecutable: vi.fn(async () => null),
    detectLocalPlayers: vi.fn(async () => ({ potplayer: null, mpv: null, vlc: null })),
    downloadToLocal: vi.fn(),
    cancelDownload: vi.fn(async () => true),
    onDownloadProgress: vi.fn(() => () => undefined),
    openWithLocalPlayer: vi.fn(async () => undefined),
    revealInFolder: vi.fn(async () => undefined),
    openExternal: vi.fn(async () => undefined),
    getUpdateState,
    checkForUpdates,
    downloadUpdate: vi.fn(async () => null),
    cancelUpdateDownload: vi.fn(async () => true),
    installUpdate: vi.fn(async () => undefined),
    onUpdateStateChange: vi.fn(() => () => undefined),
  } as unknown as StreamForgeDesktopBridge;

  window.streamForgeDesktop = bridge;
  return { updateSettings, addServer, checkForUpdates, getUpdateState };
}

function renderDrawer(): void {
  render(<QueryClientProvider client={new QueryClient()}><ServerDrawer /></QueryClientProvider>);
}

/** Open the drawer on the 本地增强 tab and wait for the settings form. */
async function openLocalSettings(): Promise<void> {
  // Store writes outside an event handler must be wrapped for React 19.
  act(() => useUiStore.getState().setServerDrawerOpen(true));
  renderDrawer();
  fireEvent.click(screen.getByRole('button', { name: '本地增强' }));
  await waitFor(() => expect(screen.getByText('下载与归档')).toBeInTheDocument());
  await waitFor(() =>
    expect(screen.getByRole('switch', { name: '录制完成后自动同步到本地' })).toBeInTheDocument(),
  );
}

beforeEach(() => {
  __resetUiForTests();
  __resetDesktopBridgeForTests();
  __resetUpdateStoreForTests();
});

afterEach(() => {
  // Unmount first: resetting the zustand store while the drawer is still
  // mounted would re-render it outside `act` and print a false warning.
  cleanup();
  delete window.streamForgeDesktop;
  __resetDesktopBridgeForTests();
  __resetUpdateStoreForTests();
  __resetUiForTests();
});

/**
 * Fire an event and let the resulting async `desktopSettings.update()` round-trip
 * settle *inside* `act`, so the post-await `setSettings` is not reported as an
 * unwrapped update.
 */
async function interact(run: () => void): Promise<void> {
  await act(async () => {
    run();
    // Two microtask hops: `update()` → bridge promise → `setSettings`.
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('ServerDrawer — 本地增强', () => {
  it('persists the auto-sync switch through desktopSettings.update', async () => {
    const { updateSettings } = installBridge();
    await openLocalSettings();

    await interact(() =>
      fireEvent.click(screen.getByRole('switch', { name: '录制完成后自动同步到本地' })),
    );

    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith({ autoSyncDownloads: true }),
    );

    // Toggling back persists the other direction too.
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: '录制完成后自动同步到本地' })).toHaveAttribute(
        'aria-checked',
        'true',
      ),
    );
    await interact(() =>
      fireEvent.click(screen.getByRole('switch', { name: '录制完成后自动同步到本地' })),
    );
    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith({ autoSyncDownloads: false }),
    );
  });

  it('submits a clean state when leaving the custom player', async () => {
    const { updateSettings } = installBridge();
    await openLocalSettings();

    // `custom` is selected, so the executable picker is visible.
    expect(screen.getByText('播放器可执行文件')).toBeInTheDocument();

    await interact(() =>
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'potplayer' } }),
    );

    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith({ playerKind: 'potplayer', playerPath: null }),
    );
    // The stale custom path is gone from the form as well.
    await waitFor(() => expect(screen.queryByText('播放器可执行文件')).not.toBeInTheDocument());
  });

  it('submits a clean state when selecting 系统默认播放器', async () => {
    const { updateSettings } = installBridge();
    await openLocalSettings();

    await interact(() =>
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'none' } }),
    );

    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith({ playerKind: null, playerPath: null }),
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Add-server form — optional TLS escape hatch                                */
/* -------------------------------------------------------------------------- */

/** Add-server form state is local, so each test starts from a fresh mount. */
async function openServerTab(): Promise<void> {
  act(() => useUiStore.getState().setServerDrawerOpen(true));
  renderDrawer();
  await waitFor(() => expect(screen.getByText('服务器列表')).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: '新增' }));
  await waitFor(() => expect(screen.getByText('添加服务器')).toBeInTheDocument());
}

describe('ServerDrawer — 允许自签名 HTTPS 证书', () => {
  it('is disabled for a plain http profile and never sent', async () => {
    const { addServer } = installBridge();
    addServer.mockImplementation((async () => ({ ...PROFILE, baseUrl: 'http://nas.local:3000' })) as never);
    await openServerTab();

    const checkbox = screen.getByRole('checkbox', { name: '允许自签名 HTTPS 证书' });
    expect(checkbox).toBeDisabled();

    await interact(() =>
      fireEvent.change(screen.getByPlaceholderText('http://192.168.1.9:3000'), {
        target: { value: 'http://nas.local:3000' },
      }),
    );
    await interact(() =>
      fireEvent.change(screen.getByPlaceholderText('客厅主机'), { target: { value: 'NAS' } }),
    );
    await interact(() =>
      fireEvent.submit(screen.getByRole('button', { name: '添加' }).closest('form') as HTMLFormElement),
    );

    await waitFor(() => expect(addServer).toHaveBeenCalledTimes(1));
    // No `allowInsecureTls` key at all: a flag that can never take effect must
    // not be persisted onto an http profile.
    expect(addServer.mock.calls[0]?.[0]).toEqual({
      name: 'NAS',
      baseUrl: 'http://nas.local:3000',
    });
  });

  it('is forwarded for an https profile once ticked', async () => {
    const { addServer } = installBridge();
    addServer.mockImplementation((async () => ({ ...PROFILE, allowInsecureTls: true })) as never);
    await openServerTab();

    await interact(() =>
      fireEvent.change(screen.getByPlaceholderText('http://192.168.1.9:3000'), {
        target: { value: 'https://nas.local:5001' },
      }),
    );
    const checkbox = screen.getByRole('checkbox', { name: '允许自签名 HTTPS 证书' });
    expect(checkbox).toBeEnabled();
    await interact(() => fireEvent.click(checkbox));

    await interact(() =>
      fireEvent.submit(screen.getByRole('button', { name: '添加' }).closest('form') as HTMLFormElement),
    );

    await waitFor(() => expect(addServer).toHaveBeenCalledTimes(1));
    expect(addServer.mock.calls[0]?.[0]).toEqual({
      name: 'nas.local:5001',
      baseUrl: 'https://nas.local:5001',
      allowInsecureTls: true,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Self-update section                                                        */
/* -------------------------------------------------------------------------- */

describe('ServerDrawer — 客户端更新', () => {
  it('renders the update section and checks for updates on demand', async () => {
    const { checkForUpdates } = installBridge();
    await openLocalSettings();

    await waitFor(() => expect(screen.getByText('客户端更新')).toBeInTheDocument());
    // `updateState` is still null, so the section shows the running build version.
    expect(screen.getByText('StreamForge v0.1.0')).toBeInTheDocument();

    await interact(() => fireEvent.click(screen.getByRole('button', { name: '检查更新' })));

    await waitFor(() => expect(checkForUpdates).toHaveBeenCalledTimes(1));
  });

  it('persists the auto-check switch through desktopSettings.update', async () => {
    const { updateSettings } = installBridge();
    await openLocalSettings();

    const autoCheck = await screen.findByRole('switch', { name: '启动时自动检查更新' });
    expect(autoCheck).toHaveAttribute('aria-checked', 'true');

    await interact(() => fireEvent.click(autoCheck));

    await waitFor(() => expect(updateSettings).toHaveBeenCalledWith({ autoCheckUpdates: false }));
  });
});
