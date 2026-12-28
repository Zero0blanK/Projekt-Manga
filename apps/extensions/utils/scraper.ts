import { fetchHtmlWithPuppeteer } from '../config/puppeteer.config.js';
import { fetchHtmlWithPlaywright } from '../config/playwright.config.js';
import { createProxyAgent, type ExtendedAxiosRequestConfig } from '../config/axios.config.js';
import { getSourceFetchMode, getBrowserFallbackTimeoutMs } from '../config/source.config.js';
import type { AxiosInstance, AxiosRequestConfig } from 'axios';

import { TTLCache } from './cache.js';
import { getOrchestrator } from '../features/Orchestrator.js';
import type { AntiDetectionContext } from '../features/Orchestrator.js';
import { DetectionEvent, getLogger } from '../features/DetectionLogger.js';
import { getSourceCircuitBreaker } from '../features/SourceCircuitBreaker.js';
import { SourceError } from '../sourceError.js';
import {
  clearCloudflareClearance,
  getCloudflareCookieHeader,
  hasValidCloudflareClearance,
} from '../features/CloudflareClearance.js';
import {
  buildHttpChallengeSnapshot,
  challengeKindLabel,
  classifyChallengeResponse,
  type ChallengeAssessment,
  type ChallengeKind,
} from '../features/CloudflareChallenge.js';
import { buildBrowserRequestHeaders } from '../features/FingerprintManager.js';

const htmlCache = new TTLCache<string, string>(5 * 60 * 1000, 300, {
  autoPruneIntervalMs: 60 * 1000,
  staleTtlMs: 2 * 60 * 1000,
});
const clearanceWarmupCooldown = new Map<string, number>();
const inFlightClearanceWarmups = new Map<string, Promise<WarmupResult>>();
const CLEARANCE_WARMUP_COOLDOWN_MS = 8 * 60 * 1000;

function classifyHtml(
  orchestrator: ReturnType<typeof getOrchestrator>,
  url: string,
  html: string,
  statusCode: number = 200,
  headers?: Record<string, unknown>,
): ChallengeAssessment {
  if (!html || html.trim().length === 0) {
    return {
      kind: 'unknown',
      blocked: true,
      retryable: true,
      signals: ['empty_body'],
      statusCode,
    };
  }

  const assessment = classifyChallengeResponse({
    url,
    body: html,
    statusCode,
    headers,
  });
  if (assessment.blocked) {
    return assessment;
  }

  if (orchestrator.isCloudflareChallenge(html) || orchestrator.isCaptchaPage(html)) {
    return {
      kind: orchestrator.isCloudflareChallenge(html) ? 'js_interstitial' : 'captcha',
      blocked: true,
      retryable: true,
      signals: ['orchestrator_pattern'],
      statusCode,
    };
  }

  if (orchestrator.isBanResponse(html, statusCode)) {
    return {
      kind: 'unknown',
      blocked: true,
      retryable: true,
      signals: ['orchestrator_ban'],
      statusCode,
    };
  }

  return assessment;
}

function isBlockedHtml(
  orchestrator: ReturnType<typeof getOrchestrator>,
  html: string,
  statusCode: number = 200,
  url: string = '',
): boolean {
  return classifyHtml(orchestrator, url, html, statusCode).blocked;
}

function errorResponseClassification(
  error: unknown,
  orchestrator: ReturnType<typeof getOrchestrator>,
  url: string,
): ChallengeAssessment | null {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const response = (
    error as { response?: { status?: number; data?: unknown; headers?: Record<string, unknown> } }
  ).response;
  if (!response) {
    return null;
  }
  const status = response.status || 200;
  const data = response.data;
  if (typeof data === 'string' && data.length > 0) {
    return classifyHtml(orchestrator, url, data, status, response.headers);
  }
  if (status === 403 || status === 429 || status === 503) {
    return {
      kind: status === 429 ? 'rate_limit' : 'unknown',
      blocked: true,
      retryable: status !== 403,
      signals: [`status_${status}`],
      statusCode: status,
    };
  }
  return null;
}

