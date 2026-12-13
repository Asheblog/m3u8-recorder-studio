/**
 * Preload — the ONLY bridge between the renderer and the main process.
 *
 * Runs with `contextIsolation: true` and `nodeIntegration: false`, so the
 * renderer never sees `require`, `process` or `ipcRenderer`. We expose a frozen
 * object with a closed set of methods (see `bridge.ts` for the contract):
 *
 * - every method maps to exactly one IPC channel, and
 * - there is deliberately no `invoke(channel, …)` / `send(channel, …)` escape
 *   hatch, so a compromised renderer cannot reach an arbitrary main-process
 *   handler.
 *
 * Subscription helpers return an unsubscribe function and strip the
 * `IpcRendererEvent` argument before calling back into renderer code.
 */

import { contextBridge, ipcRenderer } from 'electron';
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
} from './bridge.js';
import { IPC } from './ipc.js';

function subscribe<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => {
    try {
      callback(payload);
    } catch (error) {
      // A throwing renderer callback must not break the IPC pump.
      console.error(`[preload] listener for "${channel}" threw:`, error);
    }
  };

  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const bridge: StreamForgeDesktopBridge = {
  isDesktop: true,
  version: process.env.STREAMFORGE_DESKTOP_VERSION ?? '0.0.0',

  /* -- environment ------------------------------------------------------- */
  getPlatformInfo: () => ipcRenderer.invoke(IPC.appPlatformInfo) as Promise<DesktopPlatformInfo>,

  /* -- frameless titlebar ------------------------------------------------ */
  windowMinimize: () => {
    ipcRenderer.send(IPC.windowMinimize);
  },
  windowToggleMaximize: () => {
    ipcRenderer.send(IPC.windowToggleMaximize);
  },
  windowClose: () => {
    ipcRenderer.send(IPC.windowClose);
  },
  onWindowStateChange: (callback) => subscribe<WindowStateEvent>(IPC.windowStateChanged, callback),

  /* -- server profiles + vault ------------------------------------------- */
  listServers: () => ipcRenderer.invoke(IPC.serversList) as Promise<DesktopServerProfile[]>,
  getActiveServer: () => ipcRenderer.invoke(IPC.serversActive) as Promise<DesktopServerProfile | null>,
  addServer: (input) =>
    ipcRenderer.invoke(IPC.serversAdd, input) as Promise<DesktopServerProfile>,
  updateServer: (id, patch) =>
    ipcRenderer.invoke(IPC.serversUpdate, id, patch) as Promise<DesktopServerProfile>,
  removeServer: (id) => ipcRenderer.invoke(IPC.serversRemove, id) as Promise<void>,
  setActiveServer: (id) => ipcRenderer.invoke(IPC.serversSetActive, id) as Promise<void>,
  saveTokens: (id, tokens) => ipcRenderer.invoke(IPC.vaultSaveTokens, id, tokens) as Promise<void>,
  probeServer: (baseUrl, options) =>
    ipcRenderer.invoke(IPC.serverProbe, baseUrl, options) as Promise<HealthProbeResult>,
  validateServerUrl: (baseUrl) =>
    ipcRenderer.invoke(IPC.serverValidateUrl, baseUrl) as Promise<ServerUrlValidation>,

  /* -- settings ---------------------------------------------------------- */
  getSettings: () => ipcRenderer.invoke(IPC.settingsGet) as Promise<DesktopSettings>,
  updateSettings: (patch) =>
    ipcRenderer.invoke(IPC.settingsUpdate, patch) as Promise<DesktopSettings>,
  chooseDirectory: () => ipcRenderer.invoke(IPC.dialogChooseDirectory) as Promise<string | null>,
  choosePlayerExecutable: () =>
    ipcRenderer.invoke(IPC.dialogChoosePlayer) as Promise<string | null>,
  chooseSaveFile: (defaultFileName) =>
    ipcRenderer.invoke(IPC.dialogSaveFile, defaultFileName ?? null) as Promise<SaveFileChoice | null>,
  detectLocalPlayers: () =>
    ipcRenderer.invoke(IPC.playersDetect) as Promise<LocalPlayerAvailability>,

  /* -- downloads --------------------------------------------------------- */
  downloadToLocal: (request: DownloadRequest) =>
    ipcRenderer.invoke(IPC.downloadStart, request) as Promise<DownloadResult>,
  cancelDownload: (id) => ipcRenderer.invoke(IPC.downloadCancel, id) as Promise<boolean>,
  onDownloadProgress: (callback) =>
    subscribe<DownloadProgressEvent>(IPC.downloadProgress, callback),

  /* -- player / shell ---------------------------------------------------- */
  openWithLocalPlayer: (input: {
    path: string;
    playerKind?: PlayerKind | null;
    playerPath?: string | null;
  }) => ipcRenderer.invoke(IPC.playerOpen, input) as Promise<void>,
  revealInFolder: (targetPath) => ipcRenderer.invoke(IPC.shellReveal, targetPath) as Promise<void>,
  openExternal: (url) => ipcRenderer.invoke(IPC.shellOpenExternal, url) as Promise<void>,

  /* -- self-update ------------------------------------------------------- */
  getUpdateState: () => ipcRenderer.invoke(IPC.updateGetState) as Promise<DesktopUpdateState>,
  checkForUpdates: () => ipcRenderer.invoke(IPC.updateCheck) as Promise<DesktopUpdateState>,
  downloadUpdate: () => ipcRenderer.invoke(IPC.updateDownload) as Promise<DesktopUpdateState>,
  cancelUpdateDownload: () => ipcRenderer.invoke(IPC.updateCancelDownload) as Promise<boolean>,
  installUpdate: () => ipcRenderer.invoke(IPC.updateInstall) as Promise<void>,
  onUpdateStateChange: (callback) => subscribe<DesktopUpdateState>(IPC.updateStateChanged, callback),
};

const frozenBridge = Object.freeze(bridge);

contextBridge.exposeInMainWorld('streamForgeDesktop', frozenBridge);
// Legacy alias — the renderer may still feature-detect `window.desktopBridge`.
contextBridge.exposeInMainWorld('desktopBridge', frozenBridge);
