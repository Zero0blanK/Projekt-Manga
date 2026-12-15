import { fetchHtmlWithPuppeteer } from '../config/puppeteer.config.js';
import { fetchHtmlWithPlaywright } from '../config/playwright.config.js';
import { createProxyAgent, type ExtendedAxiosRequestConfig } from '../config/axios.config.js';
import { getSourceFetchMode, getBrowserFallbackTimeoutMs } from '../config/source.config.js';
import type { AxiosInstance, AxiosRequestConfig } from 'axios';

import { TTLCache } from './cache.js';
import { getOrchestrator } from '../features/Orchestrator.js';
import type { AntiDetectionContext } from '../features/Orchestrator.js';
import { getLogger } from '../features/DetectionLogger.js';
import { getSourceCircuitBreaker } from '../features/SourceCircuitBreaker.js';
import { SourceError } from '../sourceError.js';

const htmlCache = new TTLCache<string, string>(5 * 60 * 1000, 300, {
  autoPruneIntervalMs: 60 * 1000,
  staleTtlMs: 2 * 60 * 1000,
});
const clearanceWarmupCooldown = new Map<string, number>();
const inFlightClearanceWarmups = new Map<string, Promise<WarmupResult>>();
const CLEARANCE_WARMUP_COOLDOWN_MS = 8 * 60 * 1000;

function isBlockedHtml(
  orchestrator: ReturnType<typeof getOrchestrator>,
  html: string,
  statusCode: number = 200,
): boolean {
  if (!html || html.trim().length === 0) {
    return true;
  }

  if (orchestrator.isCloudflareChallenge(html) || orchestrator.isCaptchaPage(html)) {
    return true;
  }

  if (orchestrator.isBanResponse(html, statusCode)) {
    return true;
  }

  return /attention required|access denied|request blocked/i.test(html);
}

function extractHttpStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') {
    return null;
  }

  const maybeResponse = (error as { response?: { status?: number } }).response;
  if (maybeResponse && typeof maybeResponse.status === 'number') {
    return maybeResponse.status;
  }

  return null;
}

function shouldAttemptClearanceWarmup(
  error: unknown,
  orchestrator: ReturnType<typeof getOrchestrator>,
): boolean {
  const status = extractHttpStatus(error);
  if (status === 403 || status === 429 || status === 503) {
    return true;
  }

  if (!error || typeof error !== 'object') {
    return false;
  }

  const responseData = (error as { response?: { data?: unknown } }).response?.data;
  return (
    typeof responseData === 'string' && isBlockedHtml(orchestrator, responseData, status || 200)
  );
}

function buildWarmupKey(source: string, url: string, context: AntiDetectionContext | null): string {
  let hostname = 'unknown';
  try {
    hostname = new URL(url).hostname;
  } catch {
    // Keep fallback hostname for malformed URLs.
  }

  return `${source}:${hostname}:${context?.proxy?.url || 'direct'}`;
}

interface WarmupResult {
  warmed: boolean;
  result: BrowserFallbackResult;
  // Warmup dedupes by source+host, so callers must check forUrl matches before reusing result.html.
  forUrl: string;
}

async function warmupCloudflareClearance(
  source: string,
  url: string,
  waitSelector: string,
  context: AntiDetectionContext | null,
  orchestrator: ReturnType<typeof getOrchestrator>,
  logger: ReturnType<typeof getLogger>,
): Promise<WarmupResult> {
  const key = buildWarmupKey(source, url, context);
  const now = Date.now();
  const cooldownUntil = clearanceWarmupCooldown.get(key) || 0;

  if (cooldownUntil > now) {
    return { warmed: true, result: { html: null, blocked: false }, forUrl: url };
  }

  const inFlight = inFlightClearanceWarmups.get(key);
  if (inFlight) {
    return inFlight;
  }

  const task = (async (): Promise<WarmupResult> => {
    logger.debug('[scraper] Starting Cloudflare clearance warmup', { source, url });

    const result = await fetchWithBrowserFallback(
      source,
      url,
      waitSelector,
      getBrowserFallbackTimeoutMs(),
      context,
      orchestrator,
      logger,
    );

    const succeeded = Boolean(result.html && !isBlockedHtml(orchestrator, result.html));
    if (succeeded) {
      clearanceWarmupCooldown.set(key, Date.now() + CLEARANCE_WARMUP_COOLDOWN_MS);
    }

    return { warmed: succeeded, result, forUrl: url };
  })().finally(() => {
    inFlightClearanceWarmups.delete(key);
  });

  inFlightClearanceWarmups.set(key, task);
  return task;
}

