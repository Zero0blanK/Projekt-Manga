import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifyChallengeResponse,
  classifyDomProbe,
  computeBackoffMs,
  inspectClearanceCookies,
  resolveBrowserChallenge,
  type DomChallengeProbe,
} from '../features/CloudflareChallenge.js';
import {
  clearAllCloudflareClearancesForTests,
  clearCloudflareClearance,
  getCloudflareCookieHeader,
  getCloudflareCookiesForBrowser,
  hasValidCloudflareClearance,
  updateCloudflareClearanceFromBrowserCookies,
  updateCloudflareClearanceFromSetCookie,
} from '../features/CloudflareClearance.js';
import {
  alignFingerprintWithBrowser,
  buildBrowserRequestHeaders,
  createFallbackFingerprint,
} from '../features/FingerprintManager.js';

const emptyProbe: DomChallengeProbe = {
  href: 'https://example.test/page',
  title: 'Page',
  readyState: 'complete',
  htmlSnippet: '<html></html>',
  bodyTextSnippet: 'content',
  challengeScript: false,
  challengeForm: false,
  jsInterstitialMarkers: false,
  turnstileIframes: 0,
  turnstileWidgets: 0,
  turnstileShadowWidgets: 0,
  ipBlockMarkers: false,
  captchaMarkers: false,
};

describe('classifyChallengeResponse', () => {
  it('distinguishes JS interstitials, Turnstile widgets, IP blocks, and rate limits', () => {
    const js = classifyChallengeResponse({
      url: 'https://example.test',
      body: '<html><title>Just a moment...</title><div id="challenge-running"></div></html>',
      statusCode: 503,
      headers: { 'cf-ray': '123' },
    });
    expect(js.kind).toBe('js_interstitial');
    expect(js.blocked).toBe(true);
    expect(js.retryable).toBe(true);

    const turnstile = classifyChallengeResponse({
      url: 'https://example.test',
      body: '<html><div class="cf-turnstile"></div><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script></html>',
      statusCode: 403,
      headers: { 'cf-ray': '123' },
    });
    expect(turnstile.kind).toBe('turnstile');
    expect(turnstile.retryable).toBe(true);

    const ipBlock = classifyChallengeResponse({
      url: 'https://example.test',
      body: '<html><h1>Error 1020</h1><p>Access denied. Your IP has been banned.</p></html>',
      statusCode: 403,
    });
    expect(ipBlock.kind).toBe('ip_block');
    expect(ipBlock.retryable).toBe(false);

    const rateLimit = classifyChallengeResponse({
      url: 'https://example.test',
      body: 'slow down',
      statusCode: 429,
      headers: { 'Retry-After': '12' },
    });
    expect(rateLimit.kind).toBe('rate_limit');
    expect(rateLimit.retryable).toBe(true);
    expect(rateLimit.retryAfterMs).toBe(12000);

    const normal = classifyChallengeResponse({
      url: 'https://example.test',
      body: '<html><body><h1>Manga chapter list</h1></body></html>',
      statusCode: 200,
    });
    expect(normal.kind).toBe('none');
    expect(normal.blocked).toBe(false);
  });
});

describe('CloudflareClearance UA + proxy pairing', () => {
  const site = 'https://manga.example.test/chapter/1';
  const proxyA = 'http://proxy-a.test:8080';
  const proxyB = 'http://proxy-b.test:8080';
  const uaA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
  const uaB =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

  afterEach(() => {
    clearAllCloudflareClearancesForTests();
    vi.useRealTimers();
  });

  it('only returns clearance for the exact User-Agent and sticky proxy that solved it', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    expect(
      updateCloudflareClearanceFromSetCookie(
        site,
        'cf_clearance=token-a; Domain=.example.test; Path=/; Max-Age=600',
        proxyA,
        uaA,
      ),
    ).toBe(true);

    expect(getCloudflareCookieHeader(site, proxyA, uaA)).toBe('cf_clearance=token-a');
    expect(getCloudflareCookieHeader(site, proxyA, uaB)).toBeNull();
    expect(getCloudflareCookieHeader(site, proxyB, uaA)).toBeNull();
    expect(hasValidCloudflareClearance(site, proxyA, uaA)).toBe(true);
    expect(hasValidCloudflareClearance(site, proxyA, uaB)).toBe(false);
    expect(getCloudflareCookiesForBrowser(site, proxyA, uaB)).toEqual([]);
  });

  it('rejects expired tokens immediately and clears all UA variants when unscoped', () => {
    vi.useFakeTimers();
    const now = new Date('2026-01-01T00:00:00Z');
    vi.setSystemTime(now);

    expect(
      updateCloudflareClearanceFromBrowserCookies(
        site,
        [
          {
            name: 'cf_clearance',
            value: 'already-expired',
            domain: '.example.test',
            path: '/',
            expires: Math.floor(now.getTime() / 1000) - 10,
          },
        ],
        proxyA,
        uaA,
      ),
    ).toBe(false);
    expect(getCloudflareCookieHeader(site, proxyA, uaA)).toBeNull();

    const futureSec = Math.floor(now.getTime() / 1000) + 600;
    expect(
      updateCloudflareClearanceFromSetCookie(
        site,
        `cf_clearance=short; Domain=.example.test; Path=/; Max-Age=5`,
        proxyA,
        uaA,
      ),
    ).toBe(true);
    expect(
      updateCloudflareClearanceFromSetCookie(
        site,
        `cf_clearance=long; Domain=.example.test; Path=/; Expires=${new Date(
          futureSec * 1000,
        ).toUTCString()}`,
        proxyA,
        uaB,
      ),
    ).toBe(true);

    vi.advanceTimersByTime(6000);
    expect(getCloudflareCookieHeader(site, proxyA, uaA)).toBeNull();
    expect(getCloudflareCookieHeader(site, proxyA, uaB)).toBe('cf_clearance=long');

    clearCloudflareClearance(site, proxyA);
    expect(getCloudflareCookieHeader(site, proxyA, uaB)).toBeNull();
  });
});

