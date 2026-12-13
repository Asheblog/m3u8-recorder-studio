/**
 * Single source of truth for IPC channel names.
 *
 * Imported by `main.ts` (handlers) and `preload.ts` (callers) so a rename can
 * never desynchronise the two halves. Kept free of `electron` imports.
 */
export const IPC = {
  /* environment */
  appPlatformInfo: 'app:platform-info',

  /* frameless window controls (fire-and-forget) */
  windowMinimize: 'window:minimize',
  windowToggleMaximize: 'window:toggle-maximize',
  windowClose: 'window:close',

  /* main -> renderer pushes */
  windowStateChanged: 'window:state-changed',
  downloadProgress: 'download:progress',

  /* server profiles */
  serversList: 'servers:list',
  serversActive: 'servers:active',
  serversAdd: 'servers:add',
  serversUpdate: 'servers:update',
  serversRemove: 'servers:remove',
  serversSetActive: 'servers:set-active',
  serverProbe: 'server:probe',
  serverValidateUrl: 'server:validate-url',

  /* token vault */
  vaultSaveTokens: 'vault:save-tokens',

  /* settings */
  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',

  /* native dialogs */
  dialogChooseDirectory: 'dialog:choose-directory',
  dialogChoosePlayer: 'dialog:choose-player',
  dialogSaveFile: 'dialog:save-file',

  /* local players */
  playersDetect: 'players:detect',
  playerOpen: 'player:open',

  /* downloads */
  downloadStart: 'download:start',
  downloadCancel: 'download:cancel',

  /* shell */
  shellReveal: 'shell:reveal',
  shellOpenExternal: 'shell:open-external',

  /* self-update */
  updateGetState: 'update:get-state',
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  updateCancelDownload: 'update:cancel-download',
  updateInstall: 'update:install',
  updateStateChanged: 'update:state-changed',
} as const;

export type IpcChannel = (typeof IPC)[keyof typeof IPC];
