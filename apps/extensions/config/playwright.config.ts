import { chromium, Browser, BrowserContext, Page } from 'playwright';
import { ProxyConfig, BrowserFingerprint } from './anon.config.js';
import { Session, cookiesForUrl } from '../features/SessionManager.js';
import { getLogger } from '../features/DetectionLogger.js';
import {
  getCloudflareCookiesForBrowser,
  updateCloudflareClearanceFromBrowserCookies,
} from '../features/CloudflareClearance.js';
import { CLOUDFLARE_PATTERNS, matchesAny } from '../utils/detectionPatterns.js';
import {
  alignFingerprintWithBrowser,
  buildAcceptLanguage,
  buildFingerprintInjectionScript,
  buildUserAgentMetadata,
  createFallbackFingerprint,
} from '../features/FingerprintManager.js';

// Pooled by proxy identity ('direct' when unproxied) because Chromium ignores per-context proxies.
const MAX_POOLED_BROWSERS = 4;
const browserPool = new Map<string, Browser>();
// Deduplicate concurrent launches for the same proxy key to avoid orphaning browsers.
const launchesInFlight = new Map<string, Promise<Browser>>();

export interface PlaywrightFetchOptions {
  waitSelector?: string;
  timeout?: number;
  timeoutMs?: number;
  proxy?: ProxyConfig | null;
  fingerprint?: BrowserFingerprint | null;
  session?: Session | null;
  headless?: boolean;
}

async function evictExcessBrowsers(): Promise<void> {
  while (browserPool.size > MAX_POOLED_BROWSERS) {
    const oldestKey = browserPool.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    const evicted = browserPool.get(oldestKey);
    browserPool.delete(oldestKey);
    if (evicted) {
      try {
        await evicted.close();
      } catch {
        // Already closed or crashed; nothing left to close.
      }
    }
  }
}

async function getBrowserForProxy(
  proxy?: ProxyConfig | null,
  headless: boolean = true,
): Promise<Browser> {
  const key = `${proxy?.url || 'direct'}:${headless ? 'headless' : 'headed'}`;

  const pooled = browserPool.get(key);
  if (pooled) {
    if (pooled.isConnected()) {
      // Touch: re-insert to move this key to the most-recently-used position.
      browserPool.delete(key);
      browserPool.set(key, pooled);
      return pooled;
    }
    browserPool.delete(key);
  }

  const inFlight = launchesInFlight.get(key);
  if (inFlight) {
    return inFlight;
  }

  const launchPromise = (async () => {
    const launchOptions: Record<string, unknown> = {
      headless,
      // Omit --enable-automation so Chromium doesn't expose automation state before page scripts run.
      ignoreDefaultArgs: ['--enable-automation'],
      args: ['--disable-blink-features=AutomationControlled', '--disable-infobars'],
    };

    if (proxy) {
      try {
        const proxyUrl = new URL(proxy.url);
        launchOptions.proxy = {
          server: `${proxyUrl.protocol}//${proxyUrl.host}`,
          username: proxyUrl.username || undefined,
          password: proxyUrl.password || undefined,
        };
      } catch {
        getLogger().warn('[Playwright] Invalid proxy URL', { url: proxy.url });
      }
    }

    const newBrowser = await chromium.launch(launchOptions);
    browserPool.set(key, newBrowser);
    await evictExcessBrowsers();
    return newBrowser;
  })();

  launchesInFlight.set(key, launchPromise);
  try {
    return await launchPromise;
  } finally {
    launchesInFlight.delete(key);
  }
}

async function createContext(
  browserInstance: Browser,
  fingerprint: BrowserFingerprint,
): Promise<BrowserContext> {
  return browserInstance.newContext({
    userAgent: fingerprint.userAgent,
    viewport: fingerprint.viewport,
    locale: fingerprint.language,
    timezoneId: fingerprint.timezone,
    extraHTTPHeaders: {
      'Accept-Language': buildAcceptLanguage(fingerprint.languages),
    },
  });
}

