'use client';

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { triggerCacheSync } from '@projekt-manga/api-client';
import { ImageOff } from 'lucide-react';
import { cn } from '@/lib/utils';
import { coverAtWidth, coverWidthFor } from '@/lib/cover-url';
import { useCoverBlur } from '@/components/discover/cover-privacy-provider';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const retryDelays = [1_500, 4_000, 9_000, 20_000];

const SEEN_COVERS_KEY = 'pm-covers-seen';
const SEEN_COVERS_LIMIT = 3000;
let seenCovers: Set<string> | null = null;
let saveSeenTimer: ReturnType<typeof setTimeout> | null = null;

function seen(): Set<string> {
  if (seenCovers) return seenCovers;
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(SEEN_COVERS_KEY) ?? '[]');
    seenCovers = new Set(Array.isArray(stored) ? stored.filter((v) => typeof v === 'string') : []);
  } catch {
    seenCovers = new Set();
  }
  return seenCovers;
}

function saveSeenSoon() {
  if (saveSeenTimer) return;
  saveSeenTimer = setTimeout(() => {
    saveSeenTimer = null;
    try {
      window.localStorage.setItem(SEEN_COVERS_KEY, JSON.stringify([...seen()]));
    } catch {
      // Storage full or blocked: covers simply load as new next time.
    }
  }, 1000);
}

function rememberCover(src: string) {
  const covers = seen();
  covers.delete(src);
  covers.add(src);
  while (covers.size > SEEN_COVERS_LIMIT) covers.delete(covers.values().next().value!);
  saveSeenSoon();
}

function forgetCover(src: string) {
  if (seen().delete(src)) saveSeenSoon();
}

const REFRESHED_COVERS_LIMIT = 500;
const MAX_CONCURRENT_COVER_REFRESHES = 2;
const refreshedLibraryCovers = new Set<string>();
const pendingLibraryRefreshes = new Map<string, Promise<string | null>>();
let activeCoverRefreshes = 0;
const coverRefreshQueue: Array<() => void> = [];

function scheduleCoverRefresh<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      activeCoverRefreshes += 1;
      void task()
        .then(resolve, reject)
        .finally(() => {
          activeCoverRefreshes -= 1;
          const next = coverRefreshQueue.shift();
          next?.();
        });
    };
    if (activeCoverRefreshes < MAX_CONCURRENT_COVER_REFRESHES) run();
    else coverRefreshQueue.push(run);
  });
}

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function cachedThumbnailMangaId(url: string): string | null {
  try {
    const pathname = new URL(url, 'http://localhost').pathname;
    const marker = '/api/cache/thumbnail/';
    const idx = pathname.indexOf(marker);
    if (idx === -1) return null;
    const raw = pathname.slice(idx + marker.length).split('/')[0];
    if (!raw) return null;
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function withVersionParam(baseUrl: string, version: string): string {
  try {
    const isAbsolute = /^https?:\/\//i.test(baseUrl);
    const parsed = new URL(baseUrl, 'http://localhost');
    parsed.searchParams.set('v', version);
    parsed.searchParams.delete('_pm_retry');
    return isAbsolute ? parsed.toString() : `${parsed.pathname}${parsed.search}`;
  } catch {
    return `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}v=${encodeURIComponent(version)}`;
  }
}

function refreshLibraryCoverOnce(mangaId: string): Promise<string | null> | null {
  if (refreshedLibraryCovers.has(mangaId)) return null;
  refreshedLibraryCovers.add(mangaId);
  while (refreshedLibraryCovers.size > REFRESHED_COVERS_LIMIT) {
    refreshedLibraryCovers.delete(refreshedLibraryCovers.values().next().value!);
  }
  const promise = scheduleCoverRefresh(() =>
    triggerCacheSync(mangaId)
      .then((res) => {
        if (res?.sha256) return res.sha256;
        if (res?.updated || res?.cached) return `refreshed-${Date.now()}`;
        return null;
      })
      .catch(() => null),
  ).finally(() => {
    pendingLibraryRefreshes.delete(mangaId);
  });
  pendingLibraryRefreshes.set(mangaId, promise);
  return promise;
}

export function forgetSeenCoversForTests() {
  seenCovers = null;
  if (saveSeenTimer) clearTimeout(saveSeenTimer);
  saveSeenTimer = null;
  refreshedLibraryCovers.clear();
  pendingLibraryRefreshes.clear();
  activeCoverRefreshes = 0;
  coverRefreshQueue.length = 0;
}
const recoveryListeners = new Map<string, Set<() => void>>();

// Single shared IntersectionObserver for all Cover instances (re-created only if the global
// IntersectionObserver constructor changes, e.g. under test mocks).
type NearCallback = (width: number) => void;
let sharedObserver: IntersectionObserver | null = null;
let sharedObserverCtor: typeof IntersectionObserver | null = null;
const nearCallbacks = new WeakMap<Element, NearCallback>();

function observeCoverNear(element: Element, onNear: NearCallback): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    onNear(200);
    return () => {};
  }
  if (!sharedObserver || sharedObserverCtor !== IntersectionObserver) {
    sharedObserver?.disconnect();
    sharedObserverCtor = IntersectionObserver;
    sharedObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const cb = nearCallbacks.get(entry.target);
          nearCallbacks.delete(entry.target);
          sharedObserver?.unobserve(entry.target);
          cb?.(Math.round(entry.boundingClientRect?.width || 200));
        }
      },
      { rootMargin: '400px' },
    );
  }
  nearCallbacks.set(element, onNear);
  sharedObserver.observe(element);
  return () => {
    nearCallbacks.delete(element);
    sharedObserver?.unobserve(element);
  };
}

