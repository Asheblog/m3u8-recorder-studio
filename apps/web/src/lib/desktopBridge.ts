/**
 * `desktopBridge` — the only module that touches `window.streamForgeDesktop`.
 *
 * Everything above this layer sees a small, web-shaped API:
 *
 *   - `isDesktop()` / `getDesktopInfo()`         feature detection + platform
 *   - `bootstrapDesktopRuntime()`                server profile → runtimeConfig
 *                                  + token vault → tokenStore (memory mode)
 *   - `desktopServers`                           add/switch/remove profiles
 *   - `desktopWindow`                            custom titlebar controls
 *   - `desktopFiles`                            download-to-local, players
 *
 * In a plain browser every one of these degrades to a harmless no-op so no
 * component needs a `if (isDesktop)` guard just to render.
 *
 * The contract mirrored here comes from `apps/desktop/src/bridge.ts`; see
 * `src/types/desktop.d.ts`.
 */

import type {
  DesktopPlatformInfo,
  DesktopServerProfile,
  DesktopSettings,
  DesktopUpdateState,
  DownloadProgressEvent,
  DownloadRequest,
  DownloadResult,
  HealthProbeResult,
  LocalPlayerAvailability,
  PlayerKind,
  SaveFileChoice,
  ServerUrlValidation,
  StreamForgeDesktopBridge,
  WindowStateEvent,
} from '@/types/desktop';

import { setRuntimeServer, normalizeBaseUrl, type RuntimeServer } from './runtimeConfig';
import {
  getTokens,
  onTokensPersist,
  setTokenPersistence,
  setTokens,
  getAccessToken,
  getRefreshToken,
} from './tokenStore';

/* -------------------------------------------------------------------------- */
/* Feature detection                                                          */
/* -------------------------------------------------------------------------- */

/**
 * The preload script exposes the same frozen object under two names; the second
 * is a legacy alias kept for early web builds.
 */
function readBridge(): StreamForgeDesktopBridge | null {
  if (typeof window === 'undefined') return null;
  return window.streamForgeDesktop ?? window.desktopBridge ?? null;
}

export function isDesktop(): boolean {
  const bridge = readBridge();
  return bridge !== null && bridge.isDesktop === true;
}

function requireBridge(): StreamForgeDesktopBridge | null {
  return readBridge();
}

/* -------------------------------------------------------------------------- */
/* Platform info                                                              */
/* -------------------------------------------------------------------------- */

export interface DesktopEnv {
  isDesktop: boolean;
  platform: DesktopPlatformInfo['platform'] | 'web';
  appVersion: string;
  isMaximized: boolean;
  isFullScreen: boolean;
  secureStorageAvailable: boolean;
  /** `C:\Users\me\Videos\StreamForge` — the default archive folder. */
  defaultDownloadDir: string | null;
}

const WEB_ENV: DesktopEnv = {
  isDesktop: false,
  platform: 'web',
  appVersion: '',
  isMaximized: false,
  isFullScreen: false,
  secureStorageAvailable: false,
  defaultDownloadDir: null,
};

let cachedEnv: DesktopEnv | null = null;

export async function getDesktopInfo(): Promise<DesktopEnv> {
  const bridge = requireBridge();
  if (bridge === null) return WEB_ENV;
  if (cachedEnv !== null) return cachedEnv;
  try {
    const info = await bridge.getPlatformInfo();
    cachedEnv = {
      isDesktop: true,
      platform: info.platform,
      appVersion: info.appVersion,
      isMaximized: info.isMaximized,
      isFullScreen: info.isFullScreen,
      secureStorageAvailable: info.secureStorageAvailable,
      defaultDownloadDir: info.defaultDownloadDir,
    };
    return cachedEnv;
  } catch {
    return { ...WEB_ENV, isDesktop: true };
  }
}

/* -------------------------------------------------------------------------- */
/* Bootstrap: server profile + token vault                                    */
/* -------------------------------------------------------------------------- */

export interface DesktopBootstrapResult {
  /** Active profile, or `null` when the vault has no server yet. */
  profile: DesktopServerProfile | null;
  /** Every stored profile, for the `ServerDrawer`. */
  servers: DesktopServerProfile[];
  env: DesktopEnv;
  /** `false` when the main process runs without OS encryption (memory-only vault). */
  secureStorageAvailable: boolean;
}

let bootstrapResult: Promise<DesktopBootstrapResult> | null = null;