// Context-level userAgent doesn't update Chromium client hints; override via CDP to match.
async function applyClientHints(page: Page, fingerprint: BrowserFingerprint): Promise<void> {
  try {
    const client = await page.context().newCDPSession(page);
    await client.send('Network.setUserAgentOverride', {
      userAgent: fingerprint.userAgent,
      acceptLanguage: buildAcceptLanguage(fingerprint.languages),
      platform: fingerprint.platform,
      userAgentMetadata: buildUserAgentMetadata(fingerprint),
    });
  } catch (err) {
    getLogger().debug('[Playwright] CDP user-agent override unavailable', {
      error: (err as Error).message,
    });
  }
}

async function applyFingerprintScripts(page: Page, fingerprint: BrowserFingerprint): Promise<void> {
  await page.addInitScript(buildFingerprintInjectionScript(fingerprint));
}

async function applySession(
  context: BrowserContext,
  session: Session,
  targetUrl: string,
): Promise<void> {
  // Scope session cookies to target host so proxy-shared jars don't leak across sources.
  const scoped = session.cookies?.length ? cookiesForUrl(session.cookies, targetUrl) : [];
  if (scoped.length) {
    const playwrightCookies = scoped.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.expires,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite as 'Strict' | 'Lax' | 'None' | undefined,
    }));
    await context.addCookies(playwrightCookies);
  }
}

function isChallengePage(html: string): boolean {
  return matchesAny(CLOUDFLARE_PATTERNS, html) || /access\s*denied/i.test(html);
}

export async function fetchHtmlWithPlaywright(
  url: string,
  options: PlaywrightFetchOptions = {},
): Promise<{ html: string; cookies: string[]; solved: boolean }> {
  const {
    waitSelector,
    timeout = 30000,
    timeoutMs,
    proxy,
    fingerprint,
    session,
    headless = true,
  } = options;

  const effectiveTimeout = timeoutMs || timeout;
  const logger = getLogger();
  const startTime = Date.now();
  const proxyUrl = proxy?.url || null;

  const browserInstance = await getBrowserForProxy(proxy, headless);
  const effectiveFingerprint = alignFingerprintWithBrowser(
    fingerprint ?? createFallbackFingerprint(),
    await browserInstance.version(),
  );
  const ctx = await createContext(browserInstance, effectiveFingerprint);

  try {
    if (session) {
      await applySession(ctx, session, url);
    }

    const page = await ctx.newPage();
    const clearanceCookies = getCloudflareCookiesForBrowser(url, proxyUrl).map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      expires: cookie.expires,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
    }));

    if (clearanceCookies.length > 0) {
      await page.context().addCookies(clearanceCookies);
    }

    await applyClientHints(page, effectiveFingerprint);
    await applyFingerprintScripts(page, effectiveFingerprint);

    await page.goto(url, {
      waitUntil: 'networkidle',
      timeout: effectiveTimeout,
    });

    let html = await page.content();
    let solved = !isChallengePage(html);

    if (!solved) {
      logger.debug('Challenge detected, waiting...');
      await page.waitForTimeout(5000);
      html = await page.content();
      solved = !isChallengePage(html);
    }

    if (waitSelector && solved) {
      try {
        await page.waitForSelector(waitSelector, { timeout: 15000 });
      } catch {
        logger.debug('Wait selector timeout', { waitSelector });
      }
    }

    await page.waitForTimeout(1000);

    html = await page.content();

    const contextCookies = await ctx.cookies();
    updateCloudflareClearanceFromBrowserCookies(
      url,
      contextCookies.map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        expires: cookie.expires,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
      })),
      proxyUrl,
    );

    const cookies = contextCookies.map(
      (c) => `${c.name}=${c.value}; Domain=${c.domain}; Path=${c.path}`,
    );

    const responseTime = Date.now() - startTime;
    logger.debug('Playwright fetch completed', {
      url,
      solved,
      responseTime,
      proxy: proxy?.url,
    });

    return { html, cookies, solved };
  } finally {
    try {
      await ctx.close();
    } catch {
      // Already closed or crashed; nothing left to close.
    }
  }
}

export async function shutdownPlaywright(): Promise<void> {
  const browsers = Array.from(browserPool.values());
  browserPool.clear();

  await Promise.all(
    browsers.map(async (b) => {
      try {
        await b.close();
      } catch {
        // Already closed or crashed; nothing left to close.
      }
    }),
  );
}
