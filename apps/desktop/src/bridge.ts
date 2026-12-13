/**
 * `@m3u8-studio/desktop` — renderer-facing bridge contract.
 *
 * This module is **type-only** (it erases to nothing at runtime) and imports
 * nothing from `electron`, so the web renderer can `import type` from it or
 * copy it verbatim into `apps/web/src/types/desktop.d.ts`.
 *
 * The object described here is what `preload.ts` exposes through
 * `contextBridge.exposeInMainWorld('streamForgeDesktop', …)`.
 *
 * Security model:
 * - `contextIsolation: true`, `nodeIntegration: false`, `sandbox: false`
 *   (sandbox is off only so the preload can be a CommonJS bundle; the renderer
 *   still has zero Node access).
 * - Every method below is an explicit, argument-validated IPC hop. There is no
 *   generic `invoke(channel, …)` escape hatch: the renderer can never reach an
 *   arbitrary IPC channel or an arbitrary child process.
 * - Tokens are persisted only by the main process through Electron
 *   `safeStorage` (Windows DPAPI / macOS Keychain / libsecret). They are
 *   handed to the renderer in memory so `apiClient` can attach an
 *   `Authorization` header; they are never written to `localStorage`,
 *   `sessionStorage` or IndexedDB by StreamForge itself.
 *
 * @see apps/desktop/src/preload.ts (implementation)
 * @see apps/desktop/src/main.ts      (IPC handlers)
 */

/* -------------------------------------------------------------------------- */
/* Primitives                                                                 */
/* -------------------------------------------------------------------------- */

/** Preferred local player. `custom` means "use `DesktopSettings.playerPath`". */
export type PlayerKind = 'potplayer' | 'mpv' | 'vlc' | 'custom';

export type DesktopPlatform = 'win32' | 'darwin' | 'linux';

/* -------------------------------------------------------------------------- */
/* Server profiles                                                            */
/* -------------------------------------------------------------------------- */

/**
 * One remote StreamForge server ("direct connect" profile).
 *
 * `baseUrl` and `wsUrl` are always normalized by the main process:
 * - no trailing slash,
 * - only `http:` / `https:` (which derive `ws:` / `wss:`),
 * - never contains credentials, a query string or a fragment.
 *
 * `accessToken` / `refreshToken` are decrypted on demand from
 * `userData/vault.json`. When OS secure storage is unavailable the vault
 * degrades to in-memory only, `secureStorageAvailable` becomes `false` and
 * both fields stay `null` after an app restart (never persisted in plaintext).
 */
export interface DesktopServerProfile {
  id: string;
  name: string;
  /** Normalized origin (+ optional base path), e.g. `http://192.168.1.9:3000`. */
  baseUrl: string;
  /** Derived WebSocket endpoint, e.g. `ws://192.168.1.9:3000/ws`. */
  wsUrl: string;
  /**
   * The server uses a self-signed / untrusted TLS certificate and the user
   * explicitly allowed it. `false` (the default) means every `https:` probe and
   * WebSocket connection must present a certificate that chains to a trusted
   * root. Never enable this implicitly — it disables MITM protection for that
   * one profile.
   */
  allowInsecureTls: boolean;
  accessToken: string | null;
  refreshToken: string | null;
  isDefault: boolean;
  lastLatencyMs: number | null;
  /** ISO-8601 timestamp of the last successful probe. */
  lastCheckedAt: string | null;
  /** `version` reported by `/api/health` on the last probe. */
  serverVersion: string | null;
}

/** Result of a `/api/health` probe issued by the main process. */
export interface HealthProbeResult {
  ok: boolean;
  latencyMs: number | null;
  /** Server version string from the health payload, when present. */
  version: string | null;
  /** Whether the server reports a usable download engine (N_m3u8DL-RE/ffmpeg). */
  engineAvailable: boolean | null;
  /** Human readable failure reason (`ECONNREFUSED`, timeout, bad JSON, …). */
  error: string | null;
  statusCode: number | null;
  /** The normalized URL that was probed (echoed for UI display). */
  probedUrl: string;
}

/** Non-throwing URL validation used by the "add server" form. */
export type ServerUrlValidation =
  | { ok: true; baseUrl: string; wsUrl: string }
  | { ok: false; error: string };

/* -------------------------------------------------------------------------- */
/* App / window                                                               */
/* -------------------------------------------------------------------------- */