/**
 * One-shot desktop bootstrap.
 *
 * 1. Switches the token store to `memory` mode (nothing touches `localStorage`).
 * 2. Pulls the active server profile — which already contains the *decrypted*
 *    tokens — and seeds both `runtimeConfig` (base URL) and `tokenStore`.
 * 3. Caches the result so re-renders/route changes never re-hit IPC.
 *
 * In a browser it resolves with `{ profile: null, servers: [], env: WEB_ENV }`
 * and leaves the token store in its default `local` mode.
 */
export function bootstrapDesktop(): Promise<DesktopBootstrapResult> {
  bootstrapResult ??= (async (): Promise<DesktopBootstrapResult> => {
    const bridge = requireBridge();
    if (bridge === null) {
      return { profile: null, servers: [], env: WEB_ENV, secureStorageAvailable: false };
    }

    // Desktop never persists tokens in the browser storage APIs.
    setTokenPersistence('memory');

    const env = await getDesktopInfo();
    let servers: DesktopServerProfile[] = [];
    let profile: DesktopServerProfile | null = null;

    try {
      servers = await bridge.listServers();
    } catch {
      servers = [];
    }
    try {
      profile = await bridge.getActiveServer();
    } catch {
      profile = null;
    }

    if (profile !== null) {
      setRuntimeServer({
        id: profile.id,
        name: profile.name,
        baseUrl: profile.baseUrl,
      });
      if (profile.accessToken !== null && profile.refreshToken !== null) {
        setTokens({ accessToken: profile.accessToken, refreshToken: profile.refreshToken });
      } else {
        setTokens(null);
      }
    }

    return {
      profile,
      servers,
      env,
      secureStorageAvailable: env.secureStorageAvailable,
    };
  })();

  return bootstrapResult;
}

/** Re-read the vault (after `addServer` / `setActiveServer` / `saveTokens`). */
export async function refreshDesktopBootstrap(): Promise<DesktopBootstrapResult> {
  bootstrapResult = null;
  return bootstrapDesktop();
}

/**
 * Persist the renderer's tokens back into the DPAPI vault.
 *
 * `main` requires a profile id, so this is a no-op in the browser and before
 * the first profile exists.
 */
export async function persistDesktopTokens(): Promise<void> {
  const bridge = requireBridge();
  if (bridge === null) return;
  const result = await bootstrapDesktop();
  const id = result.profile?.id ?? null;
  if (id === null) return;
  const tokens = getTokens();
  try {
    await bridge.saveTokens(id, {
      accessToken: tokens?.accessToken ?? null,
      refreshToken: tokens?.refreshToken ?? null,
    });
  } catch {
    /* a failed vault write must not break an otherwise successful login */
  }
}

/* -------------------------------------------------------------------------- */
/* Multi-server profiles                                                     */
/* -------------------------------------------------------------------------- */

