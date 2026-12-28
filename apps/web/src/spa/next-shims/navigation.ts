import { useMemo, useSyncExternalStore } from 'react';
import { queryClient } from '@/lib/query-client';
import { resetPageScroll, stopPageScrollInertia } from '@/lib/scroll-to-top';

export const desktopRouteQueryKey = ['desktop-route'] as const;

type Listener = () => void;
const listeners = new Set<Listener>();
let currentParams: Record<string, string> = {};

const MAX_SCROLL_ENTRIES = 100;
const scrollPositions = new Map<string, number>();
let nextScrollKeyId = 1;
let cancelPendingRestore: (() => void) | null = null;

function createScrollKey(): string {
  return `pm-${Date.now().toString(36)}-${nextScrollKeyId++}`;
}

function readScrollKey(state: unknown): string | null {
  if (typeof state === 'object' && state !== null && '__pmScrollKey' in state) {
    const key = (state as { __pmScrollKey?: unknown }).__pmScrollKey;
    return typeof key === 'string' && key ? key : null;
  }
  return null;
}

function withScrollKey(state: unknown, key: string): Record<string, unknown> {
  if (typeof state === 'object' && state !== null && !Array.isArray(state)) {
    return { ...(state as Record<string, unknown>), __pmScrollKey: key };
  }
  return { __pmScrollKey: key };
}

function rememberScrollPosition(key: string, y: number): void {
  scrollPositions.delete(key);
  scrollPositions.set(key, Math.max(0, y));
  if (scrollPositions.size > MAX_SCROLL_ENTRIES) {
    const oldest = scrollPositions.keys().next().value;
    if (oldest !== undefined) scrollPositions.delete(oldest);
  }
}

function saveCurrentScrollPosition(): void {
  if (typeof window === 'undefined') return;
  let key = readScrollKey(window.history.state);
  if (!key) {
    key = createScrollKey();
    try {
      window.history.replaceState(withScrollKey(window.history.state, key), '');
    } catch {
      return;
    }
  }
  rememberScrollPosition(key, window.scrollY);
}

function clearPendingRestore(): void {
  cancelPendingRestore?.();
  cancelPendingRestore = null;
}

/**
 * Restore a history entry's scroll position once after React commits, cancelling immediately
 * if the user begins scrolling so restoration can never yank the viewport back mid-scroll.
 */
function scheduleScrollRestore(targetY: number): void {
  clearPendingRestore();
  if (typeof window === 'undefined') return;
  let cancelled = false;
  let firstFrame = 0;
  let secondFrame = 0;

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    if (firstFrame) cancelAnimationFrame(firstFrame);
    if (secondFrame) cancelAnimationFrame(secondFrame);
    window.removeEventListener('wheel', cancel, true);
    window.removeEventListener('touchstart', cancel, true);
    window.removeEventListener('pointerdown', cancel, true);
    if (cancelPendingRestore === cancel) cancelPendingRestore = null;
  };
  cancelPendingRestore = cancel;

  window.addEventListener('wheel', cancel, { capture: true, passive: true, once: true });
  window.addEventListener('touchstart', cancel, { capture: true, passive: true, once: true });
  window.addEventListener('pointerdown', cancel, { capture: true, passive: true, once: true });

  firstFrame = requestAnimationFrame(() => {
    if (cancelled) return;
    resetPageScroll(targetY);
    secondFrame = requestAnimationFrame(() => {
      if (cancelled) return;
      if (Math.abs(window.scrollY - targetY) > 1) {
        resetPageScroll(targetY);
      }
      cancel();
    });
  });
}

function emit(): void {
  for (const listener of listeners) listener();
}

function handlePopState(event: PopStateEvent): void {
  clearPendingRestore();
  stopPageScrollInertia();
  const key = readScrollKey(event.state ?? window.history.state);
  const savedY = key ? (scrollPositions.get(key) ?? 0) : 0;
  emit();
  scheduleScrollRestore(savedY);
}

