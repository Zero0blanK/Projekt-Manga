import path from 'node:path';
import { app, BrowserWindow, net, session, shell } from 'electron';
import { resolveApiUrl, resolveWebUrl } from '../shared/config';
import { savedMainWindowBounds, trackMainWindowState } from './window-state';
import { isAppLocked, revealLockIfLocked, whenUnlocked } from './app-lock';
import { getDesktopPreferences, setDesktopPreferences } from './desktop-preferences';

const PRELOAD_PATH = path.join(__dirname, '..', 'preload', 'index.js');

// Packaged builds embed the icon in the exe; dev needs it explicitly.
const DEV_ICON_PATH = app.isPackaged
  ? undefined
  : path.join(__dirname, '..', '..', 'build', 'icons', 'icon_256.png');

const LOAD_DEADLINE_MS = 90_000;
const RETRY_DELAY_MS = 1000;
const PROBE_TIMEOUT_MS = 15_000;

// Intercepted by hardenNavigation to re-run loadWebApp without needing IPC on a data: page.
const RETRY_URL = 'https://pm-retry.invalid/';

function connectingHtml(webUrl: string, giveUp: boolean, managed: boolean): string {
  const escaped = webUrl.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const failureHelp = managed
    ? `The app's own services didn't start. Try relaunching; if it keeps happening, copy a diagnostic report from Settings → About and include it in a bug report.`
    : `Make sure the web app is running at <code>${escaped}</code> (<code>npm run dev:web</code>), then retry.`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Projekt Manga</title>
<style>
  html,body{height:100%;margin:0;background:#131720;color:#eef2f8;
    font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;}
  body{display:flex;align-items:center;justify-content:center;}
  .card{text-align:center;max-width:26rem;padding:2rem;}
  h1{font-size:1.05rem;font-weight:600;margin:0 0 .5rem;}
  p{color:#9aa6b8;margin:0;}
  code{background:#1c2230;padding:.15rem .4rem;border-radius:.3rem;font-size:.85em;}
  .spin{width:1.5rem;height:1.5rem;margin:0 auto 1rem;border-radius:50%;
    border:2px solid #2a3142;border-top-color:#23a7e0;animation:s 0.8s linear infinite;}
  @keyframes s{to{transform:rotate(360deg)}}
  button{margin-top:1.25rem;background:#23a7e0;color:#0b1220;border:0;
    padding:.5rem 1.1rem;border-radius:999px;font-weight:600;font-size:.8rem;cursor:pointer;}
</style></head>
<body><div class="card">
${giveUp ? '' : '<div class="spin"></div>'}
<h1>${giveUp ? 'Couldn&#39;t reach the app' : 'Starting Projekt Manga…'}</h1>
<p>${giveUp ? failureHelp : `Waiting for <code>${escaped}</code> to come up.`}</p>
${giveUp ? `<button onclick="location.href='${RETRY_URL}'">Retry</button>` : ''}
</div></body></html>`;
}

const loadGenerations = new WeakMap<BrowserWindow, number>();

// Use Electron's net.fetch (Chromium resolver) rather than Node's fetch: Windows DNS
// returns ENOTFOUND for *.localhost subdomains.
async function isServing(url: string): Promise<boolean> {
  try {
    const response = await net.fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

function isOnOrigin(win: BrowserWindow, webUrl: string): boolean {
  try {
    return new URL(win.webContents.getURL()).origin === new URL(webUrl).origin;
  } catch {
    return false;
  }
}

async function loadWebApp(win: BrowserWindow, managed: boolean): Promise<void> {
  const webUrl = resolveWebUrl();
  const generation = (loadGenerations.get(win) ?? 0) + 1;
  loadGenerations.set(win, generation);
  const superseded = () => win.isDestroyed() || loadGenerations.get(win) !== generation;
  const deadline = Date.now() + LOAD_DEADLINE_MS;

  const showStatus = async (giveUp: boolean) => {
    if (superseded()) return;
    try {
      await win.loadURL(
        `data:text/html;charset=utf-8,${encodeURIComponent(connectingHtml(webUrl, giveUp, managed))}`,
      );
    } catch {
      // Interrupted by a newer navigation, which owns the window now.
    }
  };

  await showStatus(false);
  while (!superseded()) {
    if (await isServing(webUrl)) {
      if (superseded()) return;
      try {
        await win.loadURL(webUrl);
        return;
      } catch {
        // ERR_ABORTED occurs if a user-initiated navigation superseded this load on the same origin.
        if (superseded() || isOnOrigin(win, webUrl)) return;
        await showStatus(false);
      }
    }
    if (Date.now() >= deadline) {
      await showStatus(true);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  }
}

function hardenNavigation(win: BrowserWindow, webUrl: string, retryLoad: () => void): void {
  const allowedOrigin = new URL(webUrl).origin;

  const isAllowed = (targetUrl: string): boolean => {
    try {
      return new URL(targetUrl).origin === allowedOrigin;
    } catch {
      return false;
    }
  };

  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (targetUrl === RETRY_URL) {
      event.preventDefault();
      retryLoad();
      return;
    }
    if (isTrackerSignIn(targetUrl)) {
      event.preventDefault();
      openTrackerSignIn(win, targetUrl, allowedOrigin);
      return;
    }
    // Block file: and other non-app origins; dropped files arrive via importDropped.
    if (!isAllowed(targetUrl)) {
      event.preventDefault();
      openExternalThrottled(targetUrl);
    }
  });

  // Server-side redirects bypass will-navigate.
  win.webContents.on('will-redirect', (event, targetUrl) => {
    if (isTrackerSignIn(targetUrl)) {
      event.preventDefault();
      openTrackerSignIn(win, targetUrl, allowedOrigin);
      return;
    }
    if (!isAllowed(targetUrl)) {
      event.preventDefault();
      console.warn('[window] Blocked a redirect to another origin');
    }
  });

  win.webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !isAllowed(event.url)) {
      event.preventDefault();
    }
  });

  // Always deny so Electron never creates a window with page-chosen options.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAppLocked()) {
      revealLockIfLocked();
      return { action: 'deny' };
    }
    if (isAllowed(url)) openContentWindow(url);
    else openExternalThrottled(url);
    return { action: 'deny' };
  });
}

const TRACKER_SIGN_IN_PAGES = [
  'https://anilist.co/api/v2/oauth/authorize?',
  'https://myanimelist.net/v1/oauth2/authorize?',
  'https://shikimori.io/oauth/authorize?',
  'https://bgm.tv/oauth/authorize?',
];
const isTrackerSignIn = (url: string) => TRACKER_SIGN_IN_PAGES.some((page) => url.startsWith(page));

// Isolated window without preload so third-party OAuth pages stay off the main window while
// still sharing the app session cookie for the callback.
function openTrackerSignIn(main: BrowserWindow, url: string, appOrigin: string): void {
  const popup = new BrowserWindow({
    parent: main,
    width: 560,
    height: 780,
    title: 'Connect a tracker',
    backgroundColor: '#131720',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  let finished = false;
  const backToApp = (event: Electron.Event, target: string) => {
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      return;
    }
    // Keep tracker pages and /api/trackers/* callback inside the popup.
    if (parsed.origin !== appOrigin || parsed.pathname.startsWith('/api/trackers/')) return;
    event.preventDefault();
    finished = true;
    if (!main.isDestroyed()) void main.loadURL(target).catch(() => undefined);
    popup.close();
  };
  popup.webContents.on('will-navigate', backToApp);
  popup.webContents.on('will-redirect', backToApp);
  popup.webContents.setWindowOpenHandler(({ url: opened }) => {
    openExternalThrottled(opened);
    return { action: 'deny' };
  });
  popup.on('closed', () => {
    if (!finished && !main.isDestroyed()) main.webContents.reload();
  });
  void popup.loadURL(url).catch(() => undefined);
}

const EXTERNAL_OPENS_ALLOWED = 5;
const EXTERNAL_OPEN_WINDOW_MS = 10_000;
let externalOpens: number[] = [];

function openExternalThrottled(url: string): void {
  const now = Date.now();
  externalOpens = externalOpens.filter((at) => now - at < EXTERNAL_OPEN_WINDOW_MS);
  if (externalOpens.length >= EXTERNAL_OPENS_ALLOWED) {
    console.warn('[window] Ignored an external link: too many in a row');
    return;
  }
  externalOpens.push(now);
  openExternalIfSafe(url);
}

function devToolsAllowed(): boolean {
  return !app.isPackaged || process.env.PROJEKT_MANGA_DEVTOOLS === '1';
}

const MAX_CONTENT_WINDOWS = 8;
const contentWindows = new Set<BrowserWindow>();
let windowArguments: string[] | undefined;

const MIN_SIZE = { width: 1024, height: 680 };

function appWindowOptions(): Electron.BrowserWindowConstructorOptions {
  return {
    width: 1280,
    height: 860,
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    title: 'Projekt Manga',
    backgroundColor: '#131720',
    icon: DEV_ICON_PATH,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: PRELOAD_PATH,
      additionalArguments: windowArguments,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  };
}

function attachWindowHandlers(win: BrowserWindow, reload: () => void): void {
  win.webContents.on('before-input-event', (_event, input) => {
    if (input.type !== 'keyDown') return;
    const isF12 = input.key === 'F12';
    const isInspectChord = input.control && input.shift && input.key.toLowerCase() === 'i';
    if ((isF12 || isInspectChord) && devToolsAllowed()) {
      win.webContents.toggleDevTools();
    }
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    console.error(`[window] Renderer process gone (${details.reason}), reloading`, details);
    if (!win.isDestroyed()) reload();
  });
  win.webContents.on('unresponsive', () => console.warn('[window] Renderer became unresponsive'));
  win.webContents.on('responsive', () => console.warn('[window] Renderer responsive again'));
  win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    // -3 is ERR_ABORTED (navigation superseded), not a load failure.
    if (code === -3 || !isMainFrame) return;
    let origin = 'unknown';
    try {
      origin = new URL(url).origin;
    } catch {
      // Keep "unknown".
    }
    console.warn(`[window] Page failed to load (${code} ${description}) at ${origin}`);
  });
  win.webContents.on('preload-error', (_event, _path, error) => {
    console.error('[window] Preload script failed:', error);
  });
}

function openContentWindow(url: string): void {
  if (contentWindows.size >= MAX_CONTENT_WINDOWS) {
    console.warn('[window] Too many windows open; ignoring another');
    return;
  }
  const opener = BrowserWindow.getFocusedWindow();
  const options = appWindowOptions();
  if (opener && !opener.isDestroyed()) {
    const [x, y] = opener.getPosition();
    Object.assign(options, { x: x + 32, y: y + 32 });
  }
  const win = new BrowserWindow(options);
  win.setContentProtection(getDesktopPreferences().hideFromCapture);
  contentWindows.add(win);
  win.on('closed', () => contentWindows.delete(win));
  win.once('ready-to-show', () => win.show());
  const load = () => void win.loadURL(url).catch(() => undefined);
  hardenNavigation(win, resolveWebUrl(), load);
  attachWindowHandlers(win, load);
  load();
}

const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

// Restrict schemes to avoid handing file: or OS protocol handlers (e.g. ms-msdt:) to shell.openExternal.
function openExternalIfSafe(rawUrl: string): void {
  let scheme: string;
  try {
    scheme = new URL(rawUrl).protocol;
  } catch {
    return;
  }

  if (!EXTERNAL_SCHEMES.has(scheme)) {
    console.warn(`[window] Refused to open external URL with scheme "${scheme}"`);
    return;
  }

  void shell.openExternal(rawUrl);
}

function applyContentSecurityPolicy(webUrl: string): void {
  const parsedWebUrl = new URL(webUrl);
  const origin = parsedWebUrl.origin;
  const apiOrigin = new URL(resolveApiUrl()).origin;
  const wsOrigin = `${parsedWebUrl.protocol === 'https:' ? 'wss:' : 'ws:'}//${parsedWebUrl.host}`;
  const scriptEval = app.isPackaged ? "'wasm-unsafe-eval'" : "'unsafe-eval' 'wasm-unsafe-eval'";
  const connectSources = [
    "'self'",
    origin,
    ...(apiOrigin !== origin ? [apiOrigin] : []),
    ...(app.isPackaged ? [] : [wsOrigin]),
    'blob:',
    'data:',
  ].join(' ');

  session.defaultSession.webRequest.onHeadersReceived(
    { urls: [`${origin}/*`] },
    (details, callback) => {
      // Preserve stricter server-sent sandbox CSPs (e.g. untrusted extension SVG icons).
      const existingCsp = Object.entries(details.responseHeaders ?? {})
        .filter(([name]) => name.toLowerCase() === 'content-security-policy')
        .flatMap(([, values]) => values)
        .join('; ');
      if (/\bsandbox\b/i.test(existingCsp) || /\bdefault-src\s+'none'/i.test(existingCsp)) {
        callback({ responseHeaders: details.responseHeaders });
        return;
      }

      // Strip existing CSP case-insensitively so both policies aren't enforced together.
      const responseHeaders = Object.fromEntries(
        Object.entries(details.responseHeaders ?? {}).filter(
          ([name]) => name.toLowerCase() !== 'content-security-policy',
        ),
      );
      callback({
        responseHeaders: {
          ...responseHeaders,
          // Next.js App Router emits inline RSC flight scripts plus our pre-paint theme/splash
          // boot scripts, so script-src keeps 'unsafe-inline' while hardening every other surface.
          'Content-Security-Policy': [
            `default-src 'self' ${origin}`,
            `script-src 'self' ${origin} 'unsafe-inline' ${scriptEval}`,
            `style-src 'self' ${origin} 'unsafe-inline'`,
            `img-src 'self' ${origin} ${apiOrigin} data: blob:`,
            `font-src 'self' ${origin} data:`,
            `connect-src ${connectSources}`,
            `media-src 'self' ${origin} ${apiOrigin} data: blob:`,
            `worker-src 'self' ${origin} blob:`,
            `frame-src 'none'`,
            `object-src 'none'`,
            `base-uri 'self'`,
            `frame-ancestors 'none'`,
            `form-action 'self' ${origin}`,
          ].join('; '),
        },
      });
    },
  );
}

const ALLOWED_PERMISSIONS = new Set(['notifications', 'clipboard-sanitized-write', 'fullscreen']);

function applyPermissionPolicy(webUrl: string): void {
  const allowedOrigin = new URL(webUrl).origin;

  const isAllowed = (permission: string, requestingUrl: string | undefined): boolean => {
    if (!ALLOWED_PERMISSIONS.has(permission)) return false;
    let origin: string | null;
    try {
      origin = requestingUrl ? new URL(requestingUrl).origin : null;
    } catch {
      origin = null;
    }
    return origin === allowedOrigin;
  };

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const requestingUrl = webContents?.getURL();
    const allowed = isAllowed(permission, requestingUrl);
    if (!allowed) {
      console.warn(`[window] Denied "${permission}" permission request`);
    }
    callback(allowed);
  });

  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) =>
    isAllowed(permission, requestingOrigin),
  );
}