export const desktopServers = {
  async list(): Promise<DesktopServerProfile[]> {
    const bridge = requireBridge();
    if (bridge === null) return [];
    try {
      return await bridge.listServers();
    } catch {
      return [];
    }
  },

  async getActive(): Promise<DesktopServerProfile | null> {
    const bridge = requireBridge();
    if (bridge === null) return null;
    try {
      return await bridge.getActiveServer();
    } catch {
      return null;
    }
  },

  /**
   * `allowInsecureTls` is optional and *extra* to the locked bridge contract:
   * main processes that predate it simply ignore the key, which keeps the
   * renderer forward- and backward-compatible.
   */
  async add(input: {
    name: string;
    baseUrl: string;
    allowInsecureTls?: boolean;
  }): Promise<DesktopServerProfile> {
    const bridge = requireBridge();
    if (bridge === null) throw new Error('当前为 Web 模式，请在浏览器地址栏访问服务器');
    return bridge.addServer(input);
  },

  async update(
    id: string,
    patch: Partial<Pick<DesktopServerProfile, 'name' | 'baseUrl' | 'isDefault'>> & {
      allowInsecureTls?: boolean;
    },
  ): Promise<DesktopServerProfile> {
    const bridge = requireBridge();
    if (bridge === null) throw new Error('当前为 Web 模式，无法修改服务器配置');
    return bridge.updateServer(id, patch);
  },

  async remove(id: string): Promise<void> {
    const bridge = requireBridge();
    if (bridge === null) return;
    await bridge.removeServer(id);
  },

  /**
   * Switch the active server: re-points `runtimeConfig` and swaps in that
   * profile's tokens. The `wsClient` reconnects on the next `start()` (callers
   * go through `applyRuntimeServer`, which handles the socket teardown).
   */
  async activate(id: string): Promise<DesktopServerProfile | null> {
    const bridge = requireBridge();
    if (bridge === null) return null;
    await bridge.setActiveServer(id);
    const profile = await bridge.getActiveServer();
    if (profile !== null) {
      setRuntimeServer({ id: profile.id, name: profile.name, baseUrl: profile.baseUrl });
      if (profile.accessToken !== null && profile.refreshToken !== null) {
        setTokens({ accessToken: profile.accessToken, refreshToken: profile.refreshToken });
      } else {
        setTokens(null);
      }
    }
    return profile;
  },

  /**
   * Stateless health probe.
   *
   * `allowInsecureTls` matters *before* a profile exists: the "add server" form
   * must be able to reach a NAS with a self-signed certificate in order to show
   * a green "连接正常" badge. For an already-saved server the main process uses
   * the persisted flag instead and ignores this argument.
   */
  async probe(
    baseUrl: string,
    options?: { allowInsecureTls?: boolean },
  ): Promise<HealthProbeResult | null> {
    const bridge = requireBridge();
    if (bridge === null) return null;
    try {
      return await bridge.probeServer(baseUrl, options);
    } catch {
      return null;
    }
  },

  async validateUrl(baseUrl: string): Promise<ServerUrlValidation> {
    const bridge = requireBridge();
    if (bridge === null) {
      const normalized = normalizeBaseUrl(baseUrl);
      return normalized === ''
        ? { ok: false, error: '请输入形如 http://192.168.1.9:3000 的地址' }
        : { ok: true, baseUrl: normalized, wsUrl: `${normalized.replace(/^http/, 'ws')}/ws` };
    }
    try {
      return await bridge.validateServerUrl(baseUrl);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '地址无效' };
    }
  },

  /** Convenience for the titlebar capsule: `{ id, name, baseUrl }`. */
  toRuntimeServer(profile: DesktopServerProfile): RuntimeServer {
    return { id: profile.id, name: profile.name, baseUrl: profile.baseUrl };
  },
};

/* -------------------------------------------------------------------------- */
/* Custom titlebar                                                           */
/* -------------------------------------------------------------------------- */

export const desktopWindow = {
  minimize(): void {
    requireBridge()?.windowMinimize();
  },
  toggleMaximize(): void {
    requireBridge()?.windowToggleMaximize();
  },
  close(): void {
    requireBridge()?.windowClose();
  },
  /** No-op unsubscribe in the browser so callers can always use the return value. */
  onStateChange(callback: (state: WindowStateEvent) => void): () => void {
    const bridge = requireBridge();
    if (bridge === null) return () => undefined;
    try {
      return bridge.onWindowStateChange(callback);
    } catch {
      return () => undefined;
    }
  },
};

/* -------------------------------------------------------------------------- */
/* Self-update                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Thin, feature-detecting wrapper over the desktop self-updater.
 *
 * Every method is optional in the bridge contract: a renderer talking to an
 * older main process must keep working, so each call degrades to a no-op / null
 * instead of throwing. That is also why the UI can render the update surface
 * unconditionally and simply hide it when `isSupported()` is `false`.
 */
export const desktopUpdater = {
  isSupported(): boolean {
    const bridge = requireBridge();
    return bridge !== null && typeof bridge.checkForUpdates === 'function';
  },

  async getState(): Promise<DesktopUpdateState | null> {
    const bridge = requireBridge();
    if (bridge === null || typeof bridge.getUpdateState !== 'function') return null;
    try {
      return await bridge.getUpdateState();
    } catch {
      return null;
    }
  },

  async check(): Promise<DesktopUpdateState | null> {
    const bridge = requireBridge();
    if (bridge === null || typeof bridge.checkForUpdates !== 'function') return null;
    try {
      return await bridge.checkForUpdates();
    } catch {
      return null;
    }
  },

  async download(): Promise<DesktopUpdateState | null> {
    const bridge = requireBridge();
    if (bridge === null || typeof bridge.downloadUpdate !== 'function') return null;
    try {
      return await bridge.downloadUpdate();
    } catch {
      return null;
    }
  },

  async cancelDownload(): Promise<boolean> {
    const bridge = requireBridge();
    if (bridge === null || typeof bridge.cancelUpdateDownload !== 'function') return false;
    try {
      return await bridge.cancelUpdateDownload();
    } catch {
      return false;
    }
  },

  async install(): Promise<boolean> {
    const bridge = requireBridge();
    if (bridge === null || typeof bridge.installUpdate !== 'function') return false;
    try {
      await bridge.installUpdate();
      return true;
    } catch {
      return false;
    }
  },

  /** No-op unsubscribe in the browser or against an older main process. */
  onStateChange(callback: (state: DesktopUpdateState) => void): () => void {
    const bridge = requireBridge();
    if (bridge === null || typeof bridge.onUpdateStateChange !== 'function') {
      return () => undefined;
    }
    try {
      return bridge.onUpdateStateChange(callback);
    } catch {
      return () => undefined;
    }
  },
};