export interface DesktopPlatformInfo {
  platform: DesktopPlatform;
  appVersion: string;
  electronVersion: string;
  isMaximized: boolean;
  isFullScreen: boolean;
  /** `true` when Electron `safeStorage` can actually encrypt (DPAPI on Windows). */
  secureStorageAvailable: boolean;
  userDataPath: string;
  /** Suggested default archive folder, e.g. `C:\Users\me\Videos\StreamForge`. */
  defaultDownloadDir: string;
  isPackaged: boolean;
}

export interface WindowStateEvent {
  isMaximized: boolean;
  isFullScreen: boolean;
}

/* -------------------------------------------------------------------------- */
/* Settings                                                                   */
/* -------------------------------------------------------------------------- */

export interface DesktopSettings {
  /** Absolute local archive directory; `null` = use `defaultDownloadDir`. */
  downloadDir: string | null;
  playerKind: PlayerKind | null;
  /** Absolute path to a custom player executable (used when kind is `custom`). */
  playerPath: string | null;
  /** Pull finished recordings to the local archive folder automatically. */
  autoSyncDownloads: boolean;
  /** Close button hides to the system tray instead of quitting. */
  minimizeToTray: boolean;
  launchAtLogin: boolean;
  /** Silently check GitHub Releases on launch and periodically while in the tray. */
  autoCheckUpdates: boolean;
}

/* -------------------------------------------------------------------------- */
/* Self-update                                                                */
/* -------------------------------------------------------------------------- */

export type DesktopInstallKind = 'nsis' | 'portable';

export type DesktopUpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'error';

/** Snapshot of the desktop client's self-update state (pushed on every change). */
export interface DesktopUpdateState {
  status: DesktopUpdateStatus;
  currentVersion: string;
  installKind: DesktopInstallKind;
  latestVersion: string | null;
  releaseName: string | null;
  releaseNotes: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  assetName: string | null;
  totalBytes: number | null;
  downloadedBytes: number;
  percent: number | null;
  downloadedPath: string | null;
  error: string | null;
  lastCheckedAt: string | null;
}

/** Absolute executables discovered on this machine; `null` = not found. */
export interface LocalPlayerAvailability {
  potplayer: string | null;
  mpv: string | null;
  vlc: string | null;
}

/* -------------------------------------------------------------------------- */
/* Local downloads                                                            */
/* -------------------------------------------------------------------------- */

/** Result of the native "Save as…" dialog. */
export interface SaveFileChoice {
  /** Absolute directory the user picked. */
  saveDir: string;
  /** File name (may differ from the suggested one). */
  fileName: string;
}

export interface DownloadRequest {
  /** Absolute, ticket-bearing URL returned by `GET /api/files/:id/ticket`. */
  url: string;
  /** Suggested file name; sanitized and sandboxed by the main process. */
  fileName: string;
  /** Optional ticket appended as `?ticket=…` when `url` has no query string. */
  ticket?: string | null;
  /** Override the archive directory for this download only. */
  saveDir?: string | null;
  /** `true` = open the file with the configured player when it finishes. */
  openWhenDone?: boolean;
}

export interface DownloadResult {
  /** Correlates with `DownloadProgressEvent.id`. */
  id: string;
  savedPath: string;
  sizeBytes: number;
  fileName: string;
}

export interface DownloadProgressEvent {
  id: string;
  fileName: string;
  receivedBytes: number;
  totalBytes: number | null;
  /** `0..100`, or `null` when the server sends no `Content-Length`. */
  percent: number | null;
  done: boolean;
  savedPath: string | null;
  error: string | null;
}

/* -------------------------------------------------------------------------- */
/* The bridge                                                                 */
/* -------------------------------------------------------------------------- */

export interface StreamForgeDesktopBridge {
  /** Brand so the renderer can feature-detect with `if (w.streamForgeDesktop)`. */
  readonly isDesktop: true;
  /** Desktop client version, mirrors `app.getVersion()`. */
  readonly version: string;

  /* -- environment ------------------------------------------------------- */
  getPlatformInfo(): Promise<DesktopPlatformInfo>;

  /* -- frameless custom titlebar (`frame: false` + `titleBarStyle: 'hidden'`) */
  /** `ipcRenderer.send('window:minimize')` — fire and forget, no Promise. */
  windowMinimize(): void;
  /** `ipcRenderer.send('window:toggle-maximize')`. */
  windowToggleMaximize(): void;
  /** `ipcRenderer.send('window:close')` — hides to tray when that setting is on. */
  windowClose(): void;
  /** Subscribe to main-process window state; returns an unsubscribe function. */
  onWindowStateChange(callback: (state: WindowStateEvent) => void): () => void;