function recoveryGroup(src: string): string | null {
  try {
    const proxy = new URL(src, 'http://localhost');
    if (!proxy.pathname.endsWith('/api/source/image-proxy')) return null;
    const target = proxy.searchParams.get('url');
    if (!target) return null;
    return `${proxy.searchParams.get('source_id') ?? ''}:${new URL(target).host}`;
  } catch {
    return null;
  }
}

function sizedForBox(src: string, cssWidth: number): string {
  // Priority covers may render on the server where window is undefined.
  const ratio = typeof window === 'undefined' ? 1 : window.devicePixelRatio;
  return coverAtWidth(src, coverWidthFor(cssWidth, ratio));
}

function isCachedThumbnailVersioned(url: string): boolean {
  try {
    const parsed = new URL(url, 'http://localhost');
    const isLocal =
      parsed.pathname.includes('/api/cache/thumbnail/') ||
      parsed.pathname.includes('/api/cache/history-thumbnail/');
    return isLocal && Boolean(parsed.searchParams.get('v'));
  } catch {
    return false;
  }
}

function retryStagger(src: string): number {
  let hash = 0;
  for (const character of src) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return hash % 900;
}

/** Cover image with direct streaming decode, smooth crossfade, retry backoff, and NSFW blur. */
export const Cover = memo(function Cover({
  src,
  placeholderSrc,
  alt = '',
  className,
  rounded = 'rounded-md',
  priority = false,
  sourceId,
  mangaId,
}: {
  src?: string | null;
  /** Already-painted cover URL (e.g. browse card thumbnail) kept visible underneath while `src` loads. */
  placeholderSrc?: string | null;
  alt?: string;
  className?: string;
  rounded?: string;
  priority?: boolean;
  sourceId?: string;
  mangaId?: string;
}) {
  const blur = useCoverBlur(sourceId, mangaId);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [imageSrc, setImageSrc] = useState({ base: src, value: src });
  const attempts = useRef(0);
  const hadError = useRef(false);
  const recoveryUsed = useRef(false);
  const [waitingForOnline, setWaitingForOnline] = useState(false);
  const mountedRef = useRef(true);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [near, setNear] = useState(
    () => priority || Boolean(src && isCachedThumbnailVersioned(src)),
  );
  // Default to 240px so coverWidthFor resolves to w=400 on 1x/2x screens — matching
  // measured grid cards and cover-cache.ts (KEEP_WIDTH = 400) for 100% HTTP cache hits across launches.
  const [boxWidth, setBoxWidth] = useState(240);
  const [instant, setInstant] = useState(() => Boolean(src && isCachedThumbnailVersioned(src)));
  // Keeps the last successfully painted URL visible underneath when the same title's `src` upgrades in place.
  const titleKey = `${sourceId ?? ''}:${mangaId ?? ''}`;
  const [retainedUrl, setRetainedUrl] = useState<string | null>(null);
  const [suppressRevealForSrc, setSuppressRevealForSrc] = useState(false);
  const lastPaintedUrl = useRef<string | null>(null);
  const lastPaintedTitle = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const retry = useCallback(
    (delay: number, resetAttempts = false) => {
      if (!src) return;
      if (retryTimer.current) clearTimeout(retryTimer.current);
      if (resetAttempts) attempts.current = 0;
      retryTimer.current = setTimeout(() => {
        retryTimer.current = null;
        attempts.current += 1;
        setFailed(false);
        setLoaded(false);
        // A new proxy URL also gives Next's optimizer a new cache key after a 429/502.
        setImageSrc({
          base: src,
          value: `${src}${src.includes('?') ? '&' : '?'}_pm_retry=${Date.now()}-${attempts.current}`,
        });
      }, delay);
    },
    [src],
  );

  useIsomorphicLayoutEffect(() => {
    if (retryTimer.current) clearTimeout(retryTimer.current);
    retryTimer.current = null;
    attempts.current = 0;
    hadError.current = false;
    recoveryUsed.current = false;
    setWaitingForOnline(false);
    setFailed(false);
    setLoaded(false);
    const sameTitle = Boolean(src) && lastPaintedTitle.current === titleKey;
    if (!sameTitle) {
      lastPaintedUrl.current = null;
      lastPaintedTitle.current = null;
    }
    const nextRetained = sameTitle ? lastPaintedUrl.current : null;
    setRetainedUrl(nextRetained);
    setSuppressRevealForSrc(
      Boolean(nextRetained) || Boolean(placeholderSrc && placeholderSrc !== src),
    );
    if (src && (seen().has(src) || isCachedThumbnailVersioned(src))) {
      setNear(true);
      setInstant(true);
    }
    setImageSrc({ base: src, value: src });
    return () => {
      if (retryTimer.current) clearTimeout(retryTimer.current);
      retryTimer.current = null;
    };
  }, [src, placeholderSrc, titleKey]);

  useEffect(() => {
    if (!src) return;
    const group = recoveryGroup(src);
    if (!group) return;
    const listeners = recoveryListeners.get(group) ?? new Set<() => void>();
    const onRecovery = () => {
      if (!hadError.current || recoveryUsed.current) return;
      recoveryUsed.current = true;
      retry(150 + retryStagger(src), true);
    };
    listeners.add(onRecovery);
    recoveryListeners.set(group, listeners);
    return () => {
      listeners.delete(onRecovery);
      if (listeners.size === 0) recoveryListeners.delete(group);
    };
  }, [src, retry]);

  const current = src ? (imageSrc.base === src ? (imageSrc.value ?? src) : src) : null;

  useEffect(() => {
    if (near) return;
    const element = box.current;
    if (!element) {
      setNear(true);
      return;
    }
    return observeCoverNear(element, (measuredWidth) => {
      if (measuredWidth > 0) setBoxWidth(measuredWidth);
      setNear(true);
    });
  }, [near]);

  const downloadUrl = current && near && !failed ? sizedForBox(current, boxWidth) : null;

  const handleLoad = () => {
    if (!src) return;
    if (retryTimer.current) clearTimeout(retryTimer.current);
    retryTimer.current = null;
    const recovered = hadError.current;
    hadError.current = false;
    recoveryUsed.current = false;
    attempts.current = 0;
    setLoaded(true);
    if (downloadUrl) {
      lastPaintedUrl.current = downloadUrl;
      lastPaintedTitle.current = titleKey;
    }
    setRetainedUrl(null);
    // Only the plain address is cached as is; a retry's carries a one-off query.
    if (current === src) rememberCover(src);
    if (recovered) {
      const group = recoveryGroup(src);
      if (group) for (const listener of recoveryListeners.get(group) ?? []) listener();
    }
  };

  useEffect(() => {
    if (!waitingForOnline || !src || typeof window === 'undefined') return;
    const onOnline = () => {
      setWaitingForOnline(false);
      attempts.current = 0;
      setFailed(false);
      setLoaded(false);
      setImageSrc({ base: src, value: src });
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [waitingForOnline, src]);

  const handleError = () => {
    if (!src) return;
    hadError.current = true;
    setLoaded(false);
    forgetCover(src);

    // Offline: stop immediately and show fallback without cache-busting retries or sync calls.
    // Once the device reconnects, the `online` listener above retries cleanly once.
    if (isOffline()) {
      if (retryTimer.current) clearTimeout(retryTimer.current);
      retryTimer.current = null;
      lastPaintedUrl.current = null;
      lastPaintedTitle.current = null;
      setRetainedUrl(null);
      setWaitingForOnline(true);
      setFailed(true);
      return;
    }

    // Online library cover failure: ask the server once to refresh a broken/expired cover
    // from the source and persist it to disk so future opens (including offline) work.
    const cachedId = cachedThumbnailMangaId(src);
    const libraryMangaId = cachedId ? (mangaId ?? cachedId) : null;
    if (libraryMangaId) {
      const refreshPromise = refreshLibraryCoverOnce(libraryMangaId);
      if (refreshPromise) {
        const failedSrc = src;
        void refreshPromise.then((newVersion) => {
          if (!mountedRef.current) return;
          if (newVersion) {
            attempts.current = 0;
            setFailed(false);
            setLoaded(false);
            setImageSrc({ base: failedSrc, value: withVersionParam(failedSrc, newVersion) });
          } else if (attempts.current >= retryDelays.length) {
            lastPaintedUrl.current = null;
            lastPaintedTitle.current = null;
            setRetainedUrl(null);
            setFailed(true);
          } else if (!retryTimer.current) {
            retry(retryDelays[attempts.current] + retryStagger(failedSrc));
          }
        });
        return;
      }
    }

    if (attempts.current >= retryDelays.length) {
      lastPaintedUrl.current = null;
      lastPaintedTitle.current = null;
      setRetainedUrl(null);
      setFailed(true);
    } else if (!retryTimer.current) {
      retry(retryDelays[attempts.current] + retryStagger(src));
    }
  };

  const plainSrc = current === src ? src : null;
  const fallbackCoverUrl =
    !loaded && !failed
      ? (retainedUrl ?? (placeholderSrc && placeholderSrc !== src ? placeholderSrc : null))
      : null;

  // Latch whether this cover was already known before it loads so `rememberCover(src)` in
  // `onLoad` does not flip `instant` to true mid-render and cancel the crossfade transition.
  useIsomorphicLayoutEffect(() => {
    if (!downloadUrl) {
      setInstant(false);
      return;
    }
    const alreadyKnown = Boolean(
      (plainSrc && seen().has(plainSrc)) || isCachedThumbnailVersioned(downloadUrl),
    );
    setInstant(alreadyKnown);
    const node = imgRef.current;
    if (node && node.complete && node.naturalWidth > 0) {
      setInstant(true);
      setLoaded(true);
    }
  }, [downloadUrl, plainSrc]);

  const showPlaceholder = !src || failed;
  const suppressReveal = instant || suppressRevealForSrc || Boolean(fallbackCoverUrl);
  const showLoadingPlate = !showPlaceholder && !loaded && !instant && !fallbackCoverUrl;

  return (
    <div ref={box} className={cn('relative overflow-hidden bg-muted/80', rounded, className)}>
      {showPlaceholder ? (
        <div className="grid h-full w-full place-items-center text-muted-foreground/40">
          <ImageOff className="h-1/4 max-h-5 w-auto" />
        </div>
      ) : (
        <>
          {showLoadingPlate && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 overflow-hidden bg-surface/65"
            >
              <span className="absolute left-2 top-2 h-2.5 w-2.5 border-l border-t border-foreground/15" />
              <span className="absolute bottom-2 right-2 h-2.5 w-2.5 border-b border-r border-foreground/15" />
              <span className="pm-cover-gloss absolute inset-y-0 left-0 w-1/2" />
            </div>
          )}
          {fallbackCoverUrl && (
            // eslint-disable-next-line @next/next/no-img-element -- keeps seeded/previous cover painted while higher-res src loads
            <img
              src={fallbackCoverUrl}
              alt=""
              aria-hidden="true"
              className={cn('absolute inset-0 h-full w-full object-cover', blur && 'blur-xl')}
            />
          )}
          {downloadUrl && (
            // eslint-disable-next-line @next/next/no-img-element -- streams directly from the image proxy or local thumbnail cache
            <img
              ref={imgRef}
              src={downloadUrl}
              data-src={current ?? undefined}
              alt={blur ? `Adult cover hidden: ${alt}` : alt}
              loading={priority ? 'eager' : 'lazy'}
              fetchPriority={priority ? 'high' : undefined}
              decoding={priority && instant ? 'sync' : 'async'}
              onLoad={handleLoad}
              onError={handleError}
              className={cn(
                'absolute inset-0 h-full w-full object-cover',
                blur && 'blur-xl',
                suppressReveal
                  ? !loaded && !instant && 'opacity-0'
                  : loaded
                    ? 'opacity-100 transition-opacity duration-200 ease-out motion-reduce:transition-none'
                    : 'opacity-0',
              )}
            />
          )}
        </>
      )}
      {blur && (
        <span className="absolute inset-0 z-10 grid place-items-center bg-background/40 text-xs font-semibold">
          Adult cover blurred
        </span>
      )}
    </div>
  );
});