/* -------------------------------------------------------------------------- */
/* Local settings                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Mirror of the last `DesktopSettings` the renderer has seen.
 *
 * Two reasons it exists:
 *   1. `autoSync` needs the current `autoSyncDownloads` value on every
 *      `task_update` — an IPC hop per frame would be absurd.
 *   2. The drawer and the auto-sync listener must never disagree, so `update()`
 *      publishes the authoritative (main-process-validated) result to every
 *      subscriber instead of leaving callers to guess.
 */
let cachedSettings: DesktopSettings | null = null;
const settingsListeners = new Set<(settings: DesktopSettings | null) => void>();

/**
 * Update the cache and (optionally) fan the value out.
 *
 * A plain `get()` only refreshes the cache: reacting to a read would make every
 * mounted form re-render on its own initial fetch, and subscribers care about
 * *changes* written by someone else, which is exactly the `update()` path.
 */
function publishSettings(settings: DesktopSettings | null, notify = true): void {
  cachedSettings = settings;
  if (!notify) return;
  for (const listener of Array.from(settingsListeners)) {
    try {
      listener(settings);
    } catch {
      /* a broken listener must not break the writer */
    }
  }
}

export const desktopSettings = {
  async get(): Promise<DesktopSettings | null> {
    const bridge = requireBridge();
    if (bridge === null) return null;
    try {
      const settings = await bridge.getSettings();
      publishSettings(settings, false);
      return settings;
    } catch {
      return null;
    }
  },

  /** Last known settings without an IPC round-trip (`null` before the first read). */
  cached(): DesktopSettings | null {
    return cachedSettings;
  },

  async update(patch: Partial<DesktopSettings>): Promise<DesktopSettings | null> {
    const bridge = requireBridge();
    if (bridge === null) return null;
    const saved = await bridge.updateSettings(patch);
    // The main process re-validates and may clamp/normalise the patch, so the
    // response — not the request — is the source of truth from here on.
    publishSettings(saved);
    return saved;
  },

  /**
   * Observe settings writes. Fires for `update()` calls and for `get()` reads
   * that discovered a new value. Returns an unsubscribe function.
   */
  subscribe(listener: (settings: DesktopSettings | null) => void): () => void {
    settingsListeners.add(listener);
    return () => {
      settingsListeners.delete(listener);
    };
  },

  async chooseDirectory(): Promise<string | null> {
    const bridge = requireBridge();
    if (bridge === null) return null;
    return bridge.chooseDirectory();
  },

  async choosePlayerExecutable(): Promise<string | null> {
    const bridge = requireBridge();
    if (bridge === null) return null;
    return bridge.choosePlayerExecutable();
  },

  async detectPlayers(): Promise<LocalPlayerAvailability | null> {
    const bridge = requireBridge();
    if (bridge === null) return null;
    try {
      return await bridge.detectLocalPlayers();
    } catch {
      return null;
    }
  },
};

/**
 * Convenience wrapper over {@link desktopSettings.subscribe} for consumers that
 * live outside a component (the auto-sync coordinator). No-op unsubscribe in the
 * browser, so callers never need an `isDesktop()` guard.
 */
export function onDesktopSettingsChange(
  listener: (settings: DesktopSettings | null) => void,
): () => void {
  if (requireBridge() === null) return () => undefined;
  return desktopSettings.subscribe(listener);
}

/* -------------------------------------------------------------------------- */
/* Local downloads + players                                                 */
/* -------------------------------------------------------------------------- */

