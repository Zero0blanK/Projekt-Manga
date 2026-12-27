'use client';

import { useEffect, useLayoutEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import Lenis from 'lenis';
import { SCROLL_LOCK_ATTRIBUTE, keepsNativeScroll } from '@/lib/smooth-scroll';
import { setPageScroller } from '@/lib/scroll-to-top';

/** The same easing as the long-strip reader (components/reader/long-strip-viewer.tsx). */
const SMOOTH_SCROLL_LERP = 0.12;

/**
 * Smooth wheel scrolling for the page itself (the window), on every screen but the reader,
 * which smooths its own strip. Mounted by the app shell while Settings > Appearance >
 * Smooth scrolling is on and Reduce motion is off; the system's reduced-motion preference
 * is honoured by Lenis itself.
 *
 * Lenis wraps the browser's own scroll, so sticky headers, infinite-scroll observers and
 * scroll restoration see ordinary scrolling. Scroll areas inside the page (chapter lists,
 * carousels) still scroll themselves (`allowNestedScroll`), and touch stays native.
 */
export function SmoothScroll() {
  const pathname = usePathname();
  const lenisRef = useRef<Lenis | null>(null);
  const previousPathnameRef = useRef<string | null>(null);

  useEffect(() => {
    let lenis: Lenis | null = null;
    lenis = new Lenis({
      // Lenis's built-in autoRaf is already on-demand (stops scheduling frames once settled)
      // and seeds `this.time = time - 1000/60` on wake so the first wheel frame eases cleanly
      // instead of jumping across the elapsed idle interval.
      autoRaf: true,
      lerp: SMOOTH_SCROLL_LERP,
      syncTouch: false,
      allowNestedScroll: true,
      // A link clicked mid-glide shouldn't carry the glide onto the next page.
      stopInertiaOnNavigate: true,
      respectReducedMotion: true,
      prevent: keepsNativeScroll,
      virtualScroll() {
        // Before Lenis adds wheel delta to `targetScroll`, ensure it matches the real
        // `window.scrollY` whenever it is not mid-glide. Prevents a route change, back/forward
        // restoration, or swallowed native scroll event from snapping the page back to a stale
        // saved scroll position on the first wheel tick.
        if (lenis && lenis.isScrolling !== 'smooth') {
          const actual = window.scrollY;
          if (
            Math.abs((lenis.targetScroll ?? actual) - actual) > 1 ||
            Math.abs((lenis.animatedScroll ?? actual) - actual) > 1
          ) {
            lenis.reset?.();
          }
          if (typeof lenis.limit === 'number' && actual > lenis.limit) {
            lenis.resize?.();
          }
        }
        return true;
      },
    });
    const instance = lenis;
    lenisRef.current = instance;

    // Back to the top and route resets (lib/scroll-to-top.ts) go through Lenis while it runs.
    setPageScroller({
      get scroll() {
        return instance.scroll;
      },
      scrollTo(target, options) {
        instance.scrollTo(target, options);
      },
      reset() {
        instance.reset?.();
      },
      resize() {
        instance.resize?.();
      },
    });

    // React/Next link handlers call history.pushState before the click bubbles to window, so
    // Lenis's bubble-phase stopInertiaOnNavigate check can see the updated pathname and miss
    // the transition. Capture-phase stops any active glide before navigation starts.
    const stopInertiaBeforeLinkNavigation = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey) return;
      const target = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!(target instanceof HTMLAnchorElement)) return;
      try {
        const nextUrl = new URL(target.href, window.location.href);
        if (
          nextUrl.origin === window.location.origin &&
          nextUrl.pathname !== window.location.pathname
        ) {
          instance.reset?.();
        }
      } catch {
        // Ignore malformed hrefs.
      }
    };
    const stopInertiaOnPopState = () => {
      instance.reset?.();
    };
    window.addEventListener('click', stopInertiaBeforeLinkNavigation, true);
    window.addEventListener('popstate', stopInertiaOnPopState, true);

    const body = document.body;
    const followLock = () => {
      if (body.hasAttribute(SCROLL_LOCK_ATTRIBUTE)) instance.stop();
      else instance.start();
    };
    followLock();
    const observer = new MutationObserver(followLock);
    observer.observe(body, { attributes: true, attributeFilter: [SCROLL_LOCK_ATTRIBUTE] });

    return () => {
      window.removeEventListener('click', stopInertiaBeforeLinkNavigation, true);
      window.removeEventListener('popstate', stopInertiaOnPopState, true);
      observer.disconnect();
      setPageScroller(null);
      lenisRef.current = null;
      instance.destroy();
    };
  }, []);

  // Sync Lenis immediately when a client-side route commits, and once more after paint in case
  // browser history restoration or Next.js adjusted `window.scrollY` / layout asynchronously.
  useLayoutEffect(() => {
    if (previousPathnameRef.current === null) {
      previousPathnameRef.current = pathname;
      return;
    }
    if (previousPathnameRef.current === pathname) return;
    previousPathnameRef.current = pathname;
    const lenis = lenisRef.current;
    if (!lenis) return;
    lenis.reset?.();
    lenis.resize?.();
    const frame = requestAnimationFrame(() => {
      const current = lenisRef.current;
      if (!current) return;
      current.resize?.();
      if (current.isScrolling !== 'smooth') {
        current.reset?.();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [pathname]);

  return null;
}
