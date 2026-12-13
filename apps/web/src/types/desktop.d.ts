/**
 * Renderer-side copy of the `window.streamForgeDesktop` bridge contract.
 *
 * Source of truth: `apps/desktop/src/bridge.ts` (type-only module). Copied
 * verbatim so `apps/web` type-checks and builds without depending on the
 * Electron package. **Keep the two in sync** — if `bridge.ts` changes, this file
 * must change with it.
 *
 * Security notes that matter to the web layer:
 * - tokens are owned by the Electron main process (DPAPI / Keychain /
 *   libsecret). The renderer only ever holds them in memory; nothing here may
 *   be copied into `localStorage`, `sessionStorage` or IndexedDB.
 * - there is no generic `invoke(channel)` escape hatch: every capability below
 *   is an explicit, validated IPC hop.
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
 * `baseUrl` / `wsUrl` are normalized by the main process: no trailing slash,
 * only `http:`/`https:` (yielding `ws:`/`wss:`), never credentials/query/hash.
 */
export interface DesktopServerProfile {
  id: string;
  name: string;
  /** Normalized origin (+ optional base path), e.g. `http://192.168.1.9:3000`. */
  baseUrl: string;
  /** Derived WebSocket endpoint, e.g. `ws://192.168.1.9:3000/ws`. */
  wsUrl: string;
  accessToken: string | null;
  refreshToken: string | null;
  isDefault: boolean;
  lastLatencyMs: number | null;
  /** ISO-8601 timestamp of the last successful probe. */
  lastCheckedAt: string | null;
  /** `version` reported by `/api/health` on the last probe. */
  serverVersion: string | null;
  /**
   * The server uses a self-signed / untrusted TLS certificate and the user
   * explicitly allowed it. Only ever appropriate for a LAN NAS: enabling it
   * disables MITM protection for that one profile.
   *
   * Only `true` when the user ticked 「允许自签名 HTTPS 证书」 in the add/edit
   * form; it is never inferred. Optional here purely so a test double does not
   * have to spell it out — the main process always sends it.
   */
  allowInsecureTls?: boolean;
}

/** Result of a `/api/health` probe issued by the main process. */
export interface HealthProbeResult {
  ok: boolean;
  latencyMs: number | null;
  version: string | null;
  engineAvailable: boolean | null;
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
  autoSyncDownloads: boolean;
  minimizeToTray: boolean;
  launchAtLogin: boolean;
  /** Silently check GitHub Releases on launch and periodically while in the tray. */
  autoCheckUpdates?: boolean;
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

/** Snapshot of the desktop client's self-update state. */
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
  saveDir: string;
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

  /* -- frameless custom titlebar (`frame: false` + `titleBarStyle: 'hidden'`) -- */
  windowMinimize(): void;
  windowToggleMaximize(): void;
  windowClose(): void;
  /** Subscribe to main-process window state; returns an unsubscribe function. */
  onWindowStateChange(callback: (state: WindowStateEvent) => void): () => void;

  /* -- multi-server profiles + token vault ------------------------------- */
  listServers(): Promise<DesktopServerProfile[]>;
  getActiveServer(): Promise<DesktopServerProfile | null>;
  addServer(input: {
    name: string;
    baseUrl: string;
    /** Optional: see {@link DesktopServerProfile.allowInsecureTls}. */
    allowInsecureTls?: boolean;
  }): Promise<DesktopServerProfile>;
  updateServer(
    id: string,
    patch: Partial<Pick<DesktopServerProfile, 'name' | 'baseUrl' | 'isDefault'>> & {
      /** Optional: see {@link DesktopServerProfile.allowInsecureTls}. */
      allowInsecureTls?: boolean;
    },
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
   * Certificates are verified by default. `options.allowInsecureTls` only affects
   * a URL that is **not** a saved profile — for a stored server the persisted
   * `allowInsecureTls` is authoritative. It exists so the "add server" form can
   * probe a self-signed NAS before the profile is saved.
   */
  probeServer(
    baseUrl: string,
    options?: { allowInsecureTls?: boolean },
  ): Promise<HealthProbeResult>;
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
   * Returns the chosen directory + file name, or `null` when cancelled. The chosen
   * directory is whitelisted by the main process for the session so the follow-up
   * `downloadToLocal` may write there.
   */
  chooseSaveFile(defaultFileName?: string | null): Promise<SaveFileChoice | null>;
  detectLocalPlayers(): Promise<LocalPlayerAvailability>;

  /* -- signed download -> local archive ---------------------------------- */
  /**
   * The main process performs the HTTP(S) GET itself (the ticketed URL is
   * self-authorizing, so no `Authorization` header is needed) and streams it to
   * disk with path-traversal protection.
   */
  downloadToLocal(request: DownloadRequest): Promise<DownloadResult>;
  cancelDownload(id: string): Promise<boolean>;
  onDownloadProgress(callback: (event: DownloadProgressEvent) => void): () => void;

  /* -- local player (PotPlayer / MPV / VLC) ------------------------------- */
  /** `spawn(executable, [media], { shell: false })` — no shell interpolation. */
  openWithLocalPlayer(input: {
    path: string;
    playerKind?: PlayerKind | null;
    playerPath?: string | null;
  }): Promise<void>;

  /* -- shell helpers ----------------------------------------------------- */
  revealInFolder(path: string): Promise<void>;
  openExternal(url: string): Promise<void>;

  /* -- self-update ------------------------------------------------------- */
  /** Optional so a renderer can talk to an older main process without a crash. */
  getUpdateState?(): Promise<DesktopUpdateState>;
  checkForUpdates?(): Promise<DesktopUpdateState>;
  downloadUpdate?(): Promise<DesktopUpdateState>;
  cancelUpdateDownload?(): Promise<boolean>;
  installUpdate?(): Promise<void>;
  onUpdateStateChange?(callback: (state: DesktopUpdateState) => void): () => void;
}

/* -------------------------------------------------------------------------- */
/* Global augmentation                                                        */
/* -------------------------------------------------------------------------- */

declare global {
  interface Window {
    /** Present only inside the Electron desktop client. */
    streamForgeDesktop?: StreamForgeDesktopBridge;
    /** Deprecated alias kept for early web builds; same frozen object. */
    desktopBridge?: StreamForgeDesktopBridge;
  }
}

export {};