interface BrowserFallbackResult {
  html: string | null;
  blocked: boolean;
}

async function fetchWithBrowserFallback(
  source: string,
  url: string,
  waitSelector: string,
  timeoutMs: number,
  context: AntiDetectionContext | null,
  orchestrator: ReturnType<typeof getOrchestrator>,
  logger: ReturnType<typeof getLogger>,
): Promise<BrowserFallbackResult> {
  const fetchMode = getSourceFetchMode(source);
  const browsers =
    fetchMode === 'cloudflare-first' ? ['puppeteer', 'playwright'] : ['playwright', 'puppeteer'];

  const contextsToTry: Array<AntiDetectionContext | null> = [context];
  let rotateAttempted = false;
  let sawBlockedHtml = false;

  for (let i = 0; i < contextsToTry.length; i++) {
    const activeContext = contextsToTry[i];
    let encounteredBlockedHtml = false;

    for (const browserType of browsers) {
      try {
        const result =
          browserType === 'puppeteer'
            ? await fetchHtmlWithPuppeteer(url, {
                waitSelector,
                timeoutMs,
                retries: 3,
                blockImages: false,
                ...(activeContext && {
                  proxy: activeContext.proxy,
                  fingerprint: activeContext.fingerprint,
                  session: activeContext.session,
                }),
              })
            : await fetchHtmlWithPlaywright(url, {
                waitSelector,
                timeoutMs,
                ...(activeContext && {
                  proxy: activeContext.proxy,
                  fingerprint: activeContext.fingerprint,
                  session: activeContext.session,
                }),
              });

        // Only classify as blocked when HTML was received and matched a challenge/ban pattern.
        if (result.html) {
          if (!isBlockedHtml(orchestrator, result.html)) {
            return { html: result.html, blocked: false };
          }
          encounteredBlockedHtml = true;
          sawBlockedHtml = true;
        }
      } catch (error) {
        logger.debug(`[scraper] ${browserType} fallback failed`, {
          url,
          error: (error as Error).message,
        });
      }
    }

    if (encounteredBlockedHtml && activeContext && !rotateAttempted && orchestrator.isEnabled()) {
      rotateAttempted = true;
      try {
        const rotated = await orchestrator.emergencyRotate(activeContext);
        contextsToTry.push(rotated);
      } catch (rotateError) {
        logger.debug('[scraper] Emergency rotate failed during browser fallback', {
          url,
          error: (rotateError as Error).message,
        });
      }
    }
  }

  return { html: null, blocked: sawBlockedHtml };
}

