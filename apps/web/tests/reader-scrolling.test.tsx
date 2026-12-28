import { act, fireEvent, render } from '@testing-library/react';
import { ApiError } from '@projekt-manga/api-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Manga } from '@/lib/manga-data';
import { LongStripViewer } from '@/components/reader/long-strip-viewer';
import {
  autoScrollPixelsPerSecond,
  resolveScrollSpeed,
  DEFAULT_SCROLL_SPEED,
  SCROLL_SPEED_MAX,
  SCROLL_SPEED_MIN,
  AUTO_SCROLL_PIXELS_PER_SECOND,
} from '@/lib/reader-settings';

vi.mock('@/components/reader/manga-page', () => ({
  MangaPage: ({ pageNumber }: { pageNumber: number }) => <div>Page {pageNumber}</div>,
}));

// Settings > Appearance > Smooth scrolling. Off by default here: most of these tests are
// about the browser's own scrolling; the Lenis ones turn it on.
const scrolling = vi.hoisted(() => ({ behavior: 'auto' as ScrollBehavior }));
vi.mock('@/lib/scroll', () => ({ useScrollBehavior: () => scrolling.behavior }));

// A stand-in for Lenis that records what the strip asks of it.
const lenis = vi.hoisted(() => ({
  instances: [] as Array<{
    options: Record<string, unknown>;
    scrollTo: ReturnType<typeof vi.fn>;
    destroyed: boolean;
    isScrolling: false | 'smooth';
    targetScroll: number;
  }>,
}));
vi.mock('lenis', () => ({
  default: class {
    options: Record<string, unknown>;
    scrollTo = vi.fn();
    resize = vi.fn();
    destroyed = false;
    isScrolling: false | 'smooth' = false;
    targetScroll = 0;
    constructor(options: Record<string, unknown>) {
      this.options = options;
      lenis.instances.push(this as never);
    }
    destroy() {
      this.destroyed = true;
    }
  },
}));

const manga = {
  id: 'm1',
  slug: 'm1',
  title: 'Test manga',
  authors: [],
  artists: [],
  groups: null,
  source: 'fixture',
  chapters: 1,
  latestChapter: '1',
  latestChapterNum: 1,
  updatedAt: '',
  status: 'Ongoing',
  tags: [],
  color: '',
  accent: '',
  synopsis: '',
  rating: null,
  thumbnailUrl: null,
  inLibrary: true,
} satisfies Manga;

function ObserverStub() {
  return class {
    observe() {}
    disconnect() {}
  };
}

type StripProps = {
  startChapter?: number;
  startPage?: number;
  autoAdvance?: boolean;
  getNextChapter?: (chapter: number) => number | null;
  fetchPages?: (chapter: number) => Promise<string[]>;
  onPositionChange?: (chapter: number, page: number, total: number) => void;
  onScrollDirection?: (direction: 'up' | 'down') => void;
  scrollSpeed?: number;
  autoScrollPixelsPerSecond?: number;
  zoom?: number;
};

function stripElement(props: StripProps = {}) {
  return (
    <LongStripViewer
      manga={manga}
      ready
      startChapter={1}
      startPage={1}
      getNextChapter={() => null}
      getChapterTitle={() => 'Chapter 1'}
      getChapterPageCount={() => 3}
      fetchPages={async () => ['a.png', 'b.png', 'c.png']}
      onPositionChange={() => undefined}
      {...props}
    />
  );
}

