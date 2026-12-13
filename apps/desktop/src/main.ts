/**
 * Electron main process — StreamForge Windows desktop client.
 *
 * Responsibilities
 * - Frameless window (`frame: false`, `titleBarStyle: 'hidden'`) loading the
 *   packaged `web-dist/index.html` (or the Vite dev server in development).
 * - System tray: minimise/close to tray, restore, quit.
 * - IPC surface: server profiles, DPAPI token vault, health probe, settings,
 *   native dialogs, signed-download-to-local, local player launch.
 *
 * Hardening
 * - `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true`,
 *   `sandbox: false` (only so the CommonJS preload bundle can require
 *   `electron`; the renderer itself gets zero Node access).
 * - `setWindowOpenHandler` denies every popup; `will-navigate` is restricted to
 *   the app's own origin. External links go through `shell.openExternal` after
 *   an `http(s)` check.
 * - Every IPC argument is validated; a renderer compromise cannot reach an
 *   arbitrary path, executable or IPC channel.
 */

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  shell,
  Tray,
} from 'electron';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DesktopConfig, DesktopSettings, PlayerKind, ServerProfileRecord } from './serverConfig.js';
import {
  createEmptyConfig,
  createServerProfileRecord,
  defaultDownloadDir,
  DesktopConfigSchema,
  DesktopSettingsSchema,
  loadConfig,
  normalizeServerUrl,
  resolveDownloadDir,
  saveConfig,
  tryNormalizeServerUrl,
} from './serverConfig.js';
import { TokenVault } from './vault.js';
import { probeServer } from './probe.js';
import {
  certificateErrorIsAllowed,
  originAllowsInsecureTls,
  probeAllowsInsecureTls,
} from './tlsPolicy.js';
import { DownloadManager, type DownloadProgressEvent } from './downloader.js';
import { DesktopUpdater, detectInstallKind, type DesktopUpdateState } from './updater.js';
import { detectLocalPlayers, openWithLocalPlayer } from './player.js';
import { assertPathInsideAnyDir, sanitizeFileName } from './paths.js';
import { isAllowedNavigation } from './navigation.js';
import type {
  DesktopPlatformInfo,
  DesktopServerProfile,
  DownloadRequest,
  DownloadResult,
  HealthProbeResult,
  LocalPlayerAvailability,
  ServerUrlValidation,
  WindowStateEvent,
} from './bridge.js';
import { IPC } from './ipc.js';

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

const APP_NAME = 'StreamForge';
const APP_USER_MODEL_ID = 'com.asheblog.m3u8recorderstudio';
const IS_DEV = !app.isPackaged;
const DEV_SERVER_URL = process.env.STREAMFORGE_DEV_SERVER_URL ?? 'http://localhost:5173';

/** 16x16 tray icon (blue "S" badge), embedded so the build needs no extra asset. */
const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAcElEQVQ4y2P8//8/AzbAxMDAwPCfEksYS' +
  'bGEgYGB4T8lljAwMDD8p8QSBgYGhv+UWMLAwMDwnxJLGBgYGP5TYgkDAwPDf0osYWBgYPhPiSUMDAwM/ymxhIGBgeE/JZYwMDAw/KfEEgYGBob/lFgCAE' +
  '3eGQ0iT9jSAAAAAElFTkSuQmCC';

const PLAYER_KINDS: ReadonlySet<string> = new Set(['potplayer', 'mpv', 'vlc', 'custom']);

/**
 * App/tray icon.
 *
 * The embedded 16x16 PNG is only a last-resort fallback: scaling it up makes the
 * taskbar button and tray glyph blurry on every modern display. Real ICO/PNG
 * assets ship in `resources/` (and in `extraResources` when packaged).
 */
function loadAppIcon(): Electron.NativeImage {
  const candidates = [
    path.join(process.resourcesPath, 'icon.ico'),
    path.join(process.resourcesPath, 'icon.png'),
    path.resolve(__dirname, '..', 'resources', 'icon.ico'),
    path.resolve(__dirname, '..', 'resources', 'icon.png'),
  ];
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const image = nativeImage.createFromPath(candidate);
      if (!image.isEmpty()) return image;
    } catch {
      /* try the next candidate */
    }
  }
  return nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
}

/* -------------------------------------------------------------------------- */
/* State                                                                      */
/* -------------------------------------------------------------------------- */

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
/** Paths explicitly approved by the native save dialog, usable once. */
const approvedSavePaths = new Set<string>();
/** Show the "minimised to tray" hint at most once per launch. */
let trayHintShown = false;

