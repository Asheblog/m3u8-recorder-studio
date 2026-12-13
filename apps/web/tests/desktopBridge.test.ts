/**
 * `desktopBridge` settings surface tests.
 *
 * Focus: the wiring the `ServerDrawer` relies on —
 *   - `desktopSettings.update()` persists through IPC and republishes the
 *     **authoritative** (main-process) result, not the optimistic patch;
 *   - the cached value + `subscribe()` fan-out that lets the auto-sync listener
 *     observe a toggle flip without re-reading settings;
 *   - the optional `allowInsecureTls` extension is forwarded on `add`/`update`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetDesktopBridgeForTests,
  desktopFiles,
  desktopServers,
  desktopSettings,
  desktopUpdater,
  isDesktop,
  onDesktopSettingsChange,
} from '@/lib/desktopBridge';
import type {
  DesktopServerProfile,
  DesktopSettings,
  DesktopUpdateState,
  StreamForgeDesktopBridge,
} from '@/types/desktop';

const SETTINGS: DesktopSettings = {
  downloadDir: 'C:\\archive',
  playerKind: 'potplayer',
  playerPath: null,
  autoSyncDownloads: false,
  minimizeToTray: true,
  launchAtLogin: false,
  autoCheckUpdates: true,
};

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
};

function installBridge(overrides: Partial<StreamForgeDesktopBridge> = {}): {
  getSettings: ReturnType<typeof vi.fn>;
  updateSettings: ReturnType<typeof vi.fn>;
  addServer: ReturnType<typeof vi.fn>;
  updateServer: ReturnType<typeof vi.fn>;
} {
  const getSettings = vi.fn(async () => SETTINGS);
  // Overrides are applied to the mock itself (not to the object literal) so the
  // returned handle always observes the calls the bridge actually receives.
  const updateSettings = vi.fn(async (patch: Partial<DesktopSettings>) => ({
    ...SETTINGS,
    ...patch,
  }));
  if (overrides.updateSettings !== undefined) {
    updateSettings.mockImplementation(overrides.updateSettings as never);
  }
  const addServer = vi.fn(async () => PROFILE);
  const updateServer = vi.fn(async () => PROFILE);

  const bridge = {
    isDesktop: true as const,
    version: '0.1.0',
    getPlatformInfo: vi.fn(),
    windowMinimize: vi.fn(),
    windowToggleMaximize: vi.fn(),
    windowClose: vi.fn(),
    onWindowStateChange: vi.fn(() => () => undefined),
    listServers: vi.fn(async () => [PROFILE]),
    getActiveServer: vi.fn(async () => PROFILE),
    addServer,
    updateServer,
    removeServer: vi.fn(async () => undefined),
    setActiveServer: vi.fn(async () => undefined),
    saveTokens: vi.fn(async () => undefined),
    probeServer: vi.fn(),
    validateServerUrl: vi.fn(),
    getSettings,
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
    getUpdateState: vi.fn(),
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    cancelUpdateDownload: vi.fn(),
    installUpdate: vi.fn(),
    onUpdateStateChange: vi.fn(() => () => undefined),
    ...overrides,
  } as unknown as StreamForgeDesktopBridge;

  window.streamForgeDesktop = bridge;
  return { getSettings, updateSettings, addServer, updateServer };
}

beforeEach(() => {
  __resetDesktopBridgeForTests();
});

afterEach(() => {
  delete window.streamForgeDesktop;
  __resetDesktopBridgeForTests();
});

it('does not confuse a native save failure with cancelling the dialog', async () => {
  const chooseSaveFile = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('IPC failed'));
  installBridge({ chooseSaveFile });
  await expect(desktopFiles.chooseSaveFile('晚间新闻.mp4')).resolves.toBeNull();
  await expect(desktopFiles.chooseSaveFile('晚间新闻.mp4')).rejects.toThrow('IPC failed');
});

describe('desktopSettings', () => {
  it('reports desktop mode only when the bridge is present', () => {
    expect(isDesktop()).toBe(false);
    installBridge();
    expect(isDesktop()).toBe(true);
  });

  it('persists a toggle and republishes the main-process result', async () => {
    const { updateSettings } = installBridge();
    await desktopSettings.get();

    const saved = await desktopSettings.update({ autoSyncDownloads: true });

    expect(updateSettings).toHaveBeenCalledWith({ autoSyncDownloads: true });
    expect(saved?.autoSyncDownloads).toBe(true);
    expect(desktopSettings.cached()?.autoSyncDownloads).toBe(true);
  });

  it('publishes the validated result, not the optimistic patch', async () => {
    const { updateSettings } = installBridge();
    // The main process clamps/normalises: ask for `custom`, get `potplayer` back.
    updateSettings.mockImplementation((async () => ({
      ...SETTINGS,
      playerKind: 'potplayer',
    })) as never);

    const seen: Array<DesktopSettings | null> = [];
    const unsubscribe = onDesktopSettingsChange((settings) => seen.push(settings));

    await desktopSettings.update({ playerKind: 'custom' });

    expect(updateSettings).toHaveBeenCalledWith({ playerKind: 'custom' });
    expect(seen.at(-1)?.playerKind).toBe('potplayer');
    expect(desktopSettings.cached()?.playerKind).toBe('potplayer');
    unsubscribe();
  });

  it('notifies subscribers on update and stops after unsubscribe', async () => {
    installBridge();
    const listener = vi.fn();
    const unsubscribe = onDesktopSettingsChange(listener);

    await desktopSettings.update({ minimizeToTray: false });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ minimizeToTray: false }));

    unsubscribe();
    await desktopSettings.update({ minimizeToTray: true });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('degrades to null in the browser without a bridge', async () => {
    await expect(desktopSettings.get()).resolves.toBeNull();
    await expect(desktopSettings.update({ autoSyncDownloads: true })).resolves.toBeNull();
    expect(desktopSettings.cached()).toBeNull();
    expect(() => onDesktopSettingsChange(() => undefined)()).not.toThrow();
  });
});

describe('desktopServers — optional TLS escape hatch', () => {
  it('forwards allowInsecureTls on add', async () => {
    const { addServer } = installBridge();

    await desktopServers.add({
      name: 'NAS',
      baseUrl: 'https://nas.local:5001',
      allowInsecureTls: true,
    });

    expect(addServer).toHaveBeenCalledWith({
      name: 'NAS',
      baseUrl: 'https://nas.local:5001',
      allowInsecureTls: true,
    });
  });

  it('forwards allowInsecureTls on update', async () => {
    const { updateServer } = installBridge();

    await desktopServers.update('srv-1', { allowInsecureTls: false });

    expect(updateServer).toHaveBeenCalledWith('srv-1', { allowInsecureTls: false });
  });
});

/* -------------------------------------------------------------------------- */
/* Self-update bridge                                                         */
/* -------------------------------------------------------------------------- */

