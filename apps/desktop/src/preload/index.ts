// Sandboxed preload cannot resolve relative imports; literals must match DESKTOP_CHANNELS
// in shared/config.ts (enforced by tests/channel-parity.cjs).
import { contextBridge, ipcRenderer, webUtils } from 'electron';

const OPEN_PATH_CHANNEL = 'desktop:open-path';
const PICK_FOLDER_CHANNEL = 'desktop:pick-folder';
const DATA_INVOKE_CHANNEL = 'desktop:data:invoke';
const AUTH_CLEAR_CACHED_SESSION_CHANNEL = 'desktop:auth:clear-cached-session';
const AUTH_SYNC_CACHED_SESSION_CHANNEL = 'desktop:auth:sync-cached-session';
const DIAGNOSTICS_COLLECT_CHANNEL = 'desktop:diagnostics:collect';
const CLIPBOARD_WRITE_CHANNEL = 'desktop:clipboard:write';
const INIT_GET_STATE_CHANNEL = 'desktop:init:get-state';
const UPDATE_GET_STATE_CHANNEL = 'desktop:update:get-state';
const UPDATE_CHECK_CHANNEL = 'desktop:update:check';
const UPDATE_DOWNLOAD_CHANNEL = 'desktop:update:download';
const UPDATE_INSTALL_NOW_CHANNEL = 'desktop:update:install-now';
const UPDATE_NOW_CHANNEL = 'desktop:update:now';
const UPDATE_DISMISS_CHANNEL = 'desktop:update:dismiss';
const STARTUP_BACKGROUND_GET_CHANNEL = 'desktop:startup-background:get';
const STARTUP_BACKGROUND_SET_CHANNEL = 'desktop:startup-background:set';
const SOURCE_OPEN_BROWSER_CHANNEL = 'desktop:source:open-browser';
const WINDOW_GET_ALWAYS_ON_TOP_CHANNEL = 'desktop:window:get-always-on-top';
const WINDOW_SET_ALWAYS_ON_TOP_CHANNEL = 'desktop:window:set-always-on-top';
const WINDOW_SET_PROGRESS_CHANNEL = 'desktop:window:set-progress';
const WINDOW_SET_BADGE_CHANNEL = 'desktop:window:set-badge';
const CLOSE_TO_TRAY_GET_CHANNEL = 'desktop:close-to-tray:get';
const CLOSE_TO_TRAY_SET_CHANNEL = 'desktop:close-to-tray:set';
const LOCK_GET_STATE_CHANNEL = 'desktop:lock:get-state';
const LOCK_SET_CHANNEL = 'desktop:lock:set';
const LOCK_CLEAR_CHANNEL = 'desktop:lock:clear';
const LOCK_NOW_CHANNEL = 'desktop:lock:now';
const CAPTURE_GET_CHANNEL = 'desktop:capture:get';
const CAPTURE_SET_CHANNEL = 'desktop:capture:set';
const RENDERER_COMMAND_CHANNEL = 'desktop:command';

const API_BASE_URL_ARG = '--pm-api-base-url=';

// Read from argv (additionalArguments) because sandboxed preload cannot rely on env/imports.
function resolveApiBaseUrlArg(): string | undefined {
  const arg = process.argv.find((value) => value.startsWith(API_BASE_URL_ARG));
  const parsed = arg?.slice(API_BASE_URL_ARG.length).trim();
  return parsed || undefined;
}

