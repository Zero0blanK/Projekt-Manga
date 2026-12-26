import { afterEach, describe, expect, it, vi } from 'vitest';
import { coverAtWidth, coverWidthFor } from '@/lib/cover-url';
import { absoluteTime, countdown, relativeTime } from '@/lib/relative-time';
import {
  repositoryAuthor,
  repositoryPublisher,
  repositoryUrlProblem,
  unwrapRepoDeepLink,
} from '@/lib/repository-url';
import { sourceIconOf, sourceRatingOf, sourceWebsiteOf } from '@/lib/source-facts';
import { navigateTo, replaceTo } from '@/spa/next-shims/navigation';

describe('relativeTime, absoluteTime & countdown', () => {
  const base = Date.UTC(2026, 5, 15, 12, 0, 0);

  it('returns null/undefined on missing or invalid dates and "just now" within 45 seconds', () => {
    expect(relativeTime(null, base)).toBeNull();
    expect(relativeTime(undefined, base)).toBeNull();
    expect(relativeTime('not-a-date', base)).toBeNull();
    expect(absoluteTime(null)).toBeUndefined();
    expect(absoluteTime('not-a-date')).toBeUndefined();

    expect(relativeTime(new Date(base - 44_000), base)).toBe('just now');
    expect(relativeTime(new Date(base + 44_000), base)).toBe('just now');
    expect(typeof absoluteTime(new Date(base))).toBe('string');
  });

  it('formats past and future spans across minutes, hours, days, and countdown durations', () => {
    expect(relativeTime(new Date(base - 5 * 60_000), base)).toMatch(/5/);
    expect(relativeTime(new Date(base + 2 * 3600_000), base)).toMatch(/2/);
    expect(relativeTime(new Date(base - 3 * 86_400_000), base)).toMatch(/3/);

    expect(countdown(-500)).toBe('0s');
    expect(countdown(0)).toBe('0s');
    expect(countdown(1_200)).toBe('2s');
    expect(countdown(60_000)).toBe('1m');
    expect(countdown(95_000)).toBe('1m 35s');
  });
});

describe('coverAtWidth & coverWidthFor', () => {
  it('appends w query param only to cached thumbnail URLs and selects DPR-appropriate sizes', () => {
    expect(coverAtWidth('/api/cache/thumbnail/abc', 400)).toBe('/api/cache/thumbnail/abc?w=400');
    expect(coverAtWidth('/api/cache/thumbnail/abc?v=2', 200)).toBe(
      '/api/cache/thumbnail/abc?v=2&w=200',
    );
    expect(coverAtWidth('/api/source/image-proxy?url=https%3A%2F%2Fa.test%2F1.jpg', 400)).toBe(
      '/api/source/image-proxy?url=https%3A%2F%2Fa.test%2F1.jpg',
    );

    expect(coverWidthFor(150, 1)).toBe(200);
    expect(coverWidthFor(150, 2)).toBe(400);
    expect(coverWidthFor(300, 2)).toBe(800);
    expect(coverWidthFor(1000, 3)).toBe(800);
    expect(coverWidthFor(150, 0)).toBe(200);
  });
});

describe('sourceFacts helpers', () => {
  it('prioritizes installed icon, sanitizes untrusted URLs, and infers MangaDex & NSFW rating', () => {
    const baseSource = {
      id: 'mangadex-en',
      name: 'MangaDex',
      lang: 'en',
      base_url: 'javascript:alert(1)',
      isNSFW: true,
      icon_url: 'https://cdn.example/icon.png',
    };
    expect(sourceWebsiteOf(baseSource)).toBe('https://mangadex.org/');
    expect(sourceRatingOf(baseSource)).toBe('nsfw');
    expect(sourceIconOf(baseSource)).toContain('image-proxy');

    const unsafeSource = {
      id: 'evil',
      name: 'Evil',
      lang: 'en',
      base_url: 'javascript:alert(1)',
      isNSFW: false,
    };
    expect(sourceWebsiteOf(unsafeSource)).toBeNull();
    expect(sourceRatingOf(unsafeSource)).toBeNull();
  });
});

describe('repository-url edge cases', () => {
  it('unwraps deep links, validates schemes, and survives malformed percent-encoding', () => {
    expect(
      unwrapRepoDeepLink('mihon://add-repo?url=https%3A%2F%2Fexample.com%2Findex.min.json'),
    ).toBe('https://example.com/index.min.json');
    expect(repositoryUrlProblem('https://example.com/index.json')).toBeNull();
    expect(repositoryUrlProblem('javascript:alert(1)')).toMatch(/https/i);
    expect(repositoryUrlProblem('not a url')).toMatch(/full address/i);

    // Malformed %ZZ escape in owner segment must NOT throw URIError.
    const malformed = { url: 'https://github.com/%ZZowner/repo/index.json', name: 'Fallback' };
    expect(repositoryPublisher(malformed)).toBe('%ZZowner');
    expect(repositoryAuthor(malformed)).toBe('@%ZZowner');
  });
});

describe('SPA navigation shim protocol safety', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
  });

  it('pushes and replaces same-origin routes while refusing javascript:/data: URLs', () => {
    const assignSpy = vi.fn();
    const replaceSpy = vi.fn();
    const origLocation = window.location;
    // Spy on history pushState/replaceState to verify blocked schemes never mutate history.
    const pushSpy = vi.spyOn(window.history, 'pushState');
    const histReplaceSpy = vi.spyOn(window.history, 'replaceState');

    navigateTo('/library?tab=anime', { scroll: false });
    expect(window.location.pathname).toBe('/library');
    expect(window.location.search).toBe('?tab=anime');

    replaceTo('/settings#sync', { scroll: false });
    expect(window.location.pathname).toBe('/settings');
    expect(window.location.hash).toBe('#sync');

    pushSpy.mockClear();
    histReplaceSpy.mockClear();
    navigateTo('javascript:alert(1)');
    replaceTo('data:text/html,<script>alert(1)</script>');
    expect(pushSpy).not.toHaveBeenCalled();
    expect(histReplaceSpy).not.toHaveBeenCalled();
    expect(assignSpy).not.toHaveBeenCalled();
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(window.location).toBe(origLocation);
  });
});