let configPath = '';
let config: DesktopConfig = createEmptyConfig();
let vault: TokenVault | null = null;
let downloads: DownloadManager | null = null;
let updater: DesktopUpdater | null = null;
/** One-shot "check on launch" timer. */
let startupUpdateTimer: NodeJS.Timeout | null = null;
/** Periodic in-tray re-check (6 h); `unref`ed so it never blocks exit. */
let periodicUpdateTimer: NodeJS.Timeout | null = null;

/* -------------------------------------------------------------------------- */
/* Config helpers                                                             */
/* -------------------------------------------------------------------------- */

function nowIso(): string {
  return new Date().toISOString();
}

function persistConfig(next: DesktopConfig): DesktopConfig {
  config = saveConfig(configPath, DesktopConfigSchema.parse(next));
  return config;
}

function requireVault(): TokenVault {
  if (!vault) throw new Error('The token vault is not ready yet.');
  return vault;
}

function requireDownloads(): DownloadManager {
  if (!downloads) throw new Error('The download manager is not ready yet.');
  return downloads;
}

function requireUpdater(): DesktopUpdater {
  if (!updater) throw new Error('The updater is not ready yet.');
  return updater;
}

/**
 * Check for a newer build and pull the user in front of the UI when one exists.
 *
 * Shared by the tray item and the automatic check: a desktop client that found an
 * update while minimised must not silently wait for the next launch.
 */
async function checkForUpdatesAndPrompt(): Promise<DesktopUpdateState | null> {
  const current = updater;
  if (!current) return null;
  const state = await current.checkForUpdates();
  if (state.status !== 'available' && state.status !== 'downloaded') return state;

  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
    showMainWindow();
    return state;
  }

  try {
    if (Notification.isSupported()) {
      const hint = new Notification({
        title: `${APP_NAME} ${state.latestVersion ?? ''} 可用`,
        body: '点击查看更新并在线升级，当前录制任务不受影响。',
      });
      hint.on('click', showMainWindow);
      hint.show();
      return state;
    }
  } catch {
    /* a missing notification service must not swallow the update state */
  }
  showMainWindow();
  return state;
}

/** Schedule the launch + 6-hourly checks, honouring the user's setting. */
function scheduleUpdateChecks(): void {
  if (startupUpdateTimer === null && app.isPackaged && config.settings.autoCheckUpdates) {
    startupUpdateTimer = setTimeout(() => {
      startupUpdateTimer = null;
      if (!config.settings.autoCheckUpdates) return;
      void checkForUpdatesAndPrompt();
    }, 4_000);
    startupUpdateTimer.unref?.();
  }

  if (periodicUpdateTimer === null && app.isPackaged) {
    periodicUpdateTimer = setInterval(() => {
      if (!config.settings.autoCheckUpdates) return;
      void updater?.checkForUpdates();
    }, 6 * 60 * 60 * 1000);
    periodicUpdateTimer.unref?.();
  }
}

function stopUpdateChecks(): void {
  if (startupUpdateTimer !== null) {
    clearTimeout(startupUpdateTimer);
    startupUpdateTimer = null;
  }
  if (periodicUpdateTimer !== null) {
    clearInterval(periodicUpdateTimer);
    periodicUpdateTimer = null;
  }
}

function findServer(id: string): ServerProfileRecord {
  const server = config.servers.find((candidate) => candidate.id === id);
  if (!server) throw new Error(`Unknown server profile "${id}".`);
  return server;
}

/**
 * Expand a stored profile into the renderer-facing shape, decrypting the token
 * pair from the OS vault on demand (never cached in `config.json`).
 */
function toPublicProfile(server: ServerProfileRecord): DesktopServerProfile {
  const tokens = requireVault().readTokens(server.id);
  return {
    id: server.id,
    name: server.name,
    baseUrl: server.baseUrl,
    wsUrl: server.wsUrl,
    allowInsecureTls: server.allowInsecureTls,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    isDefault: server.isDefault,
    lastLatencyMs: server.lastLatencyMs,
    lastCheckedAt: server.lastCheckedAt,
    serverVersion: server.serverVersion,
  };
}

function activeServerRecord(): ServerProfileRecord | null {
  if (config.activeServerId) {
    const found = config.servers.find((server) => server.id === config.activeServerId);
    if (found) return found;
  }
  return config.servers[0] ?? null;
}

/** Resolve the archive directory, refusing a `downloadDir` that is not absolute. */
function currentDownloadDir(create = false): string {
  const configured = config.settings.downloadDir;
  if (configured) {
    if (!path.isAbsolute(configured)) {
      throw new Error('The configured archive folder must be an absolute path.');
    }
    if (create && !existsSync(configured)) {
      mkdirSync(configured, { recursive: true });
    }
    return configured;
  }
  return resolveDownloadDir(config.settings, create);
}