describe('clearance token inspection and DOM classification', () => {
  it('detects expired, valid, and session-scoped cf_clearance cookies', () => {
    const now = 1_700_000_000_000;
    expect(inspectClearanceCookies([], now)).toEqual({
      present: false,
      valid: false,
      expiresAtMs: null,
    });
    expect(
      inspectClearanceCookies([{ name: 'cf_clearance', value: 'x', expires: now / 1000 - 5 }], now),
    ).toMatchObject({ present: true, valid: false });
    expect(
      inspectClearanceCookies(
        [{ name: 'cf_clearance', value: 'x', expires: now / 1000 + 60 }],
        now,
      ),
    ).toMatchObject({ present: true, valid: true });
    expect(
      inspectClearanceCookies([{ name: 'cf_clearance', value: 'x', expires: -1 }], now),
    ).toMatchObject({ present: true, valid: true });
  });

  it('classifies Turnstile shadow DOM, JS interstitials, IP blocks, and clear pages', () => {
    expect(classifyDomProbe({ ...emptyProbe, turnstileShadowWidgets: 1 }).kind).toBe('turnstile');
    expect(classifyDomProbe({ ...emptyProbe, turnstileIframes: 1 }).kind).toBe('turnstile');
    expect(classifyDomProbe({ ...emptyProbe, jsInterstitialMarkers: true }).kind).toBe(
      'js_interstitial',
    );
    expect(classifyDomProbe({ ...emptyProbe, ipBlockMarkers: true })).toMatchObject({
      kind: 'ip_block',
      clear: false,
      retryable: false,
    });
    expect(classifyDomProbe(emptyProbe)).toMatchObject({ kind: 'none', clear: true });
  });
});

describe('resolveBrowserChallenge', () => {
  it('verifies state explicitly, interacts with Turnstile, and resolves without fixed sleeps', async () => {
    let probes = 0;
    let turnstileInteractions = 0;
    const result = await resolveBrowserChallenge({
      url: 'https://example.test',
      timeoutMs: 2000,
      pollIntervalMs: 100,
      evaluateProbe: async () => {
        probes += 1;
        return probes < 3 ? { ...emptyProbe, turnstileIframes: 1 } : emptyProbe;
      },
      getCookies: async () => [
        { name: 'cf_clearance', value: 'token', expires: Math.floor(Date.now() / 1000) + 600 },
      ],
      onTurnstile: async () => {
        turnstileInteractions += 1;
      },
    });

    expect(result.solved).toBe(true);
    expect(result.attempts).toBeGreaterThanOrEqual(3);
    expect(turnstileInteractions).toBe(1);
    expect(result.token.valid).toBe(true);
  });

  it('stops immediately on hard IP blocks and escalates stalled challenges', async () => {
    const ipResult = await resolveBrowserChallenge({
      url: 'https://example.test',
      timeoutMs: 1000,
      evaluateProbe: async () => ({ ...emptyProbe, ipBlockMarkers: true }),
      getCookies: async () => [],
    });
    expect(ipResult.solved).toBe(false);
    expect(ipResult.kind).toBe('ip_block');
    expect(ipResult.retryable).toBe(false);
    expect(ipResult.attempts).toBe(1);

    let escalated = 0;
    const stalled = await resolveBrowserChallenge({
      url: 'https://example.test',
      timeoutMs: 600,
      pollIntervalMs: 100,
      minAttemptsBeforeEscalation: 2,
      evaluateProbe: async () => ({ ...emptyProbe, jsInterstitialMarkers: true }),
      getCookies: async () => [],
      onManualSolve: async () => {
        escalated += 1;
        return false;
      },
    });
    expect(stalled.solved).toBe(false);
    expect(stalled.escalated).toBe(true);
    expect(escalated).toBe(1);
    expect(stalled.snapshot?.kind).toBe('js_interstitial');
  });
});

describe('challenge retry and header coherence helpers', () => {
  it('bounds exponential backoff with jitter', () => {
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const delay = computeBackoffMs(attempt, 100, 1000);
      expect(delay).toBeGreaterThanOrEqual(50);
      expect(delay).toBeLessThanOrEqual(1000);
    }
  });

  it('derives Sec-CH-UA and Accept-Language headers from the aligned fingerprint', () => {
    const aligned = alignFingerprintWithBrowser(createFallbackFingerprint(), '141.0.7390.54');
    const headers = buildBrowserRequestHeaders(aligned);
    expect(headers['User-Agent']).toContain('Chrome/141.0.0.0');
    expect(headers['Sec-CH-UA']).toContain('"Google Chrome";v="141"');
    expect(headers['Sec-CH-UA-Platform']).toBe('"Windows"');
    expect(headers['Accept-Language']).toBe('en-US,en;q=0.9');
    expect(headers['Sec-Fetch-Mode']).toBe('navigate');
  });
});
