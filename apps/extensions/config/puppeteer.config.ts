// addExtra() is used because puppeteer-extra's default export fails Node16/ESM interop.
import { addExtra, PuppeteerExtra } from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import vanillaPuppeteer from 'puppeteer';
import type { Browser, BrowserContext, HTTPRequest, Page, Protocol } from 'puppeteer';
import { ProxyConfig, BrowserFingerprint } from './anon.config.js';
import { Session, cookiesForUrl } from '../features/SessionManager.js';
import { DetectionEvent, getLogger } from '../features/DetectionLogger.js';
import {
  clearCloudflareClearance,
  getCloudflareCookiesForBrowser,
  hasValidCloudflareClearance,
  updateCloudflareClearanceFromBrowserCookies,
} from '../features/CloudflareClearance.js';
import {
  classifyChallengeResponse,
  classifyDomProbe,
  computeBackoffMs,
  findTurnstileClickPointDom,
  probeDomChallengeState,
  resolveBrowserChallenge,
  type ChallengeAssessment,
  type ChallengeKind,
} from '../features/CloudflareChallenge.js';
import {
  alignFingerprintWithBrowser,
  buildAcceptLanguage,
  buildFingerprintInjectionScript,
  buildUserAgentMetadata,
  createFallbackFingerprint,
} from '../features/FingerprintManager.js';
import {
  getBrowserContextIdleTimeoutMs,
  getChallengeMaxAttempts,
  getChallengeResolutionTimeoutMs,
  getMaxPooledContexts,
} from './source.config.js';

// Cast needed because puppeteer-extra's VanillaPuppeteer still expects removed createBrowserFetcher.
const puppeteer: PuppeteerExtra = addExtra(
  vanillaPuppeteer as unknown as Parameters<typeof addExtra>[0],
);

puppeteer.use(StealthPlugin());

// Pooled by proxy identity ('direct' when unproxied) because proxy is a launch-time Chromium flag.
const MAX_POOLED_BROWSERS = 4;
const LAUNCH_TIMEOUT_MS = 15000;
const CONTEXT_CLOSE_TIMEOUT_MS = 3000;
const browserPool = new Map<string, Browser>();
// Deduplicate concurrent launches for the same proxy key to avoid orphaning browsers.
const launchesInFlight = new Map<string, Promise<Browser>>();

interface PooledContext {
  browser: Browser;
  context: BrowserContext;
  key: string;
  busy: boolean;
  lastUsed: number;
}

// Persistent contexts are keyed by proxy + User-Agent so cf_clearance cookies stay bound
// to the identity that solved the challenge instead of leaking across fingerprints.
const contextPool = new Set<PooledContext>();
let contextSweepTimer: NodeJS.Timeout | null = null;

function buildLaunchArgs(proxy?: ProxyConfig | null): string[] {
  const args = [
    '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled',
    '--disable-infobars',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1920,1080',
  ];

  if (process.env.PUPPETEER_NO_SANDBOX === '1') {
    args.unshift('--no-sandbox', '--disable-setuid-sandbox');
  }

  if (proxy) {
    try {
      const proxyUrl = new URL(proxy.url);
      args.push(`--proxy-server=${proxyUrl.protocol}//${proxyUrl.host}`);
    } catch {
      getLogger().warn('[Puppeteer] Invalid proxy URL', { url: proxy.url });
    }
  }

  return args;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref?.();
  });

  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function closeQuietly(target: { close: () => Promise<void> }, label: string): Promise<void> {
  try {
    await withTimeout(target.close(), CONTEXT_CLOSE_TIMEOUT_MS, label);
  } catch {
    // Already closed, crashed, or unresponsive; nothing left to close cleanly.
  }
}

function ensureContextSweeper(): void {
  if (contextSweepTimer) {
    return;
  }
  const interval = Math.min(60_000, Math.max(5_000, getBrowserContextIdleTimeoutMs() / 2));
  contextSweepTimer = setInterval(() => {
    const now = Date.now();
    const idleTimeout = getBrowserContextIdleTimeoutMs();
    for (const entry of Array.from(contextPool)) {
      if (!entry.busy && now - entry.lastUsed > idleTimeout) {
        contextPool.delete(entry);
        void closeQuietly(entry.context, 'idle context close');
      }
    }
  }, interval);
  contextSweepTimer.unref?.();
}