async function renderStrip(props: StripProps = {}) {
  const result = render(stripElement(props));
  // The viewer fetches its own pages; settling that here keeps the resulting state update
  // inside act rather than surfacing as a warning in every test.
  await act(async () => {});
  const strip = result.container.querySelector('.overflow-y-auto') as HTMLElement;
  expect(strip).toBeTruthy();
  return { ...result, strip };
}

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', ObserverStub());
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  scrolling.behavior = 'auto';
  lenis.instances.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('keeps the resume page through a manual source window and a retry', async () => {
  const openBrowser = vi.fn().mockResolvedValue({ success: false, message: 'Window closed' });
  Object.defineProperty(window, 'desktop', {
    configurable: true,
    value: { source: { openBrowser } },
  });
  try {
    const fetchPages = vi
      .fn<() => Promise<string[]>>()
      .mockRejectedValueOnce(new ApiError('Browser check', 403, 'http', 'CHALLENGE_REQUIRED'))
      .mockResolvedValue(['a.png', 'b.png', 'c.png']);
    const onPositionChange = vi.fn();
    const view = await renderStrip({ startPage: 3, fetchPages, onPositionChange });
    expect(openBrowser).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(view.getByText('Open source window')));
    expect(openBrowser).toHaveBeenCalledWith('fixture', expect.objectContaining({ show: true }));
    expect(fetchPages).toHaveBeenCalledTimes(1);
    expect(onPositionChange).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(view.getByText('Try again')));
    expect(fetchPages).toHaveBeenCalledTimes(2);
    expect(view.queryByText('Try again')).toBeNull();
    const jumps = vi.mocked(Element.prototype.scrollIntoView).mock.contexts;
    expect(jumps.at(-1)).toBe(view.container.querySelector('[data-key="1:3"]'));
  } finally {
    Reflect.deleteProperty(window, 'desktop');
  }
});

describe('scroll speed settings', () => {
  it('accepts a number, clamps it, and defaults to the browser step', () => {
    expect(resolveScrollSpeed(1.75)).toBe(1.75);
    expect(resolveScrollSpeed(99)).toBe(SCROLL_SPEED_MAX);
    expect(resolveScrollSpeed(0)).toBe(SCROLL_SPEED_MIN);
    // 1 is load-bearing, not cosmetic: the viewer uses it to decide not to intercept the
    // wheel at all, which is what preserves trackpad momentum and OS scroll settings.
    expect(resolveScrollSpeed(undefined)).toBe(DEFAULT_SCROLL_SPEED);
    expect(DEFAULT_SCROLL_SPEED).toBe(1);
  });

  it('still understands the Slow/Normal/Fast value it used to be stored as', () => {
    // The setting was once a three-way choice, so older stores may hold a string, and
    // reading that as a number gives NaN.
    expect(resolveScrollSpeed('Slow')).toBe(0.5);
    expect(resolveScrollSpeed('Normal')).toBe(1);
    expect(resolveScrollSpeed('Fast')).toBe(2);
    expect(resolveScrollSpeed('nonsense')).toBe(DEFAULT_SCROLL_SPEED);
  });

  it('clamps the auto-scroll speed to the rates it has, rather than extrapolating', () => {
    expect(autoScrollPixelsPerSecond(1)).toBe(AUTO_SCROLL_PIXELS_PER_SECOND[0]);
    expect(autoScrollPixelsPerSecond(AUTO_SCROLL_PIXELS_PER_SECOND.length)).toBe(
      AUTO_SCROLL_PIXELS_PER_SECOND.at(-1),
    );
    expect(autoScrollPixelsPerSecond(0)).toBe(AUTO_SCROLL_PIXELS_PER_SECOND[0]);
    expect(autoScrollPixelsPerSecond(99)).toBe(AUTO_SCROLL_PIXELS_PER_SECOND.at(-1));
  });
});

describe('long strip wheel handling', () => {
  it('leaves the wheel completely alone at the default speed', async () => {
    const { strip } = await renderStrip({ scrollSpeed: 1 });
    strip.scrollTop = 100;

    const event = new WheelEvent('wheel', { deltaY: 50, cancelable: true, bubbles: true });
    strip.dispatchEvent(event);

    // Not merely "the same distance" — untouched, so the browser's own smooth scrolling
    // and any accessibility setting on top of it still apply.
    expect(event.defaultPrevented).toBe(false);
    expect(strip.scrollTop).toBe(100);
  });

  it('scales the distance when a non-default speed is chosen', async () => {
    const { strip } = await renderStrip({ scrollSpeed: 2 });
    strip.scrollTop = 0;

    const event = new WheelEvent('wheel', { deltaY: 50, cancelable: true, bubbles: true });
    strip.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(strip.scrollTop).toBe(100);
  });

  it('does not hijack pinch-zoom or horizontal gestures', async () => {
    const { strip } = await renderStrip({ scrollSpeed: 2 });
    strip.scrollTop = 0;

    const zoom = new WheelEvent('wheel', {
      deltaY: 50,
      ctrlKey: true,
      cancelable: true,
      bubbles: true,
    });
    strip.dispatchEvent(zoom);
    expect(zoom.defaultPrevented).toBe(false);

    const sideways = new WheelEvent('wheel', {
      deltaX: 80,
      deltaY: 4,
      cancelable: true,
      bubbles: true,
    });
    strip.dispatchEvent(sideways);
    expect(sideways.defaultPrevented).toBe(false);
    expect(strip.scrollTop).toBe(0);
  });
});