let popstateBound = false;
function ensurePopstate(): void {
  if (popstateBound || typeof window === 'undefined') return;
  popstateBound = true;
  // Disable native deferred scroll restoration: Lenis prevents default on wheel events, which
  // prevents Chromium from noticing user scroll and causes deferred native restoration to yank
  // the viewport back to the old scrollY after the user has already started scrolling.
  try {
    window.history.scrollRestoration = 'manual';
  } catch {
    // Ignore read-only scrollRestoration environments.
  }
  window.addEventListener('popstate', handlePopState);
  window.addEventListener('hashchange', emit);
}

function subscribe(listener: Listener): () => void {
  ensurePopstate();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getLocationSnapshot(): string {
  if (typeof window === 'undefined') return '/';
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

export function setActiveRouteParams(params: Record<string, string>): void {
  currentParams = params;
}

export function navigateTo(href: string, options?: { scroll?: boolean }): void {
  changeLocation(href, 'push', options);
}

export function replaceTo(href: string, options?: { scroll?: boolean }): void {
  changeLocation(href, 'replace', options);
}

function changeLocation(href: string, mode: 'push' | 'replace', options?: { scroll?: boolean }) {
  if (typeof window === 'undefined') return;
  ensurePopstate();
  clearPendingRestore();
  let target: URL;
  try {
    target = new URL(href, window.location.href);
  } catch {
    return;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return;
  }
  if (target.origin !== window.location.origin) {
    if (mode === 'replace') window.location.replace(target.href);
    else window.location.assign(target.href);
    return;
  }
  const samePage =
    target.pathname === window.location.pathname && target.search === window.location.search;
  const next = `${target.pathname}${target.search}${target.hash}`;
  if (next !== getLocationSnapshot()) {
    if (mode === 'replace') {
      const currentKey = readScrollKey(window.history.state) ?? createScrollKey();
      window.history.replaceState(withScrollKey(window.history.state, currentKey), '', next);
    } else {
      saveCurrentScrollPosition();
      const nextKey = createScrollKey();
      window.history.pushState(withScrollKey(null, nextKey), '', next);
    }
    emit();
  }
  if (options?.scroll !== false) {
    if (samePage && target.hash) {
      const fragment = target.hash.slice(1);
      try {
        const anchor =
          document.getElementById(fragment) ??
          document.getElementById(decodeURIComponent(fragment));
        anchor?.scrollIntoView();
      } catch {
        // An invalid escape is not a valid fragment ID.
      }
    } else {
      resetPageScroll(0);
    }
  }
}

export function useLocationString(): string {
  return useSyncExternalStore(subscribe, getLocationSnapshot, () => '/');
}

export function usePathname(): string {
  const loc = useLocationString();
  return useMemo(() => {
    const q = loc.indexOf('?');
    const h = loc.indexOf('#');
    const cut = q === -1 ? h : h === -1 ? q : Math.min(q, h);
    return cut === -1 ? loc : loc.slice(0, cut);
  }, [loc]);
}

export function useSearchParams(): URLSearchParams {
  const loc = useLocationString();
  return useMemo(() => {
    const beforeHash = loc.split('#', 1)[0];
    const q = beforeHash.indexOf('?');
    return new URLSearchParams(q === -1 ? '' : beforeHash.slice(q));
  }, [loc]);
}

export function useParams<T extends Record<string, string> = Record<string, string>>(): T {
  useLocationString();
  return currentParams as T;
}

export function useRouter() {
  return useMemo(
    () => ({
      push: (href: string, options?: { scroll?: boolean }) => navigateTo(href, options),
      replace: (href: string, options?: { scroll?: boolean }) => replaceTo(href, options),
      back: () => {
        if (typeof window !== 'undefined') {
          clearPendingRestore();
          stopPageScrollInertia();
          window.history.back();
        }
      },
      forward: () => {
        if (typeof window !== 'undefined') {
          clearPendingRestore();
          stopPageScrollInertia();
          window.history.forward();
        }
      },
      refresh: () => void queryClient.invalidateQueries({ queryKey: desktopRouteQueryKey }),
      prefetch: () => undefined,
    }),
    [],
  );
}

export function redirect(url: string): never {
  replaceTo(url);
  throw new Error(`__PM_REDIRECT__:${url}`);
}

export function notFound(): never {
  throw new Error('__PM_NOT_FOUND__');
}
