'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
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

export function forgetSeenCoversForTests() {
  seenCovers = null;
  if (saveSeenTimer) clearTimeout(saveSeenTimer);
  saveSeenTimer = null;
}
const recoveryListeners = new Map<string, Set<() => void>>();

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

function isLocalCachedThumbnail(url: string): boolean {
  try {
    return new URL(url, 'http://localhost').pathname.includes('/api/cache/thumbnail/');
  } catch {
    return false;
  }
}

function retryStagger(src: string): number {
  let hash = 0;
  for (const character of src) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return hash % 900;
}

/** Mihon-style cover image with direct streaming decode, smooth crossfade, retry backoff, and NSFW blur. */
export function Cover({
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
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [near, setNear] = useState(priority);
  const [instant, setInstant] = useState(false);
  // Keeps the last successfully painted URL visible underneath when the same title's `src` upgrades in place.
  const titleKey = `${sourceId ?? ''}:${mangaId ?? ''}`;
  const [retainedUrl, setRetainedUrl] = useState<string | null>(null);
  const [suppressRevealForSrc, setSuppressRevealForSrc] = useState(false);
  const lastPaintedUrl = useRef<string | null>(null);
  const lastPaintedTitle = useRef<string | null>(null);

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
    if (!element || typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNear(true);
          observer.disconnect();
        }
      },
      { rootMargin: '400px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [near]);

  const downloadUrl =
    current && near && !failed ? sizedForBox(current, box.current?.clientWidth || 200) : null;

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

  const handleError = () => {
    if (!src) return;
    hadError.current = true;
    setLoaded(false);
    forgetCover(src);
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
      (plainSrc && seen().has(plainSrc)) || isLocalCachedThumbnail(downloadUrl),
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

  return (
    <div ref={box} className={cn('relative overflow-hidden bg-muted', rounded, className)}>
      {showPlaceholder ? (
        <div className="grid h-full w-full place-items-center text-muted-foreground/40">
          <ImageOff className="h-1/4 max-h-5 w-auto" />
        </div>
      ) : (
        <>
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
              decoding="async"
              onLoad={handleLoad}
              onError={handleError}
              className={cn(
                'absolute inset-0 h-full w-full object-cover',
                blur && 'blur-xl',
                suppressReveal
                  ? !loaded && 'opacity-0'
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
}