export async function getHtmlCached(
  source: string,
  api: AxiosInstance,
  baseUrl: string,
  path: string,
  waitSelector: string,
  ttlMs: number,
  useAntiDetection: boolean = true,
): Promise<string> {
  const url = `${baseUrl}${path}`;
  const key = `${source}:${url}`;
  const logger = getLogger();
  const orchestrator = getOrchestrator();
  const breaker = getSourceCircuitBreaker();

  async function buildAxiosRequestConfig(
    context: AntiDetectionContext | null,
  ): Promise<{ config?: AxiosRequestConfig; usedExpectedProxy: boolean }> {
    if (!context) {
      return { config: undefined, usedExpectedProxy: false };
    }

    const reqConfig: AxiosRequestConfig & {
      _antiDetectionContext?: AntiDetectionContext;
      _proxyUrl?: string | null;
    } = {
      headers: { 'User-Agent': context.fingerprint.userAgent },
      _antiDetectionContext: context,
      _proxyUrl: null,
    };

    let usedExpectedProxy = !context.proxy;
    if (context.proxy) {
      const agent = await createProxyAgent(context.proxy);
      if (agent) {
        reqConfig.httpAgent = agent;
        reqConfig.httpsAgent = agent;
        reqConfig._proxyUrl = context.proxy.url;
        usedExpectedProxy = true;
      }
    }

    return { config: reqConfig, usedExpectedProxy };
  }

  async function fetchHtmlForCache(): Promise<string> {
    let context: AntiDetectionContext | null = null;
    if (useAntiDetection && orchestrator.isEnabled()) {
      await orchestrator.waitRandomDelay();
      context = await orchestrator.getContext();
    }

    let shouldWarmup: boolean;

    try {
      const axiosStart = Date.now();
      const { config: reqConfig, usedExpectedProxy } = await buildAxiosRequestConfig(context);
      const res = await api.get(path, reqConfig);
      if (
        res.status === 200 &&
        typeof res.data === 'string' &&
        res.data.length > 0 &&
        !isBlockedHtml(orchestrator, res.data, res.status)
      ) {
        const resConfig = res.config as ExtendedAxiosRequestConfig | undefined;
        if (context && usedExpectedProxy && !resConfig?._antiDetectionReported) {
          orchestrator.reportSuccess(context, Date.now() - axiosStart);
        }
        return res.data;
      }

      shouldWarmup =
        typeof res.data === 'string' && isBlockedHtml(orchestrator, res.data, res.status);
    } catch (axiosError) {
      shouldWarmup = shouldAttemptClearanceWarmup(axiosError, orchestrator);
      logger.debug('Axios fetch failed, trying browser fallback', {
        url,
        error: (axiosError as Error).message,
      });
    }

    if (shouldWarmup) {
      const warmupStart = Date.now();
      const warmup = await warmupCloudflareClearance(
        source,
        url,
        waitSelector,
        context,
        orchestrator,
        logger,
      );

      // Only reuse warmup.result if it fetched this exact URL (keyed by host, not path).
      const gotOwnResult = warmup.forUrl === url;

      if (gotOwnResult && warmup.result.html && !isBlockedHtml(orchestrator, warmup.result.html)) {
        if (context) {
          orchestrator.reportSuccess(context, Date.now() - warmupStart);
        }
        return warmup.result.html;
      }

      if (warmup.warmed) {
        try {
          const retryStart = Date.now();
          const { config: retryConfig, usedExpectedProxy } = await buildAxiosRequestConfig(context);
          const retry = await api.get(path, retryConfig);
          if (
            retry.status === 200 &&
            typeof retry.data === 'string' &&
            retry.data.length > 0 &&
            !isBlockedHtml(orchestrator, retry.data, retry.status)
          ) {
            const retryResConfig = retry.config as ExtendedAxiosRequestConfig | undefined;
            if (context && usedExpectedProxy && !retryResConfig?._antiDetectionReported) {
              orchestrator.reportSuccess(context, Date.now() - retryStart);
            }
            return retry.data;
          }
        } catch (retryError) {
          logger.debug('Axios retry after clearance warmup failed', {
            url,
            error: (retryError as Error).message,
          });
        }
      }

      if (gotOwnResult && warmup.result.blocked) {
        if (context) {
          orchestrator.reportFailure(context, new Error(`Browser fallback failed for ${url}`));
        }
        throw new SourceError(
          'BLOCKED',
          `${source} is blocking automated requests (Cloudflare). Try again later.`,
          source,
          {
            reason: 'Cloudflare managed challenge',
            detail: `Every fetch attempt for ${url} returned a challenge/CAPTCHA page instead of content.`,
            url,
          },
        );
      }
    }

    const browserFallbackStart = Date.now();
    const fallback = await fetchWithBrowserFallback(
      source,
      url,
      waitSelector,
      getBrowserFallbackTimeoutMs(),
      context,
      orchestrator,
      logger,
    );

    if (fallback.html) {
      if (context) {
        orchestrator.reportSuccess(context, Date.now() - browserFallbackStart);
      }
      return fallback.html;
    }

    if (context) {
      orchestrator.reportFailure(context, new Error(`Browser fallback failed for ${url}`));
    }

    if (fallback.blocked) {
      throw new SourceError(
        'BLOCKED',
        `${source} is blocking automated requests (Cloudflare). Try again later.`,
        source,
        {
          reason: 'Cloudflare managed challenge',
          detail: `Every fetch attempt for ${url} returned a challenge/CAPTCHA page instead of content.`,
          url,
        },
      );
    }

    throw new Error(`Failed to fetch HTML for ${baseUrl}${path}`);
  }

  return htmlCache.getOrSet(
    key,
    async () => {
      const openRemainingMs = breaker.getOpenRemainingMs(source);
      if (openRemainingMs > 0) {
        throw new SourceError(
          'BLOCKED',
          `${source} has failed repeatedly and is temporarily paused — retrying in ${Math.ceil(openRemainingMs / 1000)}s.`,
          source,
        );
      }

      try {
        const html = await fetchHtmlForCache();
        breaker.recordSuccess(source);
        return html;
      } catch (error) {
        breaker.recordFailure(source);
        throw error;
      }
    },
    ttlMs,
  );
}

export function getCacheStats() {
  return htmlCache.getStats();
}