export function setHideFromCapture(value: boolean): boolean {
  setDesktopPreferences({ hideFromCapture: value });
  for (const win of BrowserWindow.getAllWindows())
    if (!win.isDestroyed()) win.setContentProtection(value);
  return value;
}

export interface MainWindowOptions {
  /** Passed to sandboxed preload via additionalArguments when using managed servers. */
  apiBaseUrl?: string;
  startHidden?: boolean;
}

let sessionPoliciesApplied = false;

function ensureSessionPolicies(webUrl: string): void {
  if (sessionPoliciesApplied) return;
  sessionPoliciesApplied = true;
  applyContentSecurityPolicy(webUrl);
  applyPermissionPolicy(webUrl);
}

export function createMainWindow(options: MainWindowOptions = {}): BrowserWindow {
  const webUrl = resolveWebUrl();
  ensureSessionPolicies(webUrl);

  windowArguments = options.apiBaseUrl ? [`--pm-api-base-url=${options.apiBaseUrl}`] : undefined;
  const managed = options.apiBaseUrl !== undefined;

  const saved = savedMainWindowBounds(MIN_SIZE);
  const win = new BrowserWindow({ ...appWindowOptions(), ...saved?.bounds });
  win.setContentProtection(getDesktopPreferences().hideFromCapture);
  trackMainWindowState(win);

  if (!options.startHidden)
    win.once('ready-to-show', () => {
      if (saved?.maximized) win.maximize();
      if (!isAppLocked()) win.show();
    });
  hardenNavigation(win, webUrl, () => void loadWebApp(win, managed));
  attachWindowHandlers(win, () => void loadWebApp(win, managed));

  whenUnlocked(() => void loadWebApp(win, managed));

  return win;
}