  /* -- multi-server profiles + token vault ------------------------------- */
  listServers(): Promise<DesktopServerProfile[]>;
  getActiveServer(): Promise<DesktopServerProfile | null>;
  /** `allowInsecureTls` defaults to `false`; only set it for a self-signed server. */
  addServer(input: {
    name: string;
    baseUrl: string;
    allowInsecureTls?: boolean;
  }): Promise<DesktopServerProfile>;
  updateServer(
    id: string,
    patch: Partial<
      Pick<DesktopServerProfile, 'name' | 'baseUrl' | 'isDefault' | 'allowInsecureTls'>
    >,
  ): Promise<DesktopServerProfile>;
  removeServer(id: string): Promise<void>;
  setActiveServer(id: string): Promise<void>;
  /** Encrypt (DPAPI) and persist; pass `null` to clear a token. */
  saveTokens(
    id: string,
    tokens: { accessToken: string | null; refreshToken: string | null },
  ): Promise<void>;
  /**
   * Stateless probe; also refreshes `lastLatencyMs` when `baseUrl` matches a profile.
   *
   * TLS certificates are verified by default. `options.allowInsecureTls` only
   * affects a URL that is **not** a saved profile — for a saved server the
   * persisted `DesktopServerProfile.allowInsecureTls` is authoritative and the
   * argument is ignored. It exists so the "add server" form can probe a
   * self-signed NAS before the profile is stored.
   */
  probeServer(baseUrl: string, options?: { allowInsecureTls?: boolean }): Promise<HealthProbeResult>;
  /** Validate + normalize user input without saving anything. */
  validateServerUrl(baseUrl: string): Promise<ServerUrlValidation>;

  /* -- local settings ---------------------------------------------------- */
  getSettings(): Promise<DesktopSettings>;
  updateSettings(patch: Partial<DesktopSettings>): Promise<DesktopSettings>;
  chooseDirectory(): Promise<string | null>;
  choosePlayerExecutable(): Promise<string | null>;
  /**
   * Native "Save as…" dialog for a finished recording.
   *
   * Returns the chosen directory and file name, or `null` when the user cancels.
   * The main process approves only the selected file for the next download.
   */
  chooseSaveFile(defaultFileName?: string | null): Promise<SaveFileChoice | null>;
  detectLocalPlayers(): Promise<LocalPlayerAvailability>;

  /* -- signed download -> local archive ---------------------------------- */
  /**
   * Main process performs the HTTP(S) GET itself (the ticketed URL is
   * self-authorizing, so no `Authorization` header is needed), streams to
   * disk with path-traversal protection and emits `onDownloadProgress`.
   */
  downloadToLocal(request: DownloadRequest): Promise<DownloadResult>;
  cancelDownload(id: string): Promise<boolean>;
  onDownloadProgress(callback: (event: DownloadProgressEvent) => void): () => void;

  /* -- local player (PotPlayer / MPV / VLC) ------------------------------- */
  /**
   * `spawn(executable, [media], { shell: false })` — no shell interpolation.
   *
   * `playerPath` is only used for `playerKind === 'custom'`. For the named
   * players it is ignored, so a leftover custom path never overrides an
   * explicit PotPlayer/mpv/VLC choice.
   */
  openWithLocalPlayer(input: {
    path: string;
    playerKind?: PlayerKind | null;
    playerPath?: string | null;
  }): Promise<void>;

  /* -- shell helpers ----------------------------------------------------- */
  revealInFolder(path: string): Promise<void>;
  openExternal(url: string): Promise<void>;

  /* -- self-update ------------------------------------------------------- */
  getUpdateState(): Promise<DesktopUpdateState>;
  /** Ask GitHub Releases for the newest published version. */
  checkForUpdates(): Promise<DesktopUpdateState>;
  /** Stream the matched installer to disk (SHA-256 verified when published). */
  downloadUpdate(): Promise<DesktopUpdateState>;
  cancelUpdateDownload(): Promise<boolean>;
  /** Launch the downloaded installer and quit so it can replace this build. */
  installUpdate(): Promise<void>;
  /** Subscribe to main-process update state; returns an unsubscribe function. */
  onUpdateStateChange(callback: (state: DesktopUpdateState) => void): () => void;
}

/* -------------------------------------------------------------------------- */
/* Global augmentation                                                        */
/* -------------------------------------------------------------------------- */

declare global {
  interface Window {
    /** Present only inside the Electron desktop client. */
    streamForgeDesktop?: StreamForgeDesktopBridge;
    /** Deprecated alias kept for early web builds; same object. */
    desktopBridge?: StreamForgeDesktopBridge;
  }
}
