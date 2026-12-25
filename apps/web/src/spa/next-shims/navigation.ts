import { useMemo, useSyncExternalStore } from 'react';
import { queryClient } from '@/lib/query-client';

export const desktopRouteQueryKey = ['desktop-route'] as const;

type Listener = () => void;
const listeners = new Set<Listener>();
let currentParams: Record<string, string> = {};

function emit(): void {
  for (const listener of listeners) listener();
}

let popstateBound = false;
function ensurePopstate(): void {
  if (popstateBound || typeof window === 'undefined') return;
  popstateBound = true;
  window.addEventListener('popstate', emit);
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
    if (mode === 'replace') window.history.replaceState(null, '', next);
    else window.history.pushState(null, '', next);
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
      window.scrollTo(0, 0);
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
        if (typeof window !== 'undefined') window.history.back();
      },
      forward: () => {
        if (typeof window !== 'undefined') window.history.forward();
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