describe('hiding the reader chrome while scrolling', () => {
  it('reports down then up, and only once per change of direction', async () => {
    const onScrollDirection = vi.fn();
    const { strip } = await renderStrip({ onScrollDirection });

    strip.scrollTop = 400;
    fireEvent.scroll(strip);
    strip.scrollTop = 800;
    fireEvent.scroll(strip);
    expect(onScrollDirection.mock.calls.map(([d]) => d)).toEqual(['down']);

    strip.scrollTop = 400;
    fireEvent.scroll(strip);
    expect(onScrollDirection.mock.calls.map(([d]) => d)).toEqual(['down', 'up']);
  });

  it('ignores movement too small to be a deliberate direction change', async () => {
    const onScrollDirection = vi.fn();
    const { strip } = await renderStrip({ onScrollDirection });

    // A trackpad emits a stream of tiny deltas; reacting to each one makes the header
    // flicker rather than get out of the way.
    for (const top of [4, 9, 13, 18]) {
      strip.scrollTop = top;
      fireEvent.scroll(strip);
    }

    expect(onScrollDirection).not.toHaveBeenCalled();
  });

  it('never hides while still at the top of the chapter', async () => {
    const onScrollDirection = vi.fn();
    const { strip } = await renderStrip({ onScrollDirection });

    // Nudging down from the very top must not take the controls away: there is nothing
    // above to scroll back to in order to bring them back.
    strip.scrollTop = 20;
    fireEvent.scroll(strip);

    expect(onScrollDirection).not.toHaveBeenCalledWith('down');
  });
});

/** Drives rAF by hand so elapsed time is exact rather than whatever the machine managed. */
function frameDriver() {
  let now = 0;
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  return {
    frames,
    /** Runs every frame queued so far, `ms` later. */
    advance(ms: number) {
      now += ms;
      const pending = frames.splice(0, frames.length);
      act(() => pending.forEach((frame) => frame(now)));
    },
  };
}

describe('scrolls the reader did not ask for', () => {
  it('does not report a direction when zooming reflows the strip', async () => {
    const onScrollDirection = vi.fn();
    const { strip, rerender } = await renderStrip({ onScrollDirection, zoom: 1 });
    strip.scrollTop = 600;
    fireEvent.scroll(strip);
    onScrollDirection.mockClear();

    // Zoom rescales scrollTop to keep the same art in view. That is the app moving the
    // page, and must not be read as a scroll down, or pressing zoom in the header would
    // hide the header that was just clicked.
    rerender(stripElement({ onScrollDirection, zoom: 2 }));
    fireEvent.scroll(strip);

    expect(onScrollDirection).not.toHaveBeenCalled();
  });

  it('does not report a direction while auto-scrolling', async () => {
    const driver = frameDriver();
    const onScrollDirection = vi.fn();
    const { strip } = await renderStrip({
      onScrollDirection,
      autoScrollPixelsPerSecond: 200,
    });
    strip.scrollTop = 600;
    fireEvent.scroll(strip);
    onScrollDirection.mockClear();

    driver.advance(0);
    driver.advance(200);
    fireEvent.scroll(strip);

    // Hands-free scrolling must not take the controls away — least of all the speed
    // slider that is sitting in them.
    expect(onScrollDirection).not.toHaveBeenCalled();
  });
});