function cleanupBrowserContexts(browser: Browser): void {
  for (const entry of Array.from(contextPool)) {
    if (entry.browser === browser) {
      contextPool.delete(entry);
      void closeQuietly(entry.context, 'browser context cleanup');
    }
  }
}

function handleBrowserDisconnected(key: string, browser: Browser): void {
  if (browserPool.get(key) === browser) {
    browserPool.delete(key);
  }
  cleanupBrowserContexts(browser);
}

async function evictExcessContexts(): Promise<void> {
  const maxContexts = getMaxPooledContexts();
  if (contextPool.size <= maxContexts) {
    return;
  }

  const idle = Array.from(contextPool)
    .filter((entry) => !entry.busy)
    .sort((a, b) => a.lastUsed - b.lastUsed);

  while (contextPool.size > maxContexts && idle.length > 0) {
    const oldest = idle.shift()!;
    contextPool.delete(oldest);
    await closeQuietly(oldest.context, 'evicted context close');
  }
}

async function acquireContext(browser: Browser, key: string): Promise<PooledContext> {
  ensureContextSweeper();
  for (const entry of contextPool) {
    if (entry.key === key && entry.browser === browser && !entry.busy) {
      entry.busy = true;
      entry.lastUsed = Date.now();
      return entry;
    }
  }

  const context = await withTimeout(
    browser.createBrowserContext(),
    CONTEXT_CLOSE_TIMEOUT_MS * 2,
    'puppeteer context create',
  );
  const entry: PooledContext = {
    browser,
    context,
    key,
    busy: true,
    lastUsed: Date.now(),
  };
  contextPool.add(entry);
  await evictExcessContexts();
  return entry;
}

function releaseContext(entry: PooledContext): void {
  entry.busy = false;
  entry.lastUsed = Date.now();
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
      cleanupBrowserContexts(evicted);
      await closeQuietly(evicted, 'evicted browser close');
    }
  }
}