const UPDATE_STATE: DesktopUpdateState = {
  status: 'available',
  currentVersion: '0.1.0',
  installKind: 'nsis',
  latestVersion: '2.3.0',
  releaseName: 'StreamForge 2.3.0',
  releaseNotes: 'notes',
  releaseUrl: 'https://github.com/x/y/releases/tag/v2.3.0',
  publishedAt: '2026-01-01T00:00:00Z',
  assetName: 'StreamForge-Setup-2.3.0-x64.exe',
  totalBytes: 100,
  downloadedBytes: 0,
  percent: null,
  downloadedPath: null,
  error: null,
  lastCheckedAt: '2026-01-01T00:00:00Z',
};

describe('desktopUpdater', () => {
  it('reports unsupported (and stays a hard no-op) without a bridge', async () => {
    expect(desktopUpdater.isSupported()).toBe(false);
    await expect(desktopUpdater.getState()).resolves.toBeNull();
    await expect(desktopUpdater.check()).resolves.toBeNull();
    await expect(desktopUpdater.download()).resolves.toBeNull();
    await expect(desktopUpdater.cancelDownload()).resolves.toBe(false);
    await expect(desktopUpdater.install()).resolves.toBe(false);
    expect(() => desktopUpdater.onStateChange(() => undefined)()).not.toThrow();
  });

  it('is unsupported against an older main process with no updater methods', () => {
    // Simulate a pre-updater preload: the updater keys are simply absent.
    const legacy = {
      isDesktop: true as const,
      version: '0.1.0',
    } as unknown as StreamForgeDesktopBridge;
    window.streamForgeDesktop = legacy;
    expect(desktopUpdater.isSupported()).toBe(false);
  });

  it('forwards each method to the bridge when supported', async () => {
    const checkForUpdates = vi.fn(async () => UPDATE_STATE);
    const getUpdateState = vi.fn(async () => UPDATE_STATE);
    const downloadUpdate = vi.fn(async () => UPDATE_STATE);
    const cancelUpdateDownload = vi.fn(async () => true);
    const installUpdate = vi.fn(async () => undefined);
    installBridge({
      checkForUpdates,
      getUpdateState,
      downloadUpdate,
      cancelUpdateDownload,
      installUpdate,
    } as never);

    expect(desktopUpdater.isSupported()).toBe(true);
    await expect(desktopUpdater.getState()).resolves.toBe(UPDATE_STATE);
    await expect(desktopUpdater.check()).resolves.toBe(UPDATE_STATE);
    await expect(desktopUpdater.download()).resolves.toBe(UPDATE_STATE);
    await expect(desktopUpdater.cancelDownload()).resolves.toBe(true);
    await expect(desktopUpdater.install()).resolves.toBe(true);
    expect(checkForUpdates).toHaveBeenCalledTimes(1);
    expect(installUpdate).toHaveBeenCalledTimes(1);
  });

  it('swallows a bridge rejection so a broken updater never crashes the UI', async () => {
    installBridge({
      checkForUpdates: vi.fn(async () => {
        throw new Error('ipc boom');
      }),
      installUpdate: vi.fn(async () => {
        throw new Error('install boom');
      }),
      downloadUpdate: vi.fn(async () => {
        throw new Error('download boom');
      }),
    } as never);

    await expect(desktopUpdater.check()).resolves.toBeNull();
    await expect(desktopUpdater.download()).resolves.toBeNull();
    await expect(desktopUpdater.install()).resolves.toBe(false);
  });

  it('subscribes to state changes and forwards the unsubscribe', () => {
    const unsubscribe = vi.fn();
    const onUpdateStateChange = vi.fn(() => unsubscribe);
    installBridge({ onUpdateStateChange } as never);

    const stop = desktopUpdater.onStateChange(() => undefined);
    expect(onUpdateStateChange).toHaveBeenCalledTimes(1);
    stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