describe('hands-free auto-scroll', () => {
  it('advances the strip over time at the configured rate', async () => {
    const driver = frameDriver();
    const { strip } = await renderStrip({ autoScrollPixelsPerSecond: 100 });
    expect(driver.frames.length).toBeGreaterThan(0);
    strip.scrollTop = 0;

    // The first frame only establishes the clock; the next moves by the elapsed time.
    driver.advance(0);
    driver.advance(200);

    expect(strip.scrollTop).toBe(20);
  });

  it('accumulates sub-pixel movement instead of stalling at the slowest speed', async () => {
    const driver = frameDriver();
    // 24px/s over a 16ms frame is 0.38px, and scrollTop only takes whole pixels — without
    // carrying the remainder between frames the slowest setting would never move at all.
    const { strip } = await renderStrip({ autoScrollPixelsPerSecond: 24 });
    expect(driver.frames.length).toBeGreaterThan(0);
    strip.scrollTop = 0;

    driver.advance(0);
    for (let i = 0; i < 10; i++) driver.advance(16);

    expect(strip.scrollTop).toBeGreaterThan(0);
  });

  it('does not lurch down the page after the tab was in the background', async () => {
    const driver = frameDriver();
    const { strip } = await renderStrip({ autoScrollPixelsPerSecond: 100 });
    expect(driver.frames.length).toBeGreaterThan(0);
    strip.scrollTop = 0;

    driver.advance(0);
    // Thirty seconds of no frames would be 3000px of catch-up without the clamp.
    driver.advance(30_000);

    expect(strip.scrollTop).toBe(25);
  });

  it('leaves the strip alone when it is not running', async () => {
    const driver = frameDriver();
    const { strip } = await renderStrip({ autoScrollPixelsPerSecond: 0 });
    strip.scrollTop = 0;

    // Other effects in the viewer use rAF too, so this drives whatever is queued and
    // checks the position rather than counting frames.
    driver.advance(0);
    driver.advance(1000);

    expect(strip.scrollTop).toBe(0);
  });
});