/** Roots a renderer may touch through `shell:reveal` / `download:start`. */
function allowedPathRoots(): string[] {
  const roots = [defaultDownloadDir(), app.getPath('userData')];
  const configured = config.settings.downloadDir;
  if (configured && path.isAbsolute(configured)) roots.unshift(configured);
  return roots;
}

/* -------------------------------------------------------------------------- */
/* Window                                                                     */
/* -------------------------------------------------------------------------- */

function webDistIndex(): string {
  // Packaged: `resources/web-dist/index.html`; unpacked: `apps/desktop/web-dist`.
  const packaged = path.join(process.resourcesPath, 'web-dist', 'index.html');
  if (existsSync(packaged)) return packaged;

  const local = path.resolve(__dirname, '..', 'web-dist', 'index.html');
  if (existsSync(local)) return local;

  return path.resolve(__dirname, '..', '..', 'web', 'dist', 'index.html');
}

function emitWindowState(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const state: WindowStateEvent = {
    isMaximized: mainWindow.isMaximized(),
    isFullScreen: mainWindow.isFullScreen(),
  };
  mainWindow.webContents.send(IPC.windowStateChanged, state);
}

function createMainWindow(): BrowserWindow {
  const windowState = config.window;
  const indexFile = webDistIndex();
  const useDevServer =
    IS_DEV && (!existsSync(indexFile) || Boolean(process.env.STREAMFORGE_DEV_SERVER_URL));
  const navigationPolicy = {
    appIndexPath: indexFile,
    ...(useDevServer ? { devServerUrl: DEV_SERVER_URL } : {}),
  };

  const created = new BrowserWindow({
    width: windowState.width,
    height: windowState.height,
    ...(windowState.x !== null && windowState.y !== null
      ? { x: windowState.x, y: windowState.y }
      : {}),
    minWidth: 880,
    minHeight: 560,
    show: false,
    backgroundColor: '#0b0f14',
    // Frameless, with the native resize border kept on Windows.
    frame: false,
    titleBarStyle: 'hidden',
    ...(process.platform === 'win32' ? { thickFrame: true } : {}),
    autoHideMenuBar: true,
    icon: loadAppIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      /* --- hardening -------------------------------------------------- */
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      spellcheck: false,
      // Required for a CommonJS preload that requires `electron`; the renderer
      // still has no Node access thanks to `contextIsolation` + `nodeIntegration: false`.
      sandbox: false,
      webviewTag: false,
    },
  });

  created.once('ready-to-show', () => {
    if (windowState.maximized) created.maximize();
    created.show();
    emitWindowState();
    scheduleUpdateChecks();
  });

  // No popups, no in-app navigation away from the bundle.
  created.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  created.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigation(url, navigationPolicy)) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    }
  });

  created.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  // Keep the renderer's custom titlebar in sync with the native window state.
  created.on('maximize', emitWindowState);
  created.on('unmaximize', emitWindowState);
  created.on('restore', emitWindowState);
  created.on('enter-full-screen', emitWindowState);
  created.on('leave-full-screen', emitWindowState);

  const saveGeometry = (): void => {
    if (!created || created.isDestroyed() || created.isMinimized()) return;
    const bounds = created.getBounds();
    try {
      persistConfig({
        ...config,
        window: {
          width: Math.max(880, bounds.width),
          height: Math.max(560, bounds.height),
          x: bounds.x,
          y: bounds.y,
          maximized: created.isMaximized(),
        },
      });
    } catch {
      /* geometry persistence must never break window interaction */
    }
  };

  created.on('resized', saveGeometry);
  created.on('moved', saveGeometry);
  created.on('maximize', saveGeometry);
  created.on('unmaximize', saveGeometry);

  created.on('close', (event) => {
    if (!isQuitting && config.settings.minimizeToTray) {
      event.preventDefault();
      created.hide();
      showTrayHintOnce();
      return;
    }
    saveGeometry();
  });

  created.on('closed', () => {
    mainWindow = null;
  });

  if (useDevServer) {
    void created.loadURL(DEV_SERVER_URL);
  } else {
    void created.loadFile(indexFile);
  }

  return created;
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/**
 * Tell the user (once per launch) that closing the window kept the app running.
 *
 * Without it a first-time user closes the window, sees it vanish and assumes the
 * recording stopped — the opposite of the intended 常驻托盘 behaviour.
 */
function showTrayHintOnce(): void {
  if (trayHintShown) return;
  trayHintShown = true;
  try {
    if (!Notification.isSupported()) return;
    const hint = new Notification({
      title: APP_NAME,
      body: '应用已最小化到系统托盘，录制会继续进行。点击托盘图标可随时恢复窗口。',
      silent: true,
    });
    hint.on('click', showMainWindow);
    hint.show();
  } catch {
    /* a missing notification service must never break window closing */
  }
}

