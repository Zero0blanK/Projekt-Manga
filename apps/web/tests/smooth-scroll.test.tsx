import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

const nav = vi.hoisted(() => ({ pathname: '/' }));
vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
}));

// A stand-in for Lenis that records what the page asks of it.
const lenis = vi.hoisted(() => ({
  instances: [] as Array<{
    options: Record<string, unknown>;
    scroll: number;
    targetScroll: number;
    animatedScroll: number;
    limit: number;
    isScrolling: false | 'native' | 'smooth';
    stopped: boolean;
    destroyed: boolean;
    resetCalls: number;
    resizeCalls: number;
    scrollToCalls: Array<{ target: number; options?: Record<string, unknown> }>;
  }>,
}));
vi.mock('lenis', () => ({
  default: class {
    options: Record<string, unknown>;
    scroll = 0;
    targetScroll = 0;
    animatedScroll = 0;
    limit = 2000;
    isScrolling: false | 'native' | 'smooth' = false;
    stopped = false;
    destroyed = false;
    resetCalls = 0;
    resizeCalls = 0;
    scrollToCalls: Array<{ target: number; options?: Record<string, unknown> }> = [];
    constructor(options: Record<string, unknown>) {
      this.options = options;
      lenis.instances.push(this as never);
    }
    stop() {
      this.stopped = true;
    }
    start() {
      this.stopped = false;
    }
    reset() {
      this.resetCalls += 1;
      this.isScrolling = false;
      this.scroll = this.targetScroll = this.animatedScroll = window.scrollY;
    }
    resize() {
      this.resizeCalls += 1;
    }
    scrollTo(target: number, options?: Record<string, unknown>) {
      this.scroll = this.targetScroll = this.animatedScroll = target;
      this.scrollToCalls.push({ target, options });
    }
    destroy() {
      this.destroyed = true;
    }
  },
}));

const { SmoothScroll } = await import('@/components/smooth-scroll');
const { SCROLL_LOCK_ATTRIBUTE, keepsNativeScroll } = await import('@/lib/smooth-scroll');
const { resetPageScroll, stopPageScrollInertia } = await import('@/lib/scroll-to-top');

afterEach(() => {
  cleanup();
  nav.pathname = '/';
  lenis.instances.length = 0;
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true, writable: true });
  document.body.removeAttribute(SCROLL_LOCK_ATTRIBUTE);
  document.body.innerHTML = '';
});