function shouldAttemptClearanceWarmup(
  error: unknown,
  orchestrator: ReturnType<typeof getOrchestrator>,
  url: string,
): boolean {
  const assessment = errorResponseClassification(error, orchestrator, url);
  if (!assessment) {
    return false;
  }
  // IP blocks are sticky to the current exit IP; rotating is handled by the caller.
  return assessment.blocked && assessment.kind !== 'ip_block';
}

function buildWarmupKey(source: string, url: string, context: AntiDetectionContext | null): string {
  let hostname = 'unknown';
  try {
    hostname = new URL(url).hostname;
  } catch {
    // Keep fallback hostname for malformed URLs.
  }

  return `${source}:${hostname}:${context?.proxy?.url || 'direct'}:${context?.fingerprint.userAgent || ''}`;
}

interface WarmupResult {
  warmed: boolean;
  result: BrowserFallbackResult;
  // Warmup dedupes by source+host, so callers must check forUrl matches before reusing result.html.
  forUrl: string;
  attemptedBrowser: boolean;
  challengeKind: ChallengeKind;
  latencyMs: number;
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
    return {
      warmed: true,
      result: { html: null, blocked: false, challengeKind: 'none' },
      forUrl: url,
      attemptedBrowser: false,
      challengeKind: 'none',
      latencyMs: 0,
    };
  }

  const inFlight = inFlightClearanceWarmups.get(key);
  if (inFlight) {
    return inFlight;
  }

  const task = (async (): Promise<WarmupResult> => {
    const startedAt = Date.now();
    const proxyUrl = context?.proxy?.url || null;
    const userAgent = context?.fingerprint.userAgent;
    logger.debug('[scraper] Starting Cloudflare clearance warmup', { source, url });

    // The request that triggered warmup already failed with this cached token, so treat
    // it as stale/invalid and drop it before launching a browser.
    if (hasValidCloudflareClearance(url, proxyUrl, userAgent)) {
      clearCloudflareClearance(url, proxyUrl, userAgent);
      logger.logChallengeEvent(DetectionEvent.CHALLENGE_DETECTED, {
        source,
        url,
        proxy: proxyUrl,
        challengeType: 'stale_clearance',
        strategy: 'cache',
        outcome: 'invalidated',
      });
    }

    const result = await fetchWithBrowserFallback(
      source,
      url,
      waitSelector,
      getBrowserFallbackTimeoutMs(),
      context,
      orchestrator,
      logger,
    );

    const succeeded = Boolean(result.html && !isBlockedHtml(orchestrator, result.html, 200, url));
    if (succeeded) {
      clearanceWarmupCooldown.set(key, Date.now() + CLEARANCE_WARMUP_COOLDOWN_MS);
    }

    const latencyMs = Date.now() - startedAt;
    logger.logChallengeEvent(
      succeeded ? DetectionEvent.CHALLENGE_RESOLVED : DetectionEvent.CHALLENGE_FAILED,
      {
        source,
        url,
        proxy: proxyUrl,
        challengeType: result.challengeKind,
        latencyMs,
        strategy: 'browser_fallback',
        outcome: succeeded ? 'warmed' : 'warmup_failed',
        snapshot: !succeeded && result.snapshot ? result.snapshot : undefined,
      },
    );

    return {
      warmed: succeeded,
      result,
      forUrl: url,
      attemptedBrowser: true,
      challengeKind: result.challengeKind,
      latencyMs,
    };
  })().finally(() => {
    inFlightClearanceWarmups.delete(key);
  });

  inFlightClearanceWarmups.set(key, task);
  return task;
}

interface BrowserFallbackResult {
  html: string | null;
  blocked: boolean;
  challengeKind: ChallengeKind;
  snapshot?: ReturnType<typeof buildHttpChallengeSnapshot>;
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
  let finalKind: ChallengeKind = 'none';
  let lastSnapshot: BrowserFallbackResult['snapshot'];

