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
  saved: boolean;
  passed: boolean;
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
  // Block loopback/LAN subresources so third-party pages cannot probe local servers.
  contents.session.webRequest.onBeforeRequest((details, callback) => {
    if (/^https?:/i.test(details.url) && !isPublicWebUrl(details.url)) {
      callback({ cancel: true });
      return;
    }
    callback({ cancel: false });
  });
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

const HIDDEN_ATTEMPT_MS = 30_000;

interface SourceBrowserOptions {
  closeWhenPassed: boolean;
  /** Show the window; a check that closes by itself otherwise stays hidden throughout. */
  show?: boolean;
}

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

  // Pre-warm renderer before CDP overrides; otherwise commands before first navigation deadlock.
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
  // Auto-attach child frames (e.g. Turnstile) so they inherit the Chrome identity override.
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

const PASSED_SETTLE_MS = 300;
const PASSED_WITHOUT_CLEARANCE_MS = 6000;

const hasClearance = (cookies: readonly { name: string }[]) =>
  cookies.some((cookie) => cookie.name.toLowerCase() === 'cf_clearance');

function closeWhenPassed(
  win: BrowserWindow,
  ses: Electron.Session,
  allowedHosts: readonly string[],
  onPassed: () => void,
): void {
  const contents = win.webContents;
  let timer: NodeJS.Timeout | null = null;
  let challengeSeenAt = Date.now();
  const check = () => {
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
  options: SourceBrowserOptions,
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

  const hidden = options.closeWhenPassed && !options.show;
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
      backgroundThrottling: false,
      // No preload: third-party site must have no bridge to the app.
    },
  });
  windowsBySource.set(source.source_key, win);
  const closed = new Promise<void>((resolve) => win.once('closed', () => resolve()));
  hardenWindow(win, source.allowed_hosts);
  const stopHeaders = rewriteIdentityHeaders(ses, identity);
  let stopDisguise: () => void = () => {};
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    windowsBySource.delete(source.source_key);
    ses.off('will-download', preventDownload);
    stopHeaders();
    stopDisguise();
  };
  win.once('closed', cleanup);

  stopDisguise = await disguiseWindow(win, identity, hidden);
  if (win.isDestroyed()) {
    stopDisguise();
    cleanup();
    return {
      saved: false,
      passed: false,
      cookieCount: 0,
      message: `${source.name}'s browser window closed before loading.`,
    };
  }
  if (!hidden) win.show();

  let passedOnItsOwn = false;
  let gaveUp = false;
  if (hidden) {
    // Never put in front of the reader by itself: the app says a click is needed where the
    // source is being used, and opens the window from there.
    const timer = setTimeout(() => {
      if (win.isDestroyed() || win.isVisible()) return;
      gaveUp = true;
      win.close();
    }, HIDDEN_ATTEMPT_MS);
    win.once('closed', () => clearTimeout(timer));
  }
  if (options.closeWhenPassed) {
    closeWhenPassed(win, ses, source.allowed_hosts, () => {
      passedOnItsOwn = true;
    });
  }

  void win.loadURL(startUrl, { userAgent: identity.userAgent }).catch(() => {
    // A failed load leaves the error page up; closing the window still saves whatever
    // the partition holds.
  });
  await closed;
  cleanup();
  if (gaveUp) {
    return {
      saved: false,
      passed: false,
      cookieCount: 0,
      message: `${source.name}’s browser check needs a click from you.`,
    };
  }

  // `get` reads the in-memory jar so it doesn't need to wait on disk flush.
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

/** Opens or focuses a source's isolated browser window and resolves with captured cookies on close. */
export function openSourceBrowser(
  sourceId: string,
  options: SourceBrowserOptions = { closeWhenPassed: false },
): Promise<SourceBrowserResult> {
  const existing = windowsBySource.get(sourceId);
  const pending = openWindows.get(sourceId);
  if (pending) {
    // Asked for by the reader while the hidden check runs: show that window.
    if (existing && !existing.isDestroyed() && (options.show || !options.closeWhenPassed)) {
      existing.setSkipTaskbar(false);
      existing.show();
      existing.focus();
    }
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
