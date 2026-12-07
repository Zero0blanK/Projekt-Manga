/**
 * A plain browser window for one source's website, so a Cloudflare challenge or login can
 * be passed, after which the cookies it earned are handed to the local server. A check the
 * app opens by itself runs hidden, as other readers' do; the visible window is for the reader's
 * own "Open in browser", where they can finish a click or CAPTCHA.
 *
 * The window is deliberately not the app: no preload, context isolation and the renderer
 * sandbox on, its own persistent partition per source (never the app's session), no
 * permissions, no downloads and no popups. It presents the Chrome identity of the
 * Chromium underneath (User-Agent, client hints, child frames) instead of Electron's,
 * which challenge pages treat as a bot. When it closes, the partition's cookies for the
 * source's allowed hosts and that User-Agent go to the server's admin-only
 * `PUT /source/:id/browser-session`, which encrypts them; the sandbox then adds them to
 * that source's requests. Cookies never pass through the app's renderer.
 *
 * Only for a server on this machine: Cloudflare ties its clearance to the IP (and
 * User-Agent) that passed the challenge, and the cookies are secrets.
 */
import { app, BrowserWindow, session as electronSession } from 'electron';
import { resolveApiUrl } from '../shared/config';
import {
  applyBrowserIdentityHeaders,
  browserIdentity,
  browserSurfacePatch,
  cookiesForAllowedHosts,
  hasPassedBrowserCheck,
  isChallengeTitle,
  isHostAllowed,
  isLoopbackApi,
  partitionFor,
  startUrlFor,
  type BrowserIdentity,
} from './source-browser-policy';

export interface SourceBrowserResult {
  /** True when cookies were captured and the server stored them. */
  saved: boolean;
  /**
   * True when the site was seen past its check: it closed by itself showing the source's
   * own page, or it left a clearance cookie. A window closed with the check still up may
   * have saved other cookies, but nothing that gets the app past the check.
   */
  passed: boolean;
  /** How many cookies were sent (never their values). */
  cookieCount: number;
  message: string;
}

interface InstalledSourceInfo {
  source_key: string;
  name: string;
  base_url: string;
  allowed_hosts: string[];
  enabled: boolean;
}

const openWindows = new Map<string, Promise<SourceBrowserResult>>();
const windowsBySource = new Map<string, BrowserWindow>();

async function callApi<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${resolveApiUrl().replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  });
  const envelope = (await res.json().catch(() => null)) as {
    success?: boolean;
    message?: string;
    data?: T;
  } | null;
  if (!res.ok || !envelope?.success) {
    throw new Error(envelope?.message || `The server answered ${res.status}`);
  }
  return envelope.data as T;
}

/**
 * An extension engine source: not an installed extension, but in the server's source list.
 * Its only allowed site is its own; the cookies the check earns there let the engine pass
 * Cloudflare when FlareSolverr isn't installed.
 */
async function lookUpEngineSource(sourceId: string): Promise<InstalledSourceInfo> {
  const sources =
    await callApi<Array<{ id: string; name: string; base_url?: string }>>('/source/sources');
  const source = sources.find((row) => row.id === sourceId);
  let host = '';
  try {
    host = new URL(source?.base_url ?? '').hostname;
  } catch {
    // No usable site: refused below.
  }
  if (!source?.base_url || !host) throw new Error('This source is not available');
  return {
    source_key: source.id,
    name: source.name,
    base_url: source.base_url,
    allowed_hosts: [host],
    enabled: true,
  };
}

/** The source's site and allowlist come from the server, never from the renderer. */
async function lookUpSource(sourceId: string): Promise<InstalledSourceInfo> {
  const installed = await callApi<InstalledSourceInfo[]>('/extensions/installed');
  const source = installed.find((row) => row.source_key === sourceId && row.enabled);
  if (!source && sourceId.startsWith('suwayomi-')) return lookUpEngineSource(sourceId);
  if (!source) throw new Error('This source is not installed');
  return {
    ...source,
    allowed_hosts: Array.isArray(source.allowed_hosts)
      ? source.allowed_hosts.filter((host): host is string => typeof host === 'string')
      : [],
  };
}

function isPublicWebUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost')) return false;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
      const [a, b] = host.split('.').map(Number);
      if (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        a >= 224
      ) {
        return false;
      }
    }
    if (host.includes(':')) {
      if (
        host === '::' ||
        host === '::1' ||
        host.startsWith('fc') ||
        host.startsWith('fd') ||
        /^fe[89ab]/i.test(host) ||
        host.startsWith('::ffff:')
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function hardenWindow(win: BrowserWindow, allowedHosts: readonly string[]): void {
  const contents = win.webContents;
  // Block loopback/LAN subresources inside the untrusted source-browser partition so a
  // third-party site cannot probe or call local servers (e.g. 127.0.0.1:47811).
  contents.session.webRequest.onBeforeRequest((details, callback) => {
    if (/^https?:/i.test(details.url) && !isPublicWebUrl(details.url)) {
      callback({ cancel: true });
      return;
    }
    callback({ cancel: false });
  });
  // Popups (a login provider's window, an ad) navigate this window instead, and only to
  // public web pages: no file:, no custom protocols, no loopback/LAN targets.
  contents.setWindowOpenHandler(({ url }) => {
    if (isPublicWebUrl(url)) void win.loadURL(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (!isPublicWebUrl(url)) event.preventDefault();
  });
  contents.on('will-redirect', (event, url) => {
    if (!isPublicWebUrl(url)) event.preventDefault();
  });
  contents.on('will-frame-navigate', (event) => {
    if (event.url && event.url !== 'about:blank' && !isPublicWebUrl(event.url)) {
      event.preventDefault();
    }
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  // A login may pass through other hosts (an identity provider), so navigation is not
  // pinned to the allowlist; the title says which site is showing.
  contents.on('page-title-updated', (event, title) => {
    event.preventDefault();
    let host = '';
    try {
      host = new URL(contents.getURL()).hostname;
    } catch {
      // keep the bare title
    }
    const marker = host && !isHostAllowed(host, allowedHosts) ? ' (other site)' : '';
    win.setTitle(host ? `${title} — ${host}${marker}` : title);
  });
}

/** A check the app runs by itself stays hidden for this long; if it has not passed by then
 * (it needs a click or CAPTCHA), the same window is shown so the reader can finish it. */
const HIDDEN_ATTEMPT_MS = 20_000;

/**
 * Makes the page look like the Chrome it really is, not like Electron. The network identity
 * comes from CDP because Electron has no API for User-Agent client hints, and the
 * override follows child frames (Turnstile runs in one) as well as the top page.
 */
async function disguiseWindow(
  win: BrowserWindow,
  identity: BrowserIdentity,
  hidden: boolean,
): Promise<() => void> {
  const dbg = win.webContents.debugger;
  try {
    dbg.attach('1.3');
  } catch {
    return () => {};
  }

  // Electron creates a new window's renderer lazily, and CDP commands sent before the
  // first navigation wait for it. Give it a throwaway document before overriding it, or
  // awaiting the override would deadlock the real navigation.
  await win.loadURL('about:blank').catch(() => {});

  const surfacePatch = browserSurfacePatch({ hidden, platform: identity.platform });
  const applyTo = async (sessionId?: string) => {
    await dbg
      .sendCommand(
        'Emulation.setUserAgentOverride',
        {
          userAgent: identity.userAgent,
          acceptLanguage: identity.acceptLanguage,
          platform: identity.platform,
          userAgentMetadata: identity.userAgentMetadata,
        },
        sessionId,
      )
      .catch(() => {});
    await dbg.sendCommand('Page.enable', {}, sessionId).catch(() => {});
    await dbg
      .sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: surfacePatch }, sessionId)
      .catch(() => {});
  };

  const onMessage = (
    _event: Electron.Event,
    method: string,
    params: unknown,
    _sessionId: string,
  ) => {
    if (method !== 'Target.attachedToTarget') return;
    const attached = params as {
      sessionId?: unknown;
      waitingForDebugger?: unknown;
    };
    const childId = typeof attached.sessionId === 'string' ? attached.sessionId : '';
    if (!childId) return;
    void (async () => {
      try {
        // The Page and Emulation domains are missing on some worker targets; each command
        // fails on its own, and the target is released either way.
        await applyTo(childId);
        await dbg
          .sendCommand(
            'Target.setAutoAttach',
            { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
            childId,
          )
          .catch(() => {});
      } finally {
        if (attached.waitingForDebugger === true) {
          await dbg.sendCommand('Runtime.runIfWaitingForDebugger', {}, childId).catch(() => {});
        }
      }
    })();
  };

  dbg.on('message', onMessage);
  await applyTo();
  // Child frames (challenges.cloudflare.com's Turnstile, for one) are separate targets
  // and would otherwise keep Electron's own identity.
  await dbg
    .sendCommand('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    })
    .catch(() => {});

  return () => {
    dbg.removeListener('message', onMessage);
    try {
      if (dbg.isAttached()) dbg.detach();
    } catch {
      // Already gone with the window.
    }
  };
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function requestedClientHints(headers: Record<string, string[]>): string[] {
  const hints: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower !== 'accept-ch' && lower !== 'critical-ch') continue;
    for (const entry of Array.isArray(value) ? value : [value]) {
      for (const hint of entry.split(',')) {
        const normalized = hint.trim().toLowerCase();
        if (normalized) hints.push(normalized);
      }
    }
  }
  return hints;
}

/** Rewrites identity headers for every request in the source's session, so subframes and
 * workers cannot leak Electron's User-Agent or Chromium-only client hints. Electron does
 * not send the high-entropy hints a server asks for with Accept-CH, so remember those
 * requests per origin and add them to later HTTPS requests. */
function rewriteIdentityHeaders(ses: Electron.Session, identity: BrowserIdentity): () => void {
  const accepted = new Map<string, Set<string>>();
  const supported = new Set(Object.keys(identity.highEntropyClientHints));
  const maxAcceptedOrigins = 64;
  const onHeadersReceived = (
    details: Electron.OnHeadersReceivedListenerDetails,
    callback: (response: Electron.HeadersReceivedResponse) => void,
  ) => {
    if (/^https:/i.test(details.url) && details.responseHeaders) {
      const origin = originOf(details.url);
      if (origin) {
        for (const hint of requestedClientHints(details.responseHeaders)) {
          if (!supported.has(hint)) continue;
          if (accepted.size >= maxAcceptedOrigins && !accepted.has(origin)) continue;
          const hints = accepted.get(origin) ?? new Set<string>();
          hints.add(hint);
          accepted.set(origin, hints);
        }
      }
    }
    callback({ responseHeaders: details.responseHeaders });
  };
  const onBeforeSendHeaders = (
    details: Electron.OnBeforeSendHeadersListenerDetails,
    callback: (response: Electron.BeforeSendResponse) => void,
  ) => {
    const headers = { ...details.requestHeaders } as Record<string, string | string[]>;
    const secure = /^https:/i.test(details.url);
    applyBrowserIdentityHeaders(headers, identity, secure);
    if (secure) {
      const origin = originOf(details.url);
      const hints = origin ? accepted.get(origin) : undefined;
      if (hints) {
        for (const hint of hints) headers[hint] = identity.highEntropyClientHints[hint];
      }
    }
    callback({ requestHeaders: headers });
  };
  ses.webRequest.onBeforeSendHeaders(onBeforeSendHeaders);
  ses.webRequest.onHeadersReceived(onHeadersReceived);
  return () => {
    ses.webRequest.onBeforeSendHeaders(null);
    ses.webRequest.onHeadersReceived(null);
  };
}

/** A short settle after the last event, so a title or cookie that lands slightly after a
 * navigation is seen on the next check instead of costing another navigation wait. */
const PASSED_SETTLE_MS = 300;

/**
 * How long the source's own page has to stay up, with no check in sight, before a site
 * that set no clearance cookie counts as passed. Not every protected site uses
 * `cf_clearance` (DDoS-Guard, a Cloudflare rule that only sets `__cf_bm`); without this
 * the window waited out the hidden attempt and was shown, asking the reader to do
 * something that was already done.
 */
const PASSED_WITHOUT_CLEARANCE_MS = 6000;

const hasClearance = (cookies: readonly { name: string }[]) =>
  cookies.some((cookie) => cookie.name.toLowerCase() === 'cf_clearance');

/**
 * Closes the hidden window the app opened by itself once it shows the source's own site
 * rather than a browser check: at once when the site has set its clearance cookie, or once
 * the page has stayed past the check for a while when it sets none. A check that needs a
 * click or a CAPTCHA never gets there; the hidden-attempt timeout shows the same window so
 * the reader can finish it. Resolves `passed` for the caller when it closes the window.
 */
function closeWhenPassed(
  win: BrowserWindow,
  ses: Electron.Session,
  allowedHosts: readonly string[],
  onPassed: () => void,
): void {
  const contents = win.webContents;
  let timer: NodeJS.Timeout | null = null;
  /** When the page last showed something that is not the source's site past its check. */
  let challengeSeenAt = Date.now();
  const check = () => {
    // A pending check reads the current page on its own, so late events don't need to
    // push it back; a page that keeps updating its title must not starve the close.
    if (timer) return;
    timer = setTimeout(async () => {
      timer = null;
      if (win.isDestroyed() || contents.isDestroyed()) return;
      const cookies = await ses.cookies.get({});
      if (win.isDestroyed() || contents.isDestroyed()) return;
      const url = contents.getURL();
      const title = contents.getTitle();
      if (!hasPassedBrowserCheck(url, title, cookies, allowedHosts)) {
        let host = '';
        try {
          host = new URL(url).hostname;
        } catch {
          // An unparsable URL is not the source's site.
        }
        if (!isHostAllowed(host, allowedHosts) || isChallengeTitle(title)) {
          challengeSeenAt = Date.now();
          return;
        }
        // The site shows past the check but set no clearance: wait until it has stayed so.
        if (Date.now() - challengeSeenAt < PASSED_WITHOUT_CLEARANCE_MS) {
          check();
          return;
        }
      }
      onPassed();
      win.close();
    }, PASSED_SETTLE_MS);
  };
  const onCookieChanged = () => check();
  contents.on('did-finish-load', check);
  contents.on('did-navigate', check);
  contents.on('did-stop-loading', check);
  contents.on('page-title-updated', check);
  ses.cookies.on('changed', onCookieChanged);
  win.once('closed', () => {
    if (timer) clearTimeout(timer);
    ses.cookies.removeListener('changed', onCookieChanged);
  });
}

async function runWindow(
  source: InstalledSourceInfo,
  options: { closeWhenPassed: boolean },
): Promise<SourceBrowserResult> {
  const startUrl = startUrlFor(source.base_url, source.allowed_hosts);
  const partition = partitionFor(source.source_key);
  const ses = electronSession.fromPartition(partition);
  const identity = browserIdentity(
    ses.getUserAgent(),
    app.getPreferredSystemLanguages(),
    process.versions.chrome,
  );
  ses.setUserAgent(identity.userAgent, identity.acceptLanguage);
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  const preventDownload = (event: Electron.Event) => event.preventDefault();
  ses.on('will-download', preventDownload);

  // A check the app runs by itself stays out of sight. A visible window is only for the
  // reader's own "Open in browser", where they can finish a click or CAPTCHA.
  const hidden = options.closeWhenPassed;
  const win = new BrowserWindow({
    width: 1100,
    height: 820,
    show: false,
    skipTaskbar: hidden,
    title: `${source.name} — pass the check or sign in, then close this window`,
    autoHideMenuBar: true,
    webPreferences: {
      partition,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      // Keep the check running while the window is hidden or minimized.
      backgroundThrottling: false,
      // Deliberately no preload: this window shows a third-party site and must have no
      // bridge to the app.
    },
  });
  windowsBySource.set(source.source_key, win);
  hardenWindow(win, source.allowed_hosts);
  const stopHeaders = rewriteIdentityHeaders(ses, identity);
  const stopDisguise = await disguiseWindow(win, identity, hidden);
  if (!hidden && !win.isDestroyed()) win.show();
  win.once('closed', () => {
    ses.off('will-download', preventDownload);
    stopHeaders();
    stopDisguise();
  });

  let passedOnItsOwn = false;
  if (hidden) {
    const timer = setTimeout(() => {
      if (win.isDestroyed()) return;
      // The check did not pass on its own, so it needs the reader. Show the same window
      // instead of asking them to open it again.
      win.setSkipTaskbar(false);
      win.show();
      win.focus();
    }, HIDDEN_ATTEMPT_MS);
    win.once('closed', () => clearTimeout(timer));
    closeWhenPassed(win, ses, source.allowed_hosts, () => {
      passedOnItsOwn = true;
    });
  }

  const closed = new Promise<void>((resolve) => win.once('closed', () => resolve()));
  void win.loadURL(startUrl, { userAgent: identity.userAgent }).catch(() => {
    // A failed load leaves the error page up; closing the window still saves whatever
    // the partition holds.
  });
  await closed;
  windowsBySource.delete(source.source_key);

  // `get` reads the in-memory jar, so it does not need the disk flush first. Run them
  // together and keep the flush best-effort: closing the check window is the slow part.
  const [partitionCookies] = await Promise.all([
    ses.cookies.get({}),
    ses.cookies.flushStore().catch(() => {}),
  ]);
  const cookies = cookiesForAllowedHosts(partitionCookies, source.allowed_hosts);
  const passed = passedOnItsOwn || hasClearance(cookies);
  if (cookies.length === 0) {
    return {
      saved: false,
      passed,
      cookieCount: 0,
      message: `No cookies for ${source.name} were set, so nothing was saved.`,
    };
  }
  await callApi(`/source/${encodeURIComponent(source.source_key)}/browser-session`, {
    method: 'PUT',
    body: JSON.stringify({ userAgent: identity.userAgent, cookies }),
  });
  return {
    saved: true,
    passed,
    cookieCount: cookies.length,
    message: passed
      ? `Passed ${source.name}'s browser check.`
      : `Saved the browser session for ${source.name}.`,
  };
}

/**
 * Opens (or focuses) the source's browser window and resolves once it is closed and its
 * cookies are stored. `sourceId` has already been validated at the IPC boundary.
 */
export function openSourceBrowser(
  sourceId: string,
  options: { closeWhenPassed: boolean } = { closeWhenPassed: false },
): Promise<SourceBrowserResult> {
  const existing = windowsBySource.get(sourceId);
  const pending = openWindows.get(sourceId);
  if (pending) {
    if (existing && !existing.isDestroyed() && existing.isVisible()) existing.focus();
    return pending;
  }

  const run = (async () => {
    if (!isLoopbackApi(resolveApiUrl())) {
      throw new Error(
        'Opening a source in the browser only works when the server runs on this computer.',
      );
    }
    return runWindow(await lookUpSource(sourceId), options);
  })().finally(() => openWindows.delete(sourceId));
  openWindows.set(sourceId, run);
  return run;
}