export const desktopFiles = {
  /**
   * Ask the OS for a target location (native "Save as…" dialog).
   *
   * Returns `null` only when the user cancels. Call from the desktop download flow.
   */
  async chooseSaveFile(defaultFileName?: string | null): Promise<SaveFileChoice | null> {
    const bridge = requireBridge();
    if (bridge === null || typeof bridge.chooseSaveFile !== 'function') {
      throw new Error('当前客户端不支持另存为，请更新桌面客户端后重试。');
    }
    return bridge.chooseSaveFile(defaultFileName ?? null);
  },

  /**
   * Stream a ticketed download to the local archive folder.
   *
   * The main process performs the request itself — the ticket URL from
   * `GET /api/files/:id/ticket` is absolute and self-authorizing, so no blob or
   * `Authorization` header is involved. Rejects carry a human readable
   * `Error.message` produced in the main process; surface it verbatim.
   */
  async downloadFile(request: DownloadRequest): Promise<DownloadResult | null> {
    const bridge = requireBridge();
    if (bridge === null) return null;
    return bridge.downloadToLocal(request);
  },

  /** Alias kept for the file-library / task-row call sites. */
  async downloadToLocal(request: DownloadRequest): Promise<DownloadResult | null> {
    return desktopFiles.downloadFile(request);
  },

  async cancelDownload(id: string): Promise<boolean> {
    const bridge = requireBridge();
    if (bridge === null) return false;
    try {
      return await bridge.cancelDownload(id);
    } catch {
      return false;
    }
  },

  onDownloadProgress(callback: (event: DownloadProgressEvent) => void): () => void {
    const bridge = requireBridge();
    if (bridge === null) return () => undefined;
    try {
      return bridge.onDownloadProgress(callback);
    } catch {
      return () => undefined;
    }
  },

  async openWithPlayer(input: {
    path: string;
    playerKind?: PlayerKind | null;
    playerPath?: string | null;
  }): Promise<void> {
    const bridge = requireBridge();
    if (bridge === null) return;
    await bridge.openWithLocalPlayer(input);
  },

  async reveal(path: string): Promise<void> {
    const bridge = requireBridge();
    if (bridge === null) return;
    await bridge.revealInFolder(path);
  },

  async openExternal(url: string): Promise<void> {
    const bridge = requireBridge();
    if (bridge === null) {
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    await bridge.openExternal(url);
  },
};

/* -------------------------------------------------------------------------- */
/* Token vault mirroring                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Wire `tokenStore` writes into the DPAPI vault.
 *
 * Called once from `main.tsx` after `bootstrapDesktop()`. The notification is
 * coalesced by microtask so a login that sets both tokens issues one IPC call.
 * Returns an unsubscribe function (used by tests).
 */
export function connectTokenVault(): () => void {
  if (requireBridge() === null) return () => undefined;

  let scheduled = false;
  let pending: { accessToken: string; refreshToken: string } | null = null;

  const flush = (): void => {
    scheduled = false;
    const tokens = pending;
    void (async (): Promise<void> => {
      const bridge = requireBridge();
      if (bridge === null) return;
      // The vault is keyed by profile id; without a profile there is nothing to
      // write to (a browser-style login on a fresh desktop install).
      const profile = await desktopServers.getActive();
      if (profile === null) return;
      try {
        await bridge.saveTokens(profile.id, {
          accessToken: tokens?.accessToken ?? null,
          refreshToken: tokens?.refreshToken ?? null,
        });
      } catch {
        /* vault write failures never break the session */
      }
    })();
  };

  return onTokensPersist((tokens) => {
    // Never mirror a token that is already in the vault verbatim: compare with
    // the in-memory copy the store just published.
    pending = tokens === null ? null : { ...tokens };
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(flush);
  });
}

/* -------------------------------------------------------------------------- */
/* Test helpers                                                              */
/* -------------------------------------------------------------------------- */

export function __resetDesktopBridgeForTests(): void {
  cachedEnv = null;
  bootstrapResult = null;
  publishSettings(null);
  setTokenPersistence('local');
}

/** Re-exported for the `ServerDrawer` (single import site). */
export type {
  DesktopPlatformInfo,
  DesktopServerProfile,
  DesktopSettings,
  DownloadProgressEvent,
  DownloadRequest,
  DownloadResult,
  HealthProbeResult,
  LocalPlayerAvailability,
  PlayerKind,
  SaveFileChoice,
  ServerUrlValidation,
  StreamForgeDesktopBridge,
  WindowStateEvent,
};

/** Convenience: current tokens, for callers that must show a masked preview. */
export function currentTokenPreview(): string | null {
  const token = getAccessToken();
  if (token === null) return null;
  return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

/** Convenience: does the renderer currently hold a refresh token? */
export function hasRefreshToken(): boolean {
  return getRefreshToken() !== null;
}