async function ensureBrowser(proxy?: ProxyConfig | null): Promise<Browser> {
  const key = proxy?.url || 'direct';

  const pooled = browserPool.get(key);
  if (pooled) {
    if (pooled.connected) {
      // Touch: re-insert to move this key to the most-recently-used position.
      browserPool.delete(key);
      browserPool.set(key, pooled);
      return pooled;
    }
    browserPool.delete(key);
    cleanupBrowserContexts(pooled);
  }

  const inFlight = launchesInFlight.get(key);
  if (inFlight) {
    return inFlight;
  }

  const launchPromise = (async () => {
    const rawLaunch = puppeteer.launch({
      headless: true,
      args: buildLaunchArgs(proxy),
      defaultViewport: { width: 1920, height: 1080 },
      // Omit --enable-automation so Chromium doesn't expose automation state before page scripts run.
      ignoreDefaultArgs: ['--enable-automation'],
    });

    let newBrowser: Browser;
    try {
      newBrowser = await withTimeout(rawLaunch, LAUNCH_TIMEOUT_MS, 'puppeteer launch');
    } catch (error) {
      // Kill a browser that finishes launching after the timeout to avoid zombies.
      void rawLaunch.then((late) => late.close()).catch(() => undefined);
      throw error;
    }

    newBrowser.once('disconnected', () => handleBrowserDisconnected(key, newBrowser));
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

export interface FetchPageOptions {
  waitSelector?: string;
  timeoutMs?: number;
  retries?: number;
  blockImages?: boolean;
  proxy?: ProxyConfig | null;
  fingerprint?: BrowserFingerprint | null;
  session?: Session | null;
}

async function applyFingerprint(page: Page, fingerprint: BrowserFingerprint): Promise<void> {
  await page.setUserAgent(
    fingerprint.userAgent,
    buildUserAgentMetadata(fingerprint) as Protocol.Emulation.UserAgentMetadata,
  );
  await page.setExtraHTTPHeaders({
    'Accept-Language': buildAcceptLanguage(fingerprint.languages),
  });
  await page.setViewport({
    width: fingerprint.viewport.width,
    height: fingerprint.viewport.height,
    deviceScaleFactor: fingerprint.pixelRatio,
  });

  // Set timezone/locale via CDP too so Date offsets and Accept-Language match Intl overrides.
  try {
    const client = await page.createCDPSession();
    await client.send('Emulation.setTimezoneOverride', { timezoneId: fingerprint.timezone });
    await client.send('Emulation.setLocaleOverride', { locale: fingerprint.language });
  } catch (err) {
    getLogger().debug('[Puppeteer] Emulation overrides unavailable', {
      error: (err as Error).message,
    });
  }

  await page.evaluateOnNewDocument(buildFingerprintInjectionScript(fingerprint));
}

async function attemptTurnstileInteraction(page: Page): Promise<void> {
  const point = await page.evaluate(findTurnstileClickPointDom);
  if (!point) {
    return;
  }

  const jitterX = (Math.random() - 0.5) * 8;
  const jitterY = (Math.random() - 0.5) * 6;
  const targetX = Math.max(0, point.x + jitterX);
  const targetY = Math.max(0, point.y + jitterY);
  const startX = Math.max(0, targetX - 60 - Math.random() * 140);
  const startY = Math.max(0, targetY - 30 - Math.random() * 90);
  const steps = 8 + Math.floor(Math.random() * 8);

  await page.mouse.move(startX, startY);
  await page.mouse.move(targetX, targetY, { steps });
  await delay(90 + Math.floor(Math.random() * 140));
  await page.mouse.click(targetX, targetY);
}

async function clearStaleClearanceCookies(context: BrowserContext): Promise<void> {
  for (const name of ['cf_clearance', '_cfuvid']) {
    try {
      await context.deleteMatchingCookies({ name });
    } catch {
      // Context may reject filters on older Chromium builds.
    }
  }
}

export async function fetchHtmlWithPuppeteer(
  url: string,
  {
    waitSelector = '',
    timeoutMs = 20000,
    retries = 3,
    blockImages = false,
    proxy,
    fingerprint,
    session,
  }: FetchPageOptions = {},
): Promise<{ html: string; cookies: string[]; solved: boolean }> {
  const logger = getLogger();
  const startTime = Date.now();
  const proxyUrl = proxy?.url || null;
  const maxAttempts = Math.max(1, Math.min(retries, getChallengeMaxAttempts()));
  const challengeTimeoutMs = getChallengeResolutionTimeoutMs();

  const requestedFingerprint = fingerprint ?? createFallbackFingerprint();
  const browser = await ensureBrowser(proxy);
  const effectiveFingerprint = alignFingerprintWithBrowser(
    requestedFingerprint,
    await withTimeout(browser.version(), 5000, 'puppeteer version').catch(() => 'Chrome/124.0.0.0'),
  );
  const contextKey = `${proxyUrl || 'direct'}|${effectiveFingerprint.userAgent}`;
  const lease = await acquireContext(browser, contextKey);
  let page: Page | null = null;
  let solved = false;
  let finalKind: ChallengeKind = 'none';

  try {
    const activePage = await withTimeout(lease.context.newPage(), 10000, 'puppeteer new page');
    page = activePage;
    activePage.setDefaultTimeout(timeoutMs);
    activePage.setDefaultNavigationTimeout(timeoutMs);

    if (proxy?.url) {
      try {
        const parsedProxy = new URL(proxy.url);
        if (parsedProxy.username || parsedProxy.password) {
          await activePage.authenticate({
            username: decodeURIComponent(parsedProxy.username),
            password: decodeURIComponent(parsedProxy.password),
          });
        }
      } catch {
        // Invalid proxy URL was already logged when building launch args.
      }
    }

    const hasCachedClearance = hasValidCloudflareClearance(
      url,
      proxyUrl,
      effectiveFingerprint.userAgent,
    );
    if (hasCachedClearance) {
      logger.logChallengeEvent(DetectionEvent.CHALLENGE_CACHE_HIT, {
        source: 'Puppeteer',
        url,
        proxy: proxyUrl,
        challengeType: 'cached_clearance',
        strategy: 'cache',
        outcome: 'reused',
      });
    } else {
      await clearStaleClearanceCookies(lease.context);
    }

    const clearanceCookies = getCloudflareCookiesForBrowser(
      url,
      proxyUrl,
      effectiveFingerprint.userAgent,
    ).map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      expires: cookie.expires,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
    }));

    if (clearanceCookies.length > 0) {
      await lease.context.setCookie(...clearanceCookies);
    }

    await applyFingerprint(activePage, effectiveFingerprint);

    // Scope session cookies to target host so proxy-shared jars don't leak across sources.
    const scopedCookies = session?.cookies?.length ? cookiesForUrl(session.cookies, url) : [];
    if (scopedCookies.length) {
      const puppeteerCookies = scopedCookies.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        expires: c.expires,
        httpOnly: c.httpOnly,
        secure: c.secure,
        sameSite: c.sameSite as 'Strict' | 'Lax' | 'None' | undefined,
      }));
      await lease.context.setCookie(...puppeteerCookies);
    }

    if (blockImages) {
      await activePage.setRequestInterception(true);
      activePage.on('request', (req: HTTPRequest) => {
        const type = req.resourceType();
        if (['image', 'media', 'font'].includes(type)) {
          req.abort().catch(() => undefined);
        } else {
          req.continue().catch(() => undefined);
        }
      });
    }

    let stopRetrying = false;

    for (let attempt = 1; attempt <= maxAttempts && !stopRetrying; attempt += 1) {
      try {
        const response = await withTimeout(
          activePage.goto(url, {
            waitUntil: 'networkidle2',
            timeout: timeoutMs,
          }),
          timeoutMs + 2500,
          'puppeteer navigation',
        );
        const statusCode = response?.status() ?? 0;
        if (!response || statusCode >= 400) {
          logger.warn(`Request failed with status: ${statusCode}`, { url });
        }

        const content = await activePage.content();
        const initial = classifyChallengeResponse({
          url,
          body: content,
          statusCode: statusCode || undefined,
          headers: response?.headers(),
        });

        let assessment: ChallengeAssessment = initial;
        let resolution: Awaited<ReturnType<typeof resolveBrowserChallenge>> | undefined;

        if (initial.blocked) {
          finalKind = initial.kind;
          logger.logChallengeEvent(DetectionEvent.CHALLENGE_DETECTED, {
            source: 'Puppeteer',
            url,
            proxy: proxyUrl,
            challengeType: initial.kind,
            attempts: attempt,
            strategy: 'browser',
            outcome: 'detected',
            retryable: initial.retryable,
            snapshot: buildFallbackSnapshot({
              url,
              kind: initial.kind,
              attempt,
              statusCode: statusCode || undefined,
              html: content,
            }),
          });

          resolution = await resolveBrowserChallenge({
            url,
            timeoutMs: challengeTimeoutMs,
            statusCode: statusCode || undefined,
            proxyUrl,
            evaluateProbe: () => activePage.evaluate(probeDomChallengeState),
            getCookies: async () =>
              (await lease.context.cookies()).map((cookie) => ({
                name: cookie.name,
                value: cookie.value,
                expires: cookie.expires,
              })),
            onTurnstile: () => attemptTurnstileInteraction(activePage),
          });

          if (!resolution.solved && !resolution.retryable) {
            logger.logChallengeEvent(DetectionEvent.CHALLENGE_FAILED, {
              source: 'Puppeteer',
              url,
              proxy: proxyUrl,
              challengeType: resolution.kind,
              latencyMs: resolution.latencyMs,
              attempts: resolution.attempts,
              strategy: 'browser',
              outcome: 'blocked',
              retryable: resolution.retryable,
              snapshot: resolution.snapshot,
            });
            finalKind = resolution.kind;
            stopRetrying = true;
            break;
          }
        } else {
          // HTML may look clean while a JS-rendered Turnstile/interstitial is present.
          const probe = await activePage.evaluate(probeDomChallengeState);
          const domAssessment = classifyDomProbe(probe);
          if (!domAssessment.clear) {
            assessment = {
              kind: domAssessment.kind,
              blocked: true,
              retryable: domAssessment.retryable,
              signals: domAssessment.signals,
              statusCode: statusCode || undefined,
            };
            finalKind = assessment.kind;
            resolution = await resolveBrowserChallenge({
              url,
              timeoutMs: challengeTimeoutMs,
              statusCode: statusCode || undefined,
              proxyUrl,
              evaluateProbe: () => activePage.evaluate(probeDomChallengeState),
              getCookies: async () =>
                (await lease.context.cookies()).map((cookie) => ({
                  name: cookie.name,
                  value: cookie.value,
                  expires: cookie.expires,
                })),
              onTurnstile: () => attemptTurnstileInteraction(activePage),
            });
          }
        }

        if (resolution) {
          if (resolution.solved) {
            solved = true;
            finalKind = 'none';
            logger.logChallengeEvent(DetectionEvent.CHALLENGE_RESOLVED, {
              source: 'Puppeteer',
              url,
              proxy: proxyUrl,
              challengeType: assessment.kind,
              latencyMs: resolution.latencyMs,
              attempts: resolution.attempts,
              strategy: resolution.escalated ? 'manual' : 'browser',
              outcome: 'solved',
              escalated: resolution.escalated,
            });
          } else {
            finalKind = resolution.kind;
            if (!resolution.retryable) {
              stopRetrying = true;
            }
            if (attempt < maxAttempts && !stopRetrying) {
              const backoff = computeBackoffMs(attempt, 500, 6000);
              logger.debug('[Puppeteer] Backing off before challenge retry', {
                url,
                attempt,
                backoff,
                kind: resolution.kind,
              });
              await delay(backoff);
              continue;
            }
            if (attempt >= maxAttempts) {
              logger.logChallengeEvent(DetectionEvent.CHALLENGE_FAILED, {
                source: 'Puppeteer',
                url,
                proxy: proxyUrl,
                challengeType: resolution.kind,
                latencyMs: resolution.latencyMs,
                attempts: resolution.attempts,
                strategy: 'browser',
                outcome: 'challenge_unresolved',
                retryable: resolution.retryable,
                snapshot: resolution.snapshot,
              });
              stopRetrying = true;
              break;
            }
          }
        }

        if (waitSelector && !stopRetrying) {
          await activePage.waitForSelector(waitSelector, {
            timeout: Math.min(15000, timeoutMs),
          });
        }

        if (!stopRetrying) {
          solved = true;
          break;
        }
      } catch (err) {
        logger.warn(`Attempt ${attempt}/${maxAttempts} failed`, {
          url,
          error: (err as Error).message,
        });
        if (attempt < maxAttempts) {
          await delay(computeBackoffMs(attempt, 500, 6000));
        }
      }
    }

    const html = await activePage.content();
    const browserCookies = await lease.context.cookies();
    if (solved) {
      updateCloudflareClearanceFromBrowserCookies(
        url,
        browserCookies.map((cookie) => ({
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path,
          expires: cookie.expires,
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
        })),
        proxyUrl,
        effectiveFingerprint.userAgent,
      );
    } else if (finalKind === 'ip_block' || finalKind === 'rate_limit') {
      clearCloudflareClearance(url, proxyUrl, effectiveFingerprint.userAgent);
    }

    const cookies = browserCookies.map(
      (cookie) => `${cookie.name}=${cookie.value}; Domain=${cookie.domain}; Path=${cookie.path}`,
    );

    const responseTime = Date.now() - startTime;
    logger.debug('Puppeteer fetch completed', {
      url,
      solved,
      responseTime,
      proxy: proxy?.url,
      challengeKind: finalKind,
    });

    return { html, cookies, solved };
  } finally {
    if (page) {
      await closeQuietly(page, 'puppeteer page close');
    }
    releaseContext(lease);
  }
}

function buildFallbackSnapshot(input: {
  url: string;
  kind: ChallengeKind;
  attempt: number;
  statusCode?: number;
  html: string;
}) {
  return {
    url: input.url,
    kind: input.kind,
    attempt: input.attempt,
    timestampMs: Date.now(),
    statusCode: input.statusCode,
    htmlSnippet: input.html.slice(0, 1200),
  };
}

export async function shutdownPuppeteer(): Promise<void> {
  if (contextSweepTimer) {
    clearInterval(contextSweepTimer);
    contextSweepTimer = null;
  }

  const contexts = Array.from(contextPool);
  contextPool.clear();
  await Promise.all(contexts.map((entry) => closeQuietly(entry.context, 'shutdown context close')));

  const browsers = Array.from(browserPool.values());
  browserPool.clear();
  launchesInFlight.clear();

  await Promise.all(browsers.map((b) => closeQuietly(b, 'shutdown browser close')));
}