/* -------------------------------------------------------------------------- */
/* Tray                                                                       */
/* -------------------------------------------------------------------------- */

function createTray(): Tray {
  const image = loadAppIcon();
  const trayImage = image.getSize().width > 16 ? image.resize({ width: 16, height: 16 }) : image;
  const created = new Tray(trayImage);


  created.setToolTip(`${APP_NAME} — m3u8 录制工作室`);
  created.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开 StreamForge', click: showMainWindow },
      {
        label: '检查当前服务器',
        click: () => {
          const active = activeServerRecord();
          if (!active) return;
          void probeServer(active.baseUrl, {
            allowInsecureTls: active.allowInsecureTls,
          }).then((result) => {
            const text = result.ok
              ? `${active.name}：在线，${result.latencyMs ?? '?'} ms，v${result.version ?? '?'}`
              : `${active.name}：${result.error ?? '无法连接'}`;
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send(IPC.serverProbe, { serverId: active.id, result });
            }
            created.setToolTip(`${APP_NAME} — ${text}`);
          });
        },
      },
      {
        label: '检查更新…',
        click: () => {
          void checkForUpdatesAndPrompt();
        },
      },
      { type: 'separator' },
      {
        label: '退出程序',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]),
  );

  created.on('click', showMainWindow);
  created.on('double-click', showMainWindow);

  return created;
}

/* -------------------------------------------------------------------------- */
/* IPC helpers                                                                */
/* -------------------------------------------------------------------------- */