  for (let i = 0; i < contextsToTry.length; i++) {
    const activeContext = contextsToTry[i];
    let encounteredBlockedHtml = false;
    let hardBlocked = false;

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
          const assessment = classifyHtml(orchestrator, url, result.html, 200);
          if (!assessment.blocked) {
            return {
              html: result.html,
              blocked: false,
              challengeKind: 'none',
            };
          }
          encounteredBlockedHtml = true;
          sawBlockedHtml = true;
          finalKind = assessment.kind;
          lastSnapshot = buildHttpChallengeSnapshot({
            url,
            kind: assessment.kind,
            attempt: i + 1,
            body: result.html,
            statusCode: assessment.statusCode,
          });
          if (!assessment.retryable || assessment.kind === 'ip_block') {
            hardBlocked = true;
            break;
          }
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
        continue;
      } catch (rotateError) {
        logger.debug('[scraper] Emergency rotate failed during browser fallback', {
          url,
          error: (rotateError as Error).message,
        });
      }
    }

    if (hardBlocked) {
      break;
    }
  }

  return {
    html: null,
    blocked: sawBlockedHtml,
    challengeKind: finalKind,
    snapshot: lastSnapshot,
  };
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

    const coherentHeaders = buildBrowserRequestHeaders(context.fingerprint);
    const reqConfig: AxiosRequestConfig & {
      _antiDetectionContext?: AntiDetectionContext;
      _proxyUrl?: string | null;
    } = {
      headers: coherentHeaders,
      _antiDetectionContext: context,
      _proxyUrl: null,
    };

    let effectiveProxyUrl: string | null = null;
    let usedExpectedProxy = !context.proxy;
    if (context.proxy) {
      const agent = await createProxyAgent(context.proxy);
      if (agent) {
        reqConfig.httpAgent = agent;
        reqConfig.httpsAgent = agent;
        reqConfig._proxyUrl = context.proxy.url;
        effectiveProxyUrl = context.proxy.url;
        usedExpectedProxy = true;
      }
    }

    const clearanceCookie = getCloudflareCookieHeader(
      url,
      effectiveProxyUrl,
      context.fingerprint.userAgent,
    );
    if (clearanceCookie) {
      reqConfig.headers = {
        ...coherentHeaders,
        Cookie: clearanceCookie,
      };
    }

    return { config: reqConfig, usedExpectedProxy };
  }

  async function retryAxiosWithClearance(
    context: AntiDetectionContext | null,
    stage: string,
  ): Promise<string | null> {
    try {
      const retryStart = Date.now();
      const { config: retryConfig, usedExpectedProxy } = await buildAxiosRequestConfig(context);
      const retry = await api.get(path, retryConfig);
      if (
        retry.status === 200 &&
        typeof retry.data === 'string' &&
        retry.data.length > 0 &&
        !isBlockedHtml(orchestrator, retry.data, retry.status, url)
      ) {
        const retryResConfig = retry.config as ExtendedAxiosRequestConfig | undefined;
        if (context && usedExpectedProxy && !retryResConfig?._antiDetectionReported) {
          orchestrator.reportSuccess(context, Date.now() - retryStart);
        }
        return retry.data;
      }
    } catch (retryError) {
      logger.debug(`Axios retry ${stage} failed`, {
        url,
        error: (retryError as Error).message,
      });
    }
    return null;
  }

  async function fetchHtmlForCache(): Promise<string> {
    let context: AntiDetectionContext | null = null;
    if (useAntiDetection && orchestrator.isEnabled()) {
      await orchestrator.waitRandomDelay();
      context = await orchestrator.getContext();
    }

    let shouldWarmup = false;
    let firstAssessment: ChallengeAssessment | null = null;

    try {
      const axiosStart = Date.now();
      const { config: reqConfig, usedExpectedProxy } = await buildAxiosRequestConfig(context);
      const res = await api.get(path, reqConfig);
      if (res.status === 200 && typeof res.data === 'string' && res.data.length > 0) {
        firstAssessment = classifyHtml(
          orchestrator,
          url,
          res.data,
          res.status,
          res.headers as Record<string, unknown> | undefined,
        );
        if (!firstAssessment.blocked) {
          const resConfig = res.config as ExtendedAxiosRequestConfig | undefined;
          if (context && usedExpectedProxy && !resConfig?._antiDetectionReported) {
            orchestrator.reportSuccess(context, Date.now() - axiosStart);
          }
          return res.data;
        }
        shouldWarmup = firstAssessment.kind !== 'ip_block';
      } else if (res.status === 200) {
        shouldWarmup = true;
        firstAssessment = {
          kind: 'unknown',
          blocked: true,
          retryable: true,
          signals: ['empty_response'],
          statusCode: res.status,
        };
      }
    } catch (axiosError) {
      firstAssessment = errorResponseClassification(axiosError, orchestrator, url);
      shouldWarmup = shouldAttemptClearanceWarmup(axiosError, orchestrator, url);
      logger.debug('Axios fetch failed, trying browser fallback', {
        url,
        error: (axiosError as Error).message,
      });
    }

    if (firstAssessment?.blocked) {
      const proxyUrl = context?.proxy?.url || null;
      const userAgent = context?.fingerprint.userAgent;
      const cachedToken = getCloudflareCookieHeader(url, proxyUrl, userAgent);
      if (cachedToken) {
        // A token was attached to this request and the origin still challenged it: expired
        // or revoked. Drop it before escalating to a browser.
        clearCloudflareClearance(url, proxyUrl, userAgent);
        logger.logChallengeEvent(DetectionEvent.CHALLENGE_DETECTED, {
          source,
          url,
          proxy: proxyUrl,
          challengeType: firstAssessment.kind,
          strategy: 'cache',
          outcome: 'expired_or_rejected',
          snapshot: buildHttpChallengeSnapshot({
            url,
            kind: firstAssessment.kind,
            attempt: 1,
            body: '',
            statusCode: firstAssessment.statusCode,
          }),
        });
      } else {
        logger.logChallengeEvent(DetectionEvent.CHALLENGE_DETECTED, {
          source,
          url,
          proxy: proxyUrl,
          challengeType: firstAssessment.kind,
          strategy: 'axios',
          outcome: 'detected',
          retryable: firstAssessment.retryable,
        });
      }
    }

    if (shouldWarmup) {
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

      if (
        gotOwnResult &&
        warmup.result.html &&
        !isBlockedHtml(orchestrator, warmup.result.html, 200, url)
      ) {
        if (context) {
          orchestrator.reportSuccess(context, warmup.latencyMs);
        }
        return warmup.result.html;
      }

      if (warmup.warmed) {
        const retried = await retryAxiosWithClearance(context, 'after clearance warmup');
        if (retried) {
          return retried;
        }
      }

      if (gotOwnResult && (warmup.result.blocked || warmup.attemptedBrowser)) {
        if (context) {
          orchestrator.reportFailure(context, new Error(`Browser fallback failed for ${url}`));
        }
        if (warmup.result.blocked) {
          const kindLabel = challengeKindLabel(warmup.challengeKind);
          throw new SourceError(
            'BLOCKED',
            `${source} is blocking automated requests (${kindLabel}). Try again later.`,
            source,
            {
              reason: `Cloudflare ${kindLabel}`,
              detail: `Every fetch attempt for ${url} returned a challenge/CAPTCHA page instead of content.`,
              url,
            },
          );
        }
        throw new Error(`Browser fallback failed for ${baseUrl}${path}`);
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
      logger.logChallengeEvent(DetectionEvent.CHALLENGE_RESOLVED, {
        source,
        url,
        proxy: context?.proxy?.url || null,
        challengeType: 'none',
        latencyMs: Date.now() - browserFallbackStart,
        strategy: 'browser_fallback',
        outcome: 'recovered',
      });
      return fallback.html;
    }

    if (context) {
      orchestrator.reportFailure(context, new Error(`Browser fallback failed for ${url}`));
    }

    if (fallback.blocked) {
      const kindLabel = challengeKindLabel(fallback.challengeKind);
      logger.logChallengeEvent(DetectionEvent.CHALLENGE_FAILED, {
        source,
        url,
        proxy: context?.proxy?.url || null,
        challengeType: fallback.challengeKind,
        latencyMs: Date.now() - browserFallbackStart,
        strategy: 'browser_fallback',
        outcome: 'blocked',
        snapshot: fallback.snapshot,
      });
      throw new SourceError(
        'BLOCKED',
        `${source} is blocking automated requests (${kindLabel}). Try again later.`,
        source,
        {
          reason: `Cloudflare ${kindLabel}`,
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
