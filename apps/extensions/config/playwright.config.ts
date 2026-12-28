import { chromium, Browser, BrowserContext, Page } from 'playwright';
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

// Persistent contexts are keyed by proxy + headless mode + User-Agent so cf_clearance
// cookies stay bound to the identity that solved the challenge.
const contextPool = new Set<PooledContext>();
let contextSweepTimer: NodeJS.Timeout | null = null;

export interface PlaywrightFetchOptions {
  waitSelector?: string;
  timeout?: number;
  timeoutMs?: number;
  proxy?: ProxyConfig | null;
  fingerprint?: BrowserFingerprint | null;
  session?: Session | null;
  headless?: boolean;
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

async function acquireContext(
  browser: Browser,
  key: string,
  fingerprint: BrowserFingerprint,
): Promise<PooledContext> {
  ensureContextSweeper();
  for (const entry of contextPool) {
    if (entry.key === key && entry.browser === browser && !entry.busy) {
      entry.busy = true;
      entry.lastUsed = Date.now();
      return entry;
    }
  }

  const context = await withTimeout(
    createContext(browser, fingerprint),
    CONTEXT_CLOSE_TIMEOUT_MS * 2,
    'playwright context create',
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
    cleanupBrowserContexts(pooled);
  }

  const inFlight = launchesInFlight.get(key);
  if (inFlight) {
    return inFlight;
  }

  const launchPromise = (async () => {
    const launchOptions: Record<string, unknown> = {
      headless,
      timeout: LAUNCH_TIMEOUT_MS,
      // Omit --enable-automation so Chromium doesn't expose automation state before page scripts run.
      ignoreDefaultArgs: ['--enable-automation'],
      args: [
        '--disable-blink-features=AutomationControlled',
        '--disable-infobars',
        '--disable-dev-shm-usage',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--no-first-run',
        '--no-default-browser-check',
      ],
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

    const rawLaunch = chromium.launch(launchOptions);
    let newBrowser: Browser;
    try {
      newBrowser = await withTimeout(rawLaunch, LAUNCH_TIMEOUT_MS + 1000, 'playwright launch');
    } catch (error) {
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

async function createContext(
  browserInstance: Browser,
  fingerprint: BrowserFingerprint,
): Promise<BrowserContext> {
  const metadata = buildUserAgentMetadata(fingerprint);
  return browserInstance.newContext({
    userAgent: fingerprint.userAgent,
    viewport: fingerprint.viewport,
    screen: fingerprint.viewport,
    deviceScaleFactor: fingerprint.pixelRatio,
    isMobile: metadata.mobile,
    hasTouch: fingerprint.maxTouchPoints > 0,
    locale: fingerprint.language,
    timezoneId: fingerprint.timezone,
    extraHTTPHeaders: {
      'Accept-Language': buildAcceptLanguage(fingerprint.languages),
    },
  });
}

async function applyClientHints(page: Page, fingerprint: BrowserFingerprint): Promise<void> {
  try {
    await page.setViewportSize(fingerprint.viewport);
  } catch (err) {
    getLogger().debug('[Playwright] Viewport override unavailable', {
      error: (err as Error).message,
    });
  }
  try {
    const client = await page.context().newCDPSession(page);
    await client.send('Network.setUserAgentOverride', {
      userAgent: fingerprint.userAgent,
      acceptLanguage: buildAcceptLanguage(fingerprint.languages),
      platform: fingerprint.platform,
      userAgentMetadata: buildUserAgentMetadata(fingerprint),
    });
    await client.send('Emulation.setTimezoneOverride', { timezoneId: fingerprint.timezone });
    await client.send('Emulation.setLocaleOverride', { locale: fingerprint.language });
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

async function attemptTurnstileInteraction(page: Page): Promise<void> {
  const point = await page.evaluate(findTurnstileClickPointDom);
  if (!point) {
    return;
  }

  const targetX = Math.max(0, point.x + (Math.random() - 0.5) * 8);
  const targetY = Math.max(0, point.y + (Math.random() - 0.5) * 6);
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
      await context.clearCookies({ name });
    } catch {
      // Older Playwright builds may not accept name filters.
    }
  }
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
  const maxAttempts = getChallengeMaxAttempts();
  const challengeTimeoutMs = getChallengeResolutionTimeoutMs();
  const logger = getLogger();
  const startTime = Date.now();
  const proxyUrl = proxy?.url || null;

  const browserInstance = await getBrowserForProxy(proxy, headless);
  const effectiveFingerprint = alignFingerprintWithBrowser(
    fingerprint ?? createFallbackFingerprint(),
    String(browserInstance.version() || 'Chrome/124.0.0.0'),
  );
  const contextKey = `${proxyUrl || 'direct'}|${headless ? 'headless' : 'headed'}|${effectiveFingerprint.userAgent}`;
  const lease = await acquireContext(browserInstance, contextKey, effectiveFingerprint);
  let page: Page | null = null;
  let solved = false;
  let finalKind: ChallengeKind = 'none';

  try {
    if (session) {
      await applySession(lease.context, session, url);
    }

    const activePage = await withTimeout(lease.context.newPage(), 10000, 'playwright new page');
    page = activePage;
    activePage.setDefaultTimeout(effectiveTimeout);
    activePage.setDefaultNavigationTimeout(effectiveTimeout);

    const hasCachedClearance = hasValidCloudflareClearance(
      url,
      proxyUrl,
      effectiveFingerprint.userAgent,
    );
    if (hasCachedClearance) {
      logger.logChallengeEvent(DetectionEvent.CHALLENGE_CACHE_HIT, {
        source: 'Playwright',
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
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
    }));

    if (clearanceCookies.length > 0) {
      await lease.context.addCookies(clearanceCookies);
    }

    // The context was created with the fingerprint's UA before it entered the pool.
    await applyClientHints(activePage, effectiveFingerprint);
    await applyFingerprintScripts(activePage, effectiveFingerprint);

    let stopRetrying = false;

    for (let attempt = 1; attempt <= maxAttempts && !stopRetrying; attempt += 1) {
      try {
        const response = await withTimeout(
          activePage.goto(url, {
            waitUntil: 'networkidle',
            timeout: effectiveTimeout,
          }),
          effectiveTimeout + 2500,
          'playwright navigation',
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
            source: 'Playwright',
            url,
            proxy: proxyUrl,
            challengeType: initial.kind,
            attempts: attempt,
            strategy: 'browser',
            outcome: 'detected',
            retryable: initial.retryable,
            snapshot: {
              url,
              kind: initial.kind,
              attempt,
              statusCode: statusCode || undefined,
              htmlSnippet: content.slice(0, 1200),
              timestampMs: Date.now(),
            },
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
              source: 'Playwright',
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
              source: 'Playwright',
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
              logger.debug('[Playwright] Backing off before challenge retry', {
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
                source: 'Playwright',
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

        if (waitSelector && solved) {
          try {
            await activePage.waitForSelector(waitSelector, {
              timeout: Math.min(15000, effectiveTimeout),
            });
          } catch {
            logger.debug('Wait selector timeout', { waitSelector });
          }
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

    const contextCookies = await lease.context.cookies();
    if (solved) {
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
        effectiveFingerprint.userAgent,
      );
    } else if (finalKind === 'ip_block' || finalKind === 'rate_limit') {
      clearCloudflareClearance(url, proxyUrl, effectiveFingerprint.userAgent);
    }

    const html = await activePage.content();
    const cookies = contextCookies.map(
      (c) => `${c.name}=${c.value}; Domain=${c.domain}; Path=${c.path}`,
    );

    const responseTime = Date.now() - startTime;
    logger.debug('Playwright fetch completed', {
      url,
      solved,
      responseTime,
      proxy: proxy?.url,
      challengeKind: finalKind,
    });

    return { html, cookies, solved };
  } finally {
    if (page) {
      await closeQuietly(page, 'playwright page close');
    }
    releaseContext(lease);
  }
}

export async function shutdownPlaywright(): Promise<void> {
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
