/** IPC channel names shared with the sandboxed preload (see preload/index.ts). */
export const DESKTOP_CHANNELS = {
  openPath: 'desktop:open-path',
  pickFolder: 'desktop:pick-folder',
  /** Consolidated local-DB read/write channel ({domain, op, args} -> {success, message, data}). */
  dataInvoke: 'desktop:data:invoke',
  authClearCachedSession: 'desktop:auth:clear-cached-session',
  /** Reads the httpOnly session cookie from Electron's store to update the sync runner's cached identity. */
  authSyncCachedSession: 'desktop:auth:sync-cached-session',
  diagnosticsCollect: 'desktop:diagnostics:collect',
  /** Uses Electron clipboard because navigator.clipboard throws NotAllowedError when unfocused. */
  clipboardWrite: 'desktop:clipboard:write',
  initGetState: 'desktop:init:get-state',
  updateGetState: 'desktop:update:get-state',
  updateCheck: 'desktop:update:check',
  updateDownload: 'desktop:update:download',
  updateInstallNow: 'desktop:update:install-now',
  updateNow: 'desktop:update:now',
  updateDismiss: 'desktop:update:dismiss',
  startupBackgroundGet: 'desktop:startup-background:get',
  startupBackgroundSet: 'desktop:startup-background:set',
  sourceOpenBrowser: 'desktop:source:open-browser',
  windowGetAlwaysOnTop: 'desktop:window:get-always-on-top',
  windowSetAlwaysOnTop: 'desktop:window:set-always-on-top',
  windowSetProgress: 'desktop:window:set-progress',
  windowSetBadge: 'desktop:window:set-badge',
  closeToTrayGet: 'desktop:close-to-tray:get',
  closeToTraySet: 'desktop:close-to-tray:set',
  lockGetState: 'desktop:lock:get-state',
  lockSet: 'desktop:lock:set',
  lockClear: 'desktop:lock:clear',
  lockNow: 'desktop:lock:now',
  captureGet: 'desktop:capture:get',
  captureSet: 'desktop:capture:set',
} as const;

export const DEFAULT_WEB_URL = 'http://localhost:3000';

/** RFC 6761 localhost subdomain; resolves to loopback without hosts-file edits while remaining a trustworthy origin. */
export const LOCAL_APP_HOST = 'projektmanga.localhost';

export function buildLocalWebUrl(port: number): string {
  return `http://${LOCAL_APP_HOST}:${port}`;
}

/** Relative base URL so apps/web's proxy routes requests to the runtime-selected API port. */
export const LOCAL_API_BASE_URL = '/api';

function isValidWebUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export interface ManagedServerUrls {
  webUrl: string;
  apiUrl: string;
}

let managedServerUrls: ManagedServerUrls | null = null;

/** Overrides env URLs once supervised servers bind their runtime ports; pass null to clear. */
export function setManagedServerUrls(urls: ManagedServerUrls | null): void {
  managedServerUrls = urls;
}

export function resolveWebUrl(): string {
  if (managedServerUrls) return managedServerUrls.webUrl;
  const configured = process.env.PROJEKT_MANGA_WEB_URL?.trim();
  if (!configured) {
    return DEFAULT_WEB_URL;
  }

  if (!isValidWebUrl(configured)) {
    console.warn(
      `[config] PROJEKT_MANGA_WEB_URL ("${configured}") is not a valid http(s) URL — falling back to ${DEFAULT_WEB_URL}.`,
    );
    return DEFAULT_WEB_URL;
  }

  return configured;
}

export const DEFAULT_API_URL = 'http://localhost:4000/api';

/** Must match apps/server/src/services/auth.service.ts's SESSION_COOKIE_NAME. */
export const SESSION_COOKIE_NAME = 'pm_session';

export function resolveApiUrl(): string {
  if (managedServerUrls) return managedServerUrls.apiUrl;
  const configured = process.env.PROJEKT_MANGA_API_URL?.trim();
  if (!configured) {
    return DEFAULT_API_URL;
  }

  if (!isValidWebUrl(configured)) {
    console.warn(
      `[config] PROJEKT_MANGA_API_URL ("${configured}") is not a valid http(s) URL — falling back to ${DEFAULT_API_URL}.`,
    );
    return DEFAULT_API_URL;
  }

  return configured;
}