contextBridge.exposeInMainWorld('desktop', {
  archives: {
    list: () => ipcRenderer.invoke('desktop:archives:list'),
    import: (kind: 'file' | 'folder' = 'file') =>
      ipcRenderer.invoke('desktop:archives:import', kind),
    openPending: () => ipcRenderer.invoke('desktop:archives:open-pending'),
    importDropped: (file: File) =>
      ipcRenderer.invoke('desktop:archives:import-dropped', webUtils.getPathForFile(file)),
    libraryFolders: () => ipcRenderer.invoke('desktop:archives:library-folders'),
    addLibraryFolder: () => ipcRenderer.invoke('desktop:archives:add-library-folder'),
    removeLibraryFolder: (folder: string) =>
      ipcRenderer.invoke('desktop:archives:remove-library-folder', folder),
    rescan: () => ipcRenderer.invoke('desktop:archives:rescan'),
    page: (id: string, index: number) => ipcRenderer.invoke('desktop:archives:page', id, index),
    remove: (id: string) => ipcRenderer.invoke('desktop:archives:remove', id),
  },
  openPath: (targetPath: string) => ipcRenderer.invoke(OPEN_PATH_CHANNEL, targetPath),
  pickFolder: (title?: string) => ipcRenderer.invoke(PICK_FOLDER_CHANNEL, title),
  apiBaseUrl: resolveApiBaseUrlArg(),
  // `window.desktop?.data` presence is checked by api-client to select local-vs-remote mode.
  data: {
    invoke: (domain: string, op: string, args?: unknown) =>
      ipcRenderer.invoke(DATA_INVOKE_CHANNEL, domain, op, args),
  },
  diagnostics: {
    collect: () => ipcRenderer.invoke(DIAGNOSTICS_COLLECT_CHANNEL),
  },
  clipboard: {
    writeText: (text: string) => ipcRenderer.invoke(CLIPBOARD_WRITE_CHANNEL, text),
  },
  init: {
    getState: () => ipcRenderer.invoke(INIT_GET_STATE_CHANNEL),
  },
  update: {
    getState: () => ipcRenderer.invoke(UPDATE_GET_STATE_CHANNEL),
    check: () => ipcRenderer.invoke(UPDATE_CHECK_CHANNEL),
    download: () => ipcRenderer.invoke(UPDATE_DOWNLOAD_CHANNEL),
    installNow: () => ipcRenderer.invoke(UPDATE_INSTALL_NOW_CHANNEL),
    updateNow: () => ipcRenderer.invoke(UPDATE_NOW_CHANNEL),
    dismiss: (choice: 'later' | 'skip') => ipcRenderer.invoke(UPDATE_DISMISS_CHANNEL, choice),
  },
  startupBackground: {
    getState: () => ipcRenderer.invoke(STARTUP_BACKGROUND_GET_CHANNEL),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke(STARTUP_BACKGROUND_SET_CHANNEL, enabled),
  },
  source: {
    openBrowser: (sourceId: string, options?: { closeWhenPassed?: boolean; show?: boolean }) =>
      ipcRenderer.invoke(SOURCE_OPEN_BROWSER_CHANNEL, {
        sourceId,
        closeWhenPassed: options?.closeWhenPassed === true,
        show: options?.show === true,
      }),
  },
  window: {
    getAlwaysOnTop: () => ipcRenderer.invoke(WINDOW_GET_ALWAYS_ON_TOP_CHANNEL),
    setAlwaysOnTop: (enabled: boolean) =>
      ipcRenderer.invoke(WINDOW_SET_ALWAYS_ON_TOP_CHANNEL, enabled),
    setProgress: (fraction: number | null) =>
      ipcRenderer.invoke(WINDOW_SET_PROGRESS_CHANNEL, fraction),
    setBadge: (count: number, image?: string) =>
      ipcRenderer.invoke(WINDOW_SET_BADGE_CHANNEL, { count, image }),
  },
  lock: {
    getState: () => ipcRenderer.invoke(LOCK_GET_STATE_CHANNEL),
    set: (input: { currentPin?: string; newPin: string; idleMinutes: number }) =>
      ipcRenderer.invoke(LOCK_SET_CHANNEL, input),
    clear: (input: { currentPin: string }) => ipcRenderer.invoke(LOCK_CLEAR_CHANNEL, input),
    lockNow: () => ipcRenderer.invoke(LOCK_NOW_CHANNEL),
  },
  capture: {
    getHidden: () => ipcRenderer.invoke(CAPTURE_GET_CHANNEL),
    setHidden: (hidden: boolean) => ipcRenderer.invoke(CAPTURE_SET_CHANNEL, hidden),
  },
  closeToTray: {
    getState: () => ipcRenderer.invoke(CLOSE_TO_TRAY_GET_CHANNEL),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke(CLOSE_TO_TRAY_SET_CHANNEL, enabled),
  },
  commands: {
    subscribe: (listener: (command: unknown) => void) => {
      const forward = (_event: unknown, command: unknown) => listener(command);
      ipcRenderer.on(RENDERER_COMMAND_CHANNEL, forward);
      return () => {
        ipcRenderer.removeListener(RENDERER_COMMAND_CHANNEL, forward);
      };
    },
  },
  auth: {
    clearCachedSession: () => ipcRenderer.invoke(AUTH_CLEAR_CACHED_SESSION_CHANNEL),
    syncCachedSession: (info: { user_id: string; email: string }) =>
      ipcRenderer.invoke(AUTH_SYNC_CACHED_SESSION_CHANNEL, info),
  },
});
