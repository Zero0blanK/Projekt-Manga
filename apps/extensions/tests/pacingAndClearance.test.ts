import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearAllCloudflareClearancesForTests,
  getCloudflareCookieHeader,
  getCloudflareCookiesForBrowser,
  updateCloudflareClearanceFromBrowserCookies,
  updateCloudflareClearanceFromSetCookie,
} from '../features/CloudflareClearance.js';
import { HumanBehavior } from '../features/HumanBehavior.js';
import { resetMangaDexPacingForTests, waitForMangaDexDispatch } from '../sandbox/mangadexPacing.js';

describe('waitForMangaDexDispatch', () => {
  afterEach(() => {
    resetMangaDexPacingForTests();
    vi.useRealTimers();
  });

  it('returns immediately for non-MangaDex hosts and spaces MangaDex API / AtHome calls', async () => {
    const controller = new AbortController();
    // Non-MangaDex URL does not delay even with fake timers paused.
    vi.useFakeTimers();
    await expect(
      waitForMangaDexDispatch(new URL('https://example.com/manga'), 'GET', controller.signal),
    ).resolves.toBeUndefined();

    // Two sequential calls to api.mangadex.dev: first immediate, second waits ~250ms.
    const first = waitForMangaDexDispatch(
      new URL('https://api.mangadex.dev/manga'),
      'GET',
      controller.signal,
    );
    await first;

    let secondDone = false;
    const second = waitForMangaDexDispatch(
      new URL('https://api.mangadex.dev/manga'),
      'GET',
      controller.signal,
    ).then(() => {
      secondDone = true;
    });
    await Promise.resolve();
    expect(secondDone).toBe(false);
    await vi.advanceTimersByTimeAsync(260);
    await second;
    expect(secondDone).toBe(true);

    // Abort while waiting rejects immediately with signal.reason.
    const abortCtrl = new AbortController();
    const blocked = waitForMangaDexDispatch(
      new URL('https://api.mangadex.dev/at-home/server/abc'),
      'GET',
      abortCtrl.signal,
    );
    const blocked2 = waitForMangaDexDispatch(
      new URL('https://api.mangadex.dev/at-home/server/def'),
      'GET',
      abortCtrl.signal,
    );
    await vi.advanceTimersByTimeAsync(260);
    await blocked;
    abortCtrl.abort(new Error('cancelled-pace'));
    await expect(blocked2).rejects.toThrow('cancelled-pace');
  });
});

describe('CloudflareClearance store', () => {
  const site = 'https://manga.example.test/chapter/1';
  const proxyA = 'http://proxy-a.test:8080';
  const proxyB = 'http://proxy-b.test:8080';

  afterEach(() => {
    clearAllCloudflareClearancesForTests();
    vi.useRealTimers();
  });

  it('stores cf_clearance from Set-Cookie, scopes by proxy, and rejects records without cf_clearance', () => {
    expect(updateCloudflareClearanceFromSetCookie(site, 'session=xyz; Path=/')).toBe(false);
    expect(getCloudflareCookieHeader(site)).toBeNull();

    expect(
      updateCloudflareClearanceFromSetCookie(
        site,
        [
          'cf_clearance=tok-a; Domain=.example.test; Path=/; Max-Age=600; Secure; HttpOnly',
          '_cfuvid=uv-1; Path=/',
          'unrelated=ignored; Path=/',
        ],
        proxyA,
      ),
    ).toBe(true);

    expect(getCloudflareCookieHeader(site, proxyA)).toBe('cf_clearance=tok-a; _cfuvid=uv-1');
    expect(getCloudflareCookieHeader(site, proxyB)).toBeNull();
    expect(getCloudflareCookieHeader(site)).toBeNull();
  });

  it('caps clearance lifetime at 2 hours and expires cookies reactively', () => {
    vi.useFakeTimers();
    const now = new Date('2026-01-01T00:00:00Z');
    vi.setSystemTime(now);

    const farFutureSec = Math.floor(now.getTime() / 1000) + 24 * 3600;
    expect(
      updateCloudflareClearanceFromBrowserCookies(site, [
        {
          name: 'cf_clearance',
          value: 'long-lived',
          domain: '.example.test',
          path: '/',
          expires: farFutureSec,
        },
      ]),
    ).toBe(true);
    expect(getCloudflareCookiesForBrowser(site)).toHaveLength(1);

    // Still valid at 1h59m, evicted after 2h MAX_CLEARANCE_TTL_MS cap.
    vi.advanceTimersByTime(119 * 60 * 1000);
    expect(getCloudflareCookieHeader(site)).toBe('cf_clearance=long-lived');
    vi.advanceTimersByTime(2 * 60 * 1000);
    expect(getCloudflareCookieHeader(site)).toBeNull();
    expect(getCloudflareCookiesForBrowser(site)).toEqual([]);
  });
});

describe('HumanBehavior pacing and burst protection', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clamps randomized delays within [min, max] and enforces sliding-window burst limits', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const hb = new HumanBehavior({
      minRequestDelay: 100,
      maxRequestDelay: 300,
      pageLoadDelay: { min: 10, max: 20 },
      scrollDelay: { min: 10, max: 20 },
      clickDelay: { min: 10, max: 20 },
      burstProtection: { maxRequestsPerMinute: 3, cooldownMs: 5000 },
    });

    for (let i = 0; i < 50; i += 1) {
      const d = hb.getRandomizedDelay(100, 300);
      expect(d).toBeGreaterThanOrEqual(100);
      expect(d).toBeLessThanOrEqual(300);
    }

    expect(hb.checkBurstLimit()).toBe(false);
    hb.recordRequest();
    hb.recordRequest();
    expect(hb.getRequestsInLastMinute()).toBe(2);
    expect(hb.checkBurstLimit()).toBe(false);
    hb.recordRequest();
    expect(hb.checkBurstLimit()).toBe(true);

    // Cooldown clears timestamps after cooldownMs elapses.
    const waiting = hb.waitForBurstProtection();
    await vi.advanceTimersByTimeAsync(5000);
    await waiting;
    expect(hb.getRequestsInLastMinute()).toBe(0);
    expect(hb.checkBurstLimit()).toBe(false);
  });
});