const flushMutations = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('smooth page scrolling', () => {
  it('smooths the page wheel with Lenis on-demand autoRaf, leaving touch and nested scroll areas native', () => {
    render(<SmoothScroll />);

    expect(lenis.instances).toHaveLength(1);
    const { options } = lenis.instances[0];
    // No wrapper: Lenis scrolls the window.
    expect(options.wrapper).toBeUndefined();
    expect(options.autoRaf).toBe(true);
    expect(options.syncTouch).toBe(false);
    expect(options.allowNestedScroll).toBe(true);
    expect(options.stopInertiaOnNavigate).toBe(true);
    expect(options.respectReducedMotion).toBe(true);
  });

  it('stops inertia before link navigation and resets/resizes on route change', () => {
    const { rerender } = render(<SmoothScroll />);
    const [instance] = lenis.instances;

    const anchor = document.createElement('a');
    anchor.href = '/manga/42';
    anchor.addEventListener('click', (event) => event.preventDefault());
    document.body.appendChild(anchor);

    anchor.click();
    expect(instance.resetCalls).toBe(1);

    nav.pathname = '/manga/42';
    rerender(<SmoothScroll />);
    expect(instance.resetCalls).toBe(2);
    expect(instance.resizeCalls).toBe(1);
  });

  it('stops inertia on popstate and syncs stale targetScroll before wheel input after Back navigation', () => {
    render(<SmoothScroll />);
    const [instance] = lenis.instances;

    // Simulate returning from Preview while Lenis still holds a stale targetScroll from before.
    instance.isScrolling = 'smooth';
    instance.targetScroll = 1200;
    instance.animatedScroll = 1200;
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(instance.resetCalls).toBe(1);
    expect(instance.isScrolling).toBe(false);

    // Simulate browser/router changing window.scrollY while Lenis is idle without Lenis seeing it.
    Object.defineProperty(window, 'scrollY', { value: 450, configurable: true, writable: true });
    instance.targetScroll = 1200;
    instance.animatedScroll = 1200;
    instance.limit = 300;

    const virtualScroll = instance.options.virtualScroll as () => boolean;
    expect(virtualScroll()).toBe(true);
    expect(instance.targetScroll).toBe(450);
    expect(instance.animatedScroll).toBe(450);
    expect(instance.resizeCalls).toBe(1);
  });

  it('resetPageScroll and stopPageScrollInertia snap Lenis immediately', () => {
    render(<SmoothScroll />);
    const [instance] = lenis.instances;
    instance.scroll = 1200;
    instance.targetScroll = 1200;

    stopPageScrollInertia();
    expect(instance.resetCalls).toBe(1);

    resetPageScroll(0);

    expect(instance.resetCalls).toBeGreaterThanOrEqual(2);
    expect(instance.resizeCalls).toBeGreaterThanOrEqual(1);
    expect(instance.scrollToCalls).toContainEqual({
      target: 0,
      options: { immediate: true, force: true },
    });
  });

  it('cancels pending SPA back-scroll restoration immediately when the user starts scrolling', async () => {
    vi.useFakeTimers();
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    try {
      const { navigateTo } = await import('@/spa/next-shims/navigation');
      window.history.replaceState(null, '', '/');
      Object.defineProperty(window, 'scrollY', { value: 1200, configurable: true, writable: true });

      // Library (y=1200) -> Preview (y=0)
      navigateTo('/manga/42');
      const libraryState = window.history.state;
      expect(libraryState).toBeTruthy();

      // Simulate returning to Library (saved y=1200) via popstate, then user immediately wheels.
      scrollToSpy.mockClear();
      Object.defineProperty(window, 'scrollY', { value: 300, configurable: true, writable: true });
      window.dispatchEvent(new PopStateEvent('popstate', { state: { __pmScrollKey: 'saved' } }));
      window.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      vi.runAllTimers();

      // Because the user scrolled immediately, pending restoration must not yank back.
      expect(scrollToSpy).not.toHaveBeenCalled();
    } finally {
      scrollToSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('pauses while a dialog locks the page, and resumes after', async () => {
    render(<SmoothScroll />);
    const [instance] = lenis.instances;

    document.body.setAttribute(SCROLL_LOCK_ATTRIBUTE, '1');
    await flushMutations();
    expect(instance.stopped).toBe(true);

    document.body.removeAttribute(SCROLL_LOCK_ATTRIBUTE);
    await flushMutations();
    expect(instance.stopped).toBe(false);
  });

  it('is removed when unmounted', () => {
    const { unmount } = render(<SmoothScroll />);
    unmount();
    expect(lenis.instances[0].destroyed).toBe(true);
  });

  it('leaves dialogs, menus and marked areas to scroll themselves', () => {
    document.body.innerHTML = `
      <div role="dialog"><p id="in-dialog"></p></div>
      <div role="menu"><p id="in-menu"></p></div>
      <div data-lenis-prevent><p id="marked"></p></div>
      <main><p id="page"></p></main>`;
    const node = (id: string) => document.getElementById(id) as HTMLElement;

    expect(keepsNativeScroll(node('in-dialog'))).toBe(true);
    expect(keepsNativeScroll(node('in-menu'))).toBe(true);
    expect(keepsNativeScroll(node('marked'))).toBe(true);
    expect(keepsNativeScroll(node('page'))).toBe(false);
  });
});
