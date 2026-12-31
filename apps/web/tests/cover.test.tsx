import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { Cover, forgetSeenCoversForTests } from '@/components/cover';

const triggerCacheSync = vi.fn();

vi.mock('@projekt-manga/api-client', () => ({
  triggerCacheSync: (...args: unknown[]) => triggerCacheSync(...args),
}));
vi.mock('@/components/discover/content-privacy', () => ({
  useContentPrivacy: () => [{ blurAdult: false }],
  isAdultSource: () => false,
}));
vi.mock('@/lib/extensions-store', () => ({ useInstalledExtensions: () => ({ installed: [] }) }));
vi.mock('@/lib/library-store', () => ({ useSources: () => ({ sources: [] }) }));

const sourceOf = (name: string) => screen.getByRole('img', { name }).getAttribute('data-src') ?? '';

/**
 * The placeholder rules matter more than they look: a cover that silently renders a
 * broken image, or a generated colour that reads as real art, both make a missing
 * thumbnail impossible to spot in a grid of a hundred titles.
 */
describe('Cover', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    forgetSeenCoversForTests();
    triggerCacheSync.mockReset();
    triggerCacheSync.mockResolvedValue({ updated: false });
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
  });

  it('shows the placeholder when there is no cover URL', () => {
    render(<Cover src={null} alt="No cover" />);

    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('loads directly via <img> with a Mihon-style opacity crossfade and no progress ring or clip wipe', () => {
    render(<Cover src="http://localhost:4000/api/source/image-proxy?url=x" alt="One Piece" />);

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    const img = screen.getByRole('img', { name: 'One Piece' });
    expect(img).toHaveAttribute('src', expect.stringContaining('image-proxy'));
    expect(img.className).toContain('opacity-0');
    expect(img.className).not.toContain('clip-path');
    expect(img.className).not.toContain('cover-paint-reveal');

    fireEvent.load(img);
    expect(img.className).toContain('opacity-100');
    expect(img.className).toContain('transition-opacity');
    expect(img.className).not.toContain('cover-paint-reveal');
  });

  it('retries a failed image automatically with a fresh URL', () => {
    render(<Cover src="http://localhost:4000/api/source/image-proxy?url=gone" alt="Broken" />);
    fireEvent.error(screen.getByRole('img', { name: 'Broken' }));

    act(() => vi.advanceTimersByTime(2_500));
    expect(sourceOf('Broken')).toContain('_pm_retry=');
  });

  it('resets its failed state when the src changes, so a new cover is retried', () => {
    const { rerender } = render(<Cover src="http://localhost:4000/a" alt="First" />);
    fireEvent.error(screen.getByRole('img', { name: 'First' }));
    act(() => vi.advanceTimersByTime(2_500));

    rerender(<Cover src="http://localhost:4000/b" alt="Second" />);

    // Without the reset, one broken URL would poison the slot for every title that
    // later reuses this component instance in a virtualised list.
    expect(sourceOf('Second')).toBe('http://localhost:4000/b');
  });

  it('retries other failed covers when one image from the same source recovers', () => {
    const first =
      'http://localhost:4000/api/source/image-proxy?url=https%3A%2F%2Fimg.example%2Fa.jpg&source_id=mangageko';
    const second =
      'http://localhost:4000/api/source/image-proxy?url=https%3A%2F%2Fimg.example%2Fb.jpg&source_id=mangageko';
    render(
      <>
        <Cover src={first} alt="First" />
        <Cover src={second} alt="Second" />
      </>,
    );
    fireEvent.error(screen.getByRole('img', { name: 'First' }));
    fireEvent.error(screen.getByRole('img', { name: 'Second' }));
    act(() => vi.advanceTimersByTime(2_500));
    const beforeRecovery = sourceOf('Second');
    fireEvent.load(screen.getByRole('img', { name: 'First' }));
    act(() => vi.advanceTimersByTime(1_100));
    expect(sourceOf('Second')).not.toBe(beforeRecovery);
  });

  it('revives a cover that exhausted its retries after another cover recovers', () => {
    const first =
      'http://localhost:4000/api/source/image-proxy?url=https%3A%2F%2Fimg.example%2Fa.jpg&source_id=mangageko';
    const second =
      'http://localhost:4000/api/source/image-proxy?url=https%3A%2F%2Fimg.example%2Fb.jpg&source_id=mangageko';
    render(
      <>
        <Cover src={first} alt="First" />
        <Cover src={second} alt="Second" />
      </>,
    );
    for (let retry = 0; retry < 4; retry += 1) {
      fireEvent.error(screen.getByRole('img', { name: 'Second' }));
      act(() => vi.advanceTimersByTime(21_000));
    }
    fireEvent.error(screen.getByRole('img', { name: 'Second' }));
    expect(screen.queryByRole('img', { name: 'Second' })).not.toBeInTheDocument();

    fireEvent.error(screen.getByRole('img', { name: 'First' }));
    act(() => vi.advanceTimersByTime(2_500));
    fireEvent.load(screen.getByRole('img', { name: 'First' }));
    act(() => vi.advanceTimersByTime(1_100));

    expect(sourceOf('Second')).toContain('_pm_retry=');
  });

  it('shows a cover seen before at once after a refresh without fading again', () => {
    const src = 'http://localhost:4000/api/cache/thumbnail/m1?v=abc';
    const first = render(<Cover src={src} alt="Seen" />);
    fireEvent.load(screen.getByRole('img', { name: 'Seen' }));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    first.unmount();
    // A refresh: the page's memory is gone, the browser's storage is not.
    forgetSeenCoversForTests();

    render(<Cover src={src} alt="Seen" />);
    const img = screen.getByRole('img', { name: 'Seen' });
    expect(img.getAttribute('src')).toContain('/api/cache/thumbnail/m1');
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    fireEvent.load(img);
    expect(img.className).not.toContain('transition-opacity');
    expect(img.className).not.toContain('opacity-0');
  });

  it('forgets a seen cover and retries with crossfade if the cached copy fails', () => {
    window.localStorage.setItem('pm-covers-seen', JSON.stringify(['http://localhost:4000/b']));
    render(<Cover src="http://localhost:4000/b" alt="Gone" />);
    fireEvent.error(screen.getByRole('img', { name: 'Gone' }));
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    const img = screen.getByRole('img', { name: 'Gone' });
    expect(img.getAttribute('data-src')).toContain('_pm_retry=');
    fireEvent.load(img);
    expect(img.className).toContain('transition-opacity');
  });

  it('keeps placeholderSrc visible without ring or fade animation while a full-res cover loads', () => {
    const { container } = render(
      <Cover
        src="http://localhost:4000/api/source/image-proxy?url=full"
        placeholderSrc="http://localhost:4000/api/source/image-proxy?url=thumb"
        alt="Upgraded"
        priority
      />,
    );

    // Seeded browse cover stays painted underneath with no spinner.
    const placeholder = container.querySelector('img[aria-hidden="true"]');
    expect(placeholder).toHaveAttribute(
      'src',
      'http://localhost:4000/api/source/image-proxy?url=thumb',
    );
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();

    const img = screen.getByRole('img', { name: 'Upgraded' });
    fireEvent.load(img);
    expect(img.className).not.toContain('transition-opacity');
    expect(container.querySelector('img[aria-hidden="true"]')).toBeNull();
  });

  it('does not refetch or call triggerCacheSync when a library cover loads normally', () => {
    render(
      <Cover
        src="http://localhost:4000/api/cache/thumbnail/m1?v=hash1"
        mangaId="m1"
        alt="Cached"
      />,
    );
    fireEvent.load(screen.getByRole('img', { name: 'Cached' }));
    expect(triggerCacheSync).not.toHaveBeenCalled();
  });

  it('refetches a failed library cover once via cache sync and swaps to the new version hash', async () => {
    triggerCacheSync.mockResolvedValueOnce({ updated: true, sha256: 'freshhash123' });
    render(
      <Cover
        src="http://localhost:4000/api/cache/thumbnail/m1?v=oldhash"
        mangaId="m1"
        alt="Stale"
      />,
    );

    fireEvent.error(screen.getByRole('img', { name: 'Stale' }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(triggerCacheSync).toHaveBeenCalledTimes(1);
    expect(triggerCacheSync).toHaveBeenCalledWith('m1');
    expect(sourceOf('Stale')).toContain('/api/cache/thumbnail/m1?v=freshhash123');

    // A second failure for the same title does not spam triggerCacheSync again.
    fireEvent.error(screen.getByRole('img', { name: 'Stale' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(triggerCacheSync).toHaveBeenCalledTimes(1);
  });

  it('shows fallback immediately when offline without retrying or syncing, then reloads once online', () => {
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    render(
      <Cover
        src="http://localhost:4000/api/cache/thumbnail/m-offline?v=abc"
        mangaId="m-offline"
        alt="Offline title"
      />,
    );

    fireEvent.error(screen.getByRole('img', { name: 'Offline title' }));
    act(() => vi.advanceTimersByTime(30_000));

    expect(triggerCacheSync).not.toHaveBeenCalled();
    expect(screen.queryByRole('img', { name: 'Offline title' })).not.toBeInTheDocument();

    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    act(() => {
      window.dispatchEvent(new Event('online'));
    });

    expect(screen.getByRole('img', { name: 'Offline title' })).toBeInTheDocument();
  });

  it('waits for IntersectionObserver on uncached library thumbnails while loading versioned covers eagerly', () => {
    const observed = new Set<Element>();
    let callback: IntersectionObserverCallback | null = null;
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '400px';
      readonly thresholds = [0];
      constructor(cb: IntersectionObserverCallback) {
        callback = cb;
      }
      observe(target: Element) {
        observed.add(target);
      }
      unobserve(target: Element) {
        observed.delete(target);
      }
      disconnect() {
        observed.clear();
      }
      takeRecords() {
        return [];
      }
    }
    const orig = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = MockIntersectionObserver;
    try {
      render(
        <>
          <Cover src="http://localhost:4000/api/cache/thumbnail/uncached-1" alt="Uncached" />
          <Cover src="http://localhost:4000/api/cache/thumbnail/cached-1?v=sha1" alt="Cached" />
        </>,
      );

      // Cached cover with ?v= loads immediately; uncached cover waits until scrolled near viewport.
      expect(screen.getByRole('img', { name: 'Cached' })).toBeInTheDocument();
      expect(screen.queryByRole('img', { name: 'Uncached' })).not.toBeInTheDocument();
      expect(observed.size).toBe(1);

      const [uncachedTarget] = [...observed];
      act(() => {
        callback?.(
          [
            {
              isIntersecting: true,
              target: uncachedTarget,
              boundingClientRect: { width: 200 } as DOMRectReadOnly,
            } as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      });
      expect(screen.getByRole('img', { name: 'Uncached' })).toBeInTheDocument();
    } finally {
      globalThis.IntersectionObserver = orig;
    }
  });

  it('caps concurrent triggerCacheSync calls to 2 when multiple visible covers fail at once', async () => {
    const resolvers: Array<() => void> = [];
    triggerCacheSync.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(() => resolve({ updated: true, sha256: 'fresh' }));
        }),
    );

    render(
      <>
        <Cover src="http://localhost:4000/api/cache/thumbnail/m1?v=1" mangaId="m1" alt="C1" />
        <Cover src="http://localhost:4000/api/cache/thumbnail/m2?v=1" mangaId="m2" alt="C2" />
        <Cover src="http://localhost:4000/api/cache/thumbnail/m3?v=1" mangaId="m3" alt="C3" />
        <Cover src="http://localhost:4000/api/cache/thumbnail/m4?v=1" mangaId="m4" alt="C4" />
      </>,
    );

    fireEvent.error(screen.getByRole('img', { name: 'C1' }));
    fireEvent.error(screen.getByRole('img', { name: 'C2' }));
    fireEvent.error(screen.getByRole('img', { name: 'C3' }));
    fireEvent.error(screen.getByRole('img', { name: 'C4' }));

    // Only 2 cache-sync calls are in flight initially so browser connections stay free.
    expect(triggerCacheSync).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolvers.shift()?.();
      await Promise.resolve();
    });
    expect(triggerCacheSync).toHaveBeenCalledTimes(3);

    await act(async () => {
      resolvers.shift()?.();
      await Promise.resolve();
    });
    expect(triggerCacheSync).toHaveBeenCalledTimes(4);
  });
});