/** Wrap a handler so renderer rejections always carry a readable one-line message. */
function handle<Args extends unknown[], Result>(
  channel: string,
  handler: (...args: Args) => Result | Promise<Result>,
): void {
  ipcMain.handle(channel, async (_event, ...args: unknown[]) => {
    try {
      return await handler(...(args as Args));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ipc] ${channel} failed: ${message}`);
      throw new Error(message);
    }
  });
}

function requireString(value: unknown, field: string, maxLength = 2048): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`"${field}" must be a non-empty string.`);
  }
  if (value.length > maxLength) {
    throw new Error(`"${field}" is too long (max ${maxLength} characters).`);
  }
  return value.trim();
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`"${field}" must be an object.`);
  }
  return value as Record<string, unknown>;
}

/**
 * Read a tri-state optional boolean from a renderer-supplied patch.
 *
 * `undefined` (absent) and `null` (explicitly cleared) both mean "not supplied",
 * which keeps `Partial<>`/`null` IPC payloads interoperable. Anything other than
 * a real boolean is rejected instead of being coerced — `"false"` must never
 * turn certificate verification off.
 */
function requireOptionalBoolean(value: unknown, field: string): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'boolean') {
    throw new Error(`"${field}" must be a boolean.`);
  }
  return value;
}

function optionalToken(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error(`"${field}" must be a string or null.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 8192) throw new Error(`"${field}" is implausibly long.`);
  return trimmed;
}

/* -------------------------------------------------------------------------- */
/* IPC registration                                                           */
/* -------------------------------------------------------------------------- */

function registerIpcHandlers(): void {
  /* -- environment ------------------------------------------------------- */

  handle<[], DesktopPlatformInfo>(IPC.appPlatformInfo, () => {
    const status = requireVault().getStatus();
    return {
      platform: process.platform as DesktopPlatformInfo['platform'],
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron,
      isMaximized: mainWindow?.isMaximized() ?? false,
      isFullScreen: mainWindow?.isFullScreen() ?? false,
      secureStorageAvailable: status.secureStorageAvailable,
      userDataPath: app.getPath('userData'),
      defaultDownloadDir: defaultDownloadDir(),
      isPackaged: app.isPackaged,
    };
  });

  /* -- window controls (fire-and-forget) --------------------------------- */

  ipcMain.on(IPC.windowMinimize, () => {
    mainWindow?.minimize();
  });

  ipcMain.on(IPC.windowToggleMaximize, () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    emitWindowState();
  });

  ipcMain.on(IPC.windowClose, () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (config.settings.minimizeToTray) {
      mainWindow.hide();
      showTrayHintOnce();
      return;
    }
    isQuitting = true;
    mainWindow.close();
  });

  /* -- server profiles --------------------------------------------------- */

  handle<[], DesktopServerProfile[]>(IPC.serversList, () =>
    config.servers.map((server) => toPublicProfile(server)),
  );

  handle<[], DesktopServerProfile | null>(IPC.serversActive, () => {
    const active = activeServerRecord();
    return active ? toPublicProfile(active) : null;
  });

  handle<[unknown], DesktopServerProfile>(IPC.serversAdd, (input) => {
    const record = asRecord(input, 'input');
    const name = requireString(record.name, 'name', 64);
    const { baseUrl } = normalizeServerUrl(requireString(record.baseUrl, 'baseUrl', 2048));

    if (config.servers.some((server) => server.baseUrl === baseUrl)) {
      throw new Error('A profile for this server address already exists.');
    }

    const created = createServerProfileRecord(
      {
        name,
        baseUrl,
        isDefault: config.servers.length === 0,
        allowInsecureTls:
          requireOptionalBoolean(record.allowInsecureTls, 'allowInsecureTls') ?? false,
      },
      { id: randomUUID(), now: nowIso() },
    );

    persistConfig({
      ...config,
      servers: [...config.servers, created],
      activeServerId: config.activeServerId ?? created.id,
    });

    return toPublicProfile(findServer(created.id));
  });

  handle<[unknown, unknown], DesktopServerProfile>(IPC.serversUpdate, (id, patch) => {
    const target = findServer(requireString(id, 'id', 64));
    const rawPatch = asRecord(patch, 'patch');

    let nextName = target.name;
    let nextBaseUrl = target.baseUrl;
    let nextWsUrl = target.wsUrl;

    if (rawPatch.name !== undefined) {
      nextName = requireString(rawPatch.name, 'name', 64);
    }

    if (rawPatch.baseUrl !== undefined) {
      const normalized = normalizeServerUrl(requireString(rawPatch.baseUrl, 'baseUrl', 2048));
      nextBaseUrl = normalized.baseUrl;
      nextWsUrl = normalized.wsUrl;
      const clash = config.servers.some(
        (server) => server.id !== target.id && server.baseUrl === nextBaseUrl,
      );
      if (clash) throw new Error('Another profile already uses this server address.');
    }

    if (rawPatch.isDefault !== undefined && typeof rawPatch.isDefault !== 'boolean') {
      throw new Error('"isDefault" must be a boolean.');
    }

    const nextAllowInsecureTls = requireOptionalBoolean(
      rawPatch.allowInsecureTls,
      'allowInsecureTls',
    );
    // Moving a "self-signed" profile to a new host must not silently carry the
    // opt-out with it: the certificate has to be vetted again for that origin.
    const baseUrlChanged = nextBaseUrl !== target.baseUrl;
    const allowInsecureTls =
      baseUrlChanged && nextAllowInsecureTls === null
        ? false
        : (nextAllowInsecureTls ?? target.allowInsecureTls);

    const makeDefault = rawPatch.isDefault === true;

    const servers = config.servers.map((server) => {
      if (server.id === target.id) {
        const next: ServerProfileRecord = {
          ...server,
          name: nextName,
          baseUrl: nextBaseUrl,
          wsUrl: nextWsUrl,
          allowInsecureTls,
          isDefault: makeDefault ? true : server.isDefault,
          updatedAt: nowIso(),
        };
        return next;
      }
      return makeDefault ? { ...server, isDefault: false } : server;
    });

    persistConfig({ ...config, servers });
    return toPublicProfile(findServer(target.id));
  });

  handle<[unknown], void>(IPC.serversRemove, (id) => {
    const target = findServer(requireString(id, 'id', 64));
    const remaining = config.servers.filter((server) => server.id !== target.id);

    requireVault().clear(target.id);
    persistConfig({
      ...config,
      servers: remaining,
      activeServerId:
        config.activeServerId === target.id ? (remaining[0]?.id ?? null) : config.activeServerId,
    });
  });

  handle<[unknown], void>(IPC.serversSetActive, (id) => {
    const target = findServer(requireString(id, 'id', 64));
    persistConfig({
      ...config,
      activeServerId: target.id,
      servers: config.servers.map((server) => ({
        ...server,
        isDefault: server.id === target.id,
      })),
    });
  });

  /* -- token vault ------------------------------------------------------- */

  handle<[unknown, unknown], void>(IPC.vaultSaveTokens, (id, tokens) => {
    const target = findServer(requireString(id, 'id', 64));
    const rawTokens = asRecord(tokens, 'tokens');

    const status = requireVault().writeTokens(target.id, {
      accessToken: optionalToken(rawTokens.accessToken, 'accessToken'),
      refreshToken: optionalToken(rawTokens.refreshToken, 'refreshToken'),
    });

    if (!status.secureStorageAvailable) {
      console.warn(
        `[vault] OS secure storage unavailable — tokens for "${target.name}" kept in memory only.`,
      );
    }
  });

  /* -- probe / URL validation -------------------------------------------- */

  handle<[unknown, unknown], HealthProbeResult>(IPC.serverProbe, async (baseUrl, options) => {
    const raw = requireString(baseUrl, 'baseUrl', 2048);
    const normalized = tryNormalizeServerUrl(raw);

    if (!normalized.ok) {
      return {
        ok: false,
        latencyMs: null,
        version: null,
        engineAvailable: null,
        error: normalized.error,
        statusCode: null,
        probedUrl: raw,
      };
    }

    const result = await probeServer(normalized.baseUrl, {
      allowInsecureTls: probeAllowsInsecureTls(normalized.baseUrl, config.servers, options),
    });

    if (config.servers.some((server) => server.baseUrl === normalized.baseUrl)) {
      persistConfig({
        ...config,
        servers: config.servers.map((server) =>
          server.baseUrl === normalized.baseUrl
            ? {
                ...server,
                lastLatencyMs: result.latencyMs,
                lastCheckedAt: result.ok ? nowIso() : server.lastCheckedAt,
                serverVersion: result.version ?? server.serverVersion,
              }
            : server,
        ),
      });
    }

    return result;
  });

  handle<[unknown], ServerUrlValidation>(IPC.serverValidateUrl, (baseUrl) => {
    if (typeof baseUrl !== 'string') return { ok: false, error: 'Server address is required.' };
    return tryNormalizeServerUrl(baseUrl);
  });

  /* -- settings --------------------------------------------------------- */

  handle<[], DesktopSettings>(IPC.settingsGet, () => config.settings);

  handle<[unknown], DesktopSettings>(IPC.settingsUpdate, (patch) => {
    const rawPatch = asRecord(patch, 'patch');

    if (rawPatch.downloadDir !== undefined && rawPatch.downloadDir !== null) {
      const candidate = requireString(rawPatch.downloadDir, 'downloadDir', 1024);
      if (!path.isAbsolute(candidate)) {
        throw new Error('The archive folder must be an absolute path.');
      }
      if (!existsSync(candidate)) mkdirSync(candidate, { recursive: true });
    }

    if (rawPatch.playerKind !== undefined && rawPatch.playerKind !== null) {
      if (typeof rawPatch.playerKind !== 'string' || !PLAYER_KINDS.has(rawPatch.playerKind)) {
        throw new Error('"playerKind" must be one of potplayer, mpv, vlc or custom.');
      }
    }

    const previous = config.settings;
    const merged = DesktopSettingsSchema.parse({ ...previous, ...rawPatch });
    persistConfig({ ...config, settings: merged });

    if (merged.launchAtLogin !== previous.launchAtLogin) {
      app.setLoginItemSettings({ openAtLogin: merged.launchAtLogin, openAsHidden: true });
    }

    return merged;
  });

  handle<[], string | null>(IPC.dialogChooseDirectory, async () => {
    const result = await dialog.showOpenDialog({
      title: 'Choose the local archive folder',
      defaultPath: currentDownloadDir(true),
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: 'Use this folder',
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  /**
   * Native "Save as…" for a finished recording.
   *
   * The renderer passes only a *suggested* name; the real path comes back from the
   * OS dialog, and only that exact path is approved for the follow-up download.
   */
  handle<[unknown], { saveDir: string; fileName: string } | null>(
    IPC.dialogSaveFile,
    async (defaultFileName) => {
      const suggestedName = sanitizeFileName(typeof defaultFileName === 'string' ? defaultFileName : '');
      const options = {
        title: '保存录制文件',
        defaultPath: path.join(currentDownloadDir(true), suggestedName),
        buttonLabel: '保存',
      };
      const result =
        mainWindow && !mainWindow.isDestroyed()
          ? await dialog.showSaveDialog(mainWindow, options)
          : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) return null;

      const chosenPath = path.resolve(result.filePath);
      approvedSavePaths.add(chosenPath);
      return { saveDir: path.dirname(chosenPath), fileName: path.basename(chosenPath) };
    },
  );

  handle<[], string | null>(IPC.dialogChoosePlayer, async () => {
    const filters =
      process.platform === 'win32'
        ? [{ name: 'Player executable', extensions: ['exe'] }]
        : [{ name: 'All files', extensions: ['*'] }];

    const result = await dialog.showOpenDialog({
      title: 'Choose a media player executable',
      properties: ['openFile'],
      filters,
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  handle<[], LocalPlayerAvailability>(IPC.playersDetect, () => detectLocalPlayers());

  /* -- signed download -> local archive ---------------------------------- */

  handle<[unknown], DownloadResult>(IPC.downloadStart, (request) => {
    const raw = asRecord(request, 'request');
    const url = requireString(raw.url, 'url', 4096);
    const fileName = requireString(raw.fileName, 'fileName', 512);

    const ticket = typeof raw.ticket === 'string' ? raw.ticket : null;
    const openWhenDone = raw.openWhenDone === true;
    if (typeof raw.saveDir === 'string' && path.isAbsolute(raw.saveDir) &&
        typeof raw.fileName === 'string' && path.basename(raw.fileName) === raw.fileName) {
      const selected = path.join(raw.saveDir, raw.fileName);
      if (approvedSavePaths.delete(selected)) {
        return requireDownloads().download({ url, fileName, ticket, openWhenDone }, selected);
      }
    }
    const requestedDir =
      typeof raw.saveDir === 'string' && raw.saveDir.trim().length > 0
        ? raw.saveDir.trim()
        : currentDownloadDir(true);

    if (!path.isAbsolute(requestedDir)) {
      throw new Error('The download folder must be an absolute path.');
    }

    // The renderer may only write inside the folders this app manages.
    assertPathInsideAnyDir(allowedPathRoots(), requestedDir, { allowEqual: true });
    if (!existsSync(requestedDir)) mkdirSync(requestedDir, { recursive: true });

    const payload: DownloadRequest = {
      url,
      fileName,
      ticket,
      saveDir: requestedDir,
      openWhenDone,
    };

    return requireDownloads().download(payload);
  });

  handle<[unknown], boolean>(IPC.downloadCancel, (id) =>
    requireDownloads().cancel(requireString(id, 'id', 128)),
  );

  /* -- player / shell --------------------------------------------------- */

  handle<[unknown], void>(IPC.playerOpen, async (input) => {
    const raw = asRecord(input, 'input');
    const mediaPath = requireString(raw.path, 'path', 4096);

    // An explicitly requested kind wins; otherwise fall back to the setting.
    const playerKind: PlayerKind | null =
      typeof raw.playerKind === 'string' && PLAYER_KINDS.has(raw.playerKind)
        ? (raw.playerKind as PlayerKind)
        : config.settings.playerKind;

    // Only a `custom` player may use a `playerPath`. For potplayer/mpv/vlc the
    // renderer-supplied path is dropped here so a stale "custom" selection can
    // never leak into a named-player launch.
    const requestedPath =
      typeof raw.playerPath === 'string' && raw.playerPath.trim().length > 0
        ? raw.playerPath.trim()
        : null;
    const playerPath =
      playerKind === 'custom' ? (requestedPath ?? config.settings.playerPath) : null;

    await openWithLocalPlayer({ path: mediaPath, playerKind, playerPath });
  });

  handle<[unknown], void>(IPC.shellReveal, (targetPath) => {
    const value = requireString(targetPath, 'path', 4096);
    assertPathInsideAnyDir(allowedPathRoots(), value, { allowEqual: false });
    if (!existsSync(value)) throw new Error(`Path not found: ${value}`);
    shell.showItemInFolder(path.resolve(value));
  });

  /* -- self-update ------------------------------------------------------- */

  handle<[], DesktopUpdateState>(IPC.updateGetState, () => requireUpdater().getState());

  handle<[], DesktopUpdateState>(IPC.updateCheck, () => requireUpdater().checkForUpdates());

  handle<[], DesktopUpdateState>(IPC.updateDownload, () => requireUpdater().downloadUpdate());

  handle<[], boolean>(IPC.updateCancelDownload, () => requireUpdater().cancelDownload());

  handle<[], void>(IPC.updateInstall, () => requireUpdater().installUpdate());

  handle<[unknown], void>(IPC.shellOpenExternal, async (url) => {
    const value = requireString(url, 'url', 4096);

    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error('Not a valid URL.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Only http(s) links can be opened externally.');
    }
    await shell.openExternal(parsed.toString());
  });
}

/* -------------------------------------------------------------------------- */
/* Bootstrap                                                                  */
/* -------------------------------------------------------------------------- */

function bootstrap(): void {
  app.setAppUserModelId(APP_USER_MODEL_ID);

  // `preload.ts` reads this so the renderer can show the real app version; it is
  // not injected by the build, so publish it here before the window is created.
  process.env.STREAMFORGE_DESKTOP_VERSION = app.getVersion();

  mkdirSync(app.getPath('userData'), { recursive: true });
  configPath = path.join(app.getPath('userData'), 'config.json');
  config = loadConfig(configPath);

  // Apply the persisted "launch at login" preference once per launch.
  app.setLoginItemSettings({ openAtLogin: config.settings.launchAtLogin, openAsHidden: true });

  updater = new DesktopUpdater({
    currentVersion: app.getVersion(),
    installKind: detectInstallKind(),
    // NSIS builds stage the installer under userData; the portable build must
    // land the new `.exe` next to the running one so shortcuts keep working.
    updatesDir: path.join(app.getPath('userData'), 'updates'),
    portableDir: process.env.PORTABLE_EXECUTABLE_DIR || undefined,
    log: (message) => console.log(message),
    emitState: (state) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send(IPC.updateStateChanged, state);
      }
    },
    revealInstaller: (filePath) => shell.showItemInFolder(filePath),
    quitApp: () => {
      // The installer replaces this executable, so a minimise-to-tray close would
      // deadlock the upgrade: quit for real.
      isQuitting = true;
      app.quit();
    },
  });

  vault = new TokenVault(app.getPath('userData'));
  vault.prune(config.servers.map((server) => server.id));

  const vaultStatus = vault.getStatus();
  if (vaultStatus.warning) console.warn(`[vault] ${vaultStatus.warning}`);

  downloads = new DownloadManager({
    getSettings: () => config.settings,
    // The download ticket is fetched from the profile's origin, so the opt-out is
    // resolved per request URL against the stored profiles — including every
    // redirect hop, which re-enters the downloader's `openStream` separately.
    resolveAllowInsecureTls: (url) => originAllowsInsecureTls(url, config.servers),
    emitProgress: (event: DownloadProgressEvent) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send(IPC.downloadProgress, event);
      }
    },
    onCompleted: async (result) => {
      // "Recording finished" → pull it into the local player automatically.
      try {
        await openWithLocalPlayer({
          path: result.savedPath,
          playerKind: config.settings.playerKind,
          // A leftover path from a previous `custom` selection must not override
          // a now-explicit PotPlayer/mpv/VLC preference.
          playerPath: config.settings.playerKind === 'custom' ? config.settings.playerPath : null,
        });
      } catch (error) {
        console.warn(
          `[download] could not auto-open ${result.savedPath}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
  });

  registerIpcHandlers();

  installCertificateErrorPolicy();

  mainWindow = createMainWindow();
  tray = createTray();

  app.on('activate', showMainWindow);
}

/**
 * Certificate policy for Chromium's own transports.
 *
 * The renderer's `fetch` (apiClient) and the WebSocket handshake never touch the
 * Node transports above, so they need their own hook. Two Electron APIs could
 * express the opt-out; only one of them can be port-precise:
 *
 * - `session.setCertificateVerifyProc(request, cb)` is handed a
 *   `CertificateVerifyProcProcRequest`, which exposes `hostname` but **not** the
 *   port. Its `verificationResult` is also spelled `net::OK` (not `OK`) for a
 *   valid chain, so a naive `=== 'OK'` test rejects every trusted certificate.
 *   It is therefore unusable for an exact-origin rule.
 * - `app.on('certificate-error', …, url, …)` only fires *after* verification
 *   failed and hands over the full request URL — scheme, host **and** port —
 *   for both `https://…` fetches and `wss://…` handshakes. That is the origin
 *   the policy needs.
 *
 * Default deny: the event is left to its default (the request fails) unless the
 * URL's exact origin belongs to an `https:` profile the user marked as
 * self-signed. Nothing here is a global switch.
 *
 * Known limitation (Chromium, not this policy): the network service caches a
 * certificate decision per host+port for the lifetime of the process, so
 * *revoking* an opt-in mid-session does not retroactively reject a connection
 * the user already authorised — it takes effect on the next launch. A fresh
 * origin with no opt-in is always refused. Verified against Electron 33.
 */
function installCertificateErrorPolicy(): void {
  app.on('certificate-error', (event, _webContents, url, error, _certificate, callback) => {
    if (!certificateErrorIsAllowed(url, config.servers)) {
      // Fail closed: leave the default rejection in place.
      console.warn(`[tls] refused untrusted certificate for ${url} (${error})`);
      return;
    }
    console.warn(`[tls] accepting self-signed certificate for opted-in origin ${url} (${error})`);
    event.preventDefault();
    callback(true);
  });
}

// Single instance: focus the existing window instead of starting a second tray.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showMainWindow);

  app.on('window-all-closed', () => {
    // Windows: keep running in the tray unless the user really quit.
    if (!isQuitting && config.settings.minimizeToTray) return;
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    downloads?.cancelAll();
    stopUpdateChecks();
    updater?.cancelDownload();
    tray?.destroy();
    tray = null;
  });

  app
    .whenReady()
    .then(bootstrap)
    .catch((error: unknown) => {
      console.error('[main] failed to start:', error);
      dialog.showErrorBox(
        'StreamForge could not start',
        error instanceof Error ? error.message : String(error),
      );
      app.quit();
    });
}