describe('smooth scrolling (Lenis)', () => {
  it('drives the strip with the chosen wheel speed, instead of the jump-per-notch handler', async () => {
    scrolling.behavior = 'smooth';
    const { strip } = await renderStrip({ scrollSpeed: 2 });

    expect(lenis.instances).toHaveLength(1);
    const [instance] = lenis.instances;
    expect(instance.options.wrapper).toBe(strip);
    expect(instance.options.content).toBe(strip.firstElementChild);
    expect(instance.options.wheelMultiplier).toBe(2);
    expect(instance.options.syncTouch).toBe(false);
    expect(instance.options.respectReducedMotion).toBe(true);

    const event = new WheelEvent('wheel', { deltaY: 50, cancelable: true, bubbles: true });
    strip.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it('is not used, and goes away, when smooth scrolling is off', async () => {
    scrolling.behavior = 'smooth';
    const { rerender } = await renderStrip();
    const [instance] = lenis.instances;

    scrolling.behavior = 'auto';
    rerender(stripElement());

    expect(instance.destroyed).toBe(true);
    expect(lenis.instances).toHaveLength(1);
  });

  it('glides a screen at a time from where the last press was heading', async () => {
    scrolling.behavior = 'smooth';
    const { strip } = await renderStrip();
    Object.defineProperty(strip, 'clientHeight', { value: 1000 });
    const [instance] = lenis.instances;
    instance.targetScroll = 900;

    fireEvent.keyDown(window, { key: 'PageDown' });

    expect(instance.scrollTo).toHaveBeenLastCalledWith(1800);
  });

  it('moves hands-free through Lenis at once, and waits while the reader is wheeling', async () => {
    scrolling.behavior = 'smooth';
    const driver = frameDriver();
    await renderStrip({ autoScrollPixelsPerSecond: 100 });
    const [instance] = lenis.instances;

    driver.advance(0);
    driver.advance(200);
    expect(instance.scrollTo).toHaveBeenLastCalledWith(20, { immediate: true, force: true });

    instance.scrollTo.mockClear();
    instance.isScrolling = 'smooth';
    driver.advance(200);
    expect(instance.scrollTo).not.toHaveBeenCalled();
  });
});

describe('seamless chapter loading and scroll stability', () => {
  it('disables CSS scroll anchoring so newly loaded chapters cannot yank scrollTop to the bottom', async () => {
    const { strip } = await renderStrip();
    expect(strip.className).toContain('[overflow-anchor:none]');
  });

  it('appends at most one chapter ahead and refuses to skip chapters while the next chapter is loading or unread', async () => {
    const observerCallbacks: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
    const observedRoots: Array<Element | Document | null | undefined> = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        callback: (entries: Array<{ isIntersecting: boolean }>) => void;
        constructor(
          cb: (entries: Array<{ isIntersecting: boolean }>) => void,
          options?: IntersectionObserverInit,
        ) {
          this.callback = cb;
          observerCallbacks.push(cb);
          observedRoots.push(options?.root);
        }
        observe() {
          // Simulate a sentinel that is continuously intersecting the scroll viewport.
          this.callback([{ isIntersecting: true }]);
        }
        disconnect() {}
      },
    );

    let resolveCh2!: (urls: string[]) => void;
    const ch2Pending = new Promise<string[]>((resolve) => {
      resolveCh2 = resolve;
    });
    const fetchPages = vi.fn((ch: number) => {
      if (ch === 1) return Promise.resolve(['1a.png', '1b.png']);
      if (ch === 2) return ch2Pending;
      return Promise.resolve([`${ch}a.png`, `${ch}b.png`]);
    });

    const { strip, container } = await renderStrip({
      autoAdvance: true,
      getNextChapter: (ch) => (ch < 5 ? ch + 1 : null),
      fetchPages,
    });

    // Observer is rooted to the scroll container itself.
    expect(observedRoots[0]).toBe(strip);
    // Chapter 1 loaded -> Chapter 2 appended and currently loading (compact spinner, no phantom pages).
    expect(fetchPages).toHaveBeenCalledWith(1);
    expect(fetchPages).toHaveBeenCalledWith(2);
    expect(fetchPages).not.toHaveBeenCalledWith(3);
    expect(container.querySelector('[data-key="2:1"]')).toBeNull();

    // Even once Chapter 2 finishes loading, Chapter 3 must NOT be chain-appended while the
    // reader is still on Chapter 1.
    await act(async () => {
      resolveCh2(['2a.png', '2b.png']);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-key="2:1"]')).toBeTruthy();
    expect(fetchPages).not.toHaveBeenCalledWith(3);
  });

  it('never jumps scroll position when the parent echoes back a position the strip just reported', async () => {
    const driver = frameDriver();
    const onPositionChange = vi.fn();
    const { strip, container, rerender } = await renderStrip({
      startChapter: 1,
      startPage: 1,
      onPositionChange,
    });

    const page1 = container.querySelector('[data-key="1:1"]') as HTMLElement;
    const page2 = container.querySelector('[data-key="1:2"]') as HTMLElement;
    const page3 = container.querySelector('[data-key="1:3"]') as HTMLElement;
    vi.spyOn(strip, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 800,
      left: 0,
      right: 600,
      width: 600,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    Object.defineProperty(strip, 'clientHeight', { value: 800 });
    vi.spyOn(page1, 'getBoundingClientRect').mockReturnValue({
      top: -900,
      bottom: -100,
      left: 0,
      right: 600,
      width: 600,
      height: 800,
      x: 0,
      y: -900,
      toJSON: () => ({}),
    });
    vi.spyOn(page2, 'getBoundingClientRect').mockReturnValue({
      top: -100,
      bottom: 700,
      left: 0,
      right: 600,
      width: 600,
      height: 800,
      x: 0,
      y: -100,
      toJSON: () => ({}),
    });
    vi.spyOn(page3, 'getBoundingClientRect').mockReturnValue({
      top: 700,
      bottom: 1500,
      left: 0,
      right: 600,
      width: 600,
      height: 800,
      x: 0,
      y: 700,
      toJSON: () => ({}),
    });

    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    fireEvent.scroll(strip);
    driver.advance(16);
    expect(onPositionChange).toHaveBeenCalledWith(1, 2, 3);

    // Even if page 2 subsequently scrolls out of view before React commits the parent's state,
    // echoing startPage={2} back must not call scrollIntoView.
    vi.spyOn(page2, 'getBoundingClientRect').mockReturnValue({
      top: -1200,
      bottom: -400,
      left: 0,
      right: 600,
      width: 600,
      height: 800,
      x: 0,
      y: -1200,
      toJSON: () => ({}),
    });
    rerender(stripElement({ startChapter: 1, startPage: 2, onPositionChange }));
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });
});
