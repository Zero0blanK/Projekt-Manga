'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ImageOff } from 'lucide-react';
import { cn } from '@/lib/utils';
import { coverAtWidth, coverWidthFor } from '@/lib/cover-url';
import { useCoverBlur } from '@/components/discover/cover-privacy-provider';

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

type Progress = number;

const UNSIZED_HALF_BYTES = 48 * 1024;
const unsizedProgress = (received: number) => 0.9 * (received / (received + UNSIZED_HALF_BYTES));

const RING_RADIUS = 16;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function CoverProgress({ progress }: { progress: Progress }) {
  return (
    <div
      role="progressbar"
      aria-label="Loading cover"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(progress * 100)}
      className="absolute inset-0 grid place-items-center animate-in fade-in fill-mode-both delay-150 duration-300"
    >
      <svg
        viewBox="0 0 40 40"
        className="size-1/3 max-h-10 max-w-10 -rotate-90 text-primary"
        aria-hidden
      >
        <circle
          cx="20"
          cy="20"
          r={RING_RADIUS}
          fill="none"
          strokeWidth="4"
          className="stroke-foreground/10"
        />
        <circle
          cx="20"
          cy="20"
          r={RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth="4"
          strokeLinecap="round"
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={RING_CIRCUMFERENCE * (1 - Math.max(progress, 0.02))}
          className="transition-[stroke-dashoffset] duration-200 ease-out"
        />
      </svg>
    </div>
  );
}

function retryStagger(src: string): number {
  let hash = 0;
  for (const character of src) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return hash % 900;
}

/** Streaming cover image with progress ring, retry backoff, and NSFW blur support. */
export function Cover({
  src,
  alt = '',
  className,
  rounded = 'rounded-md',
  priority = false,
  sourceId,
  mangaId,
}: {
  src?: string | null;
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
  const [near, setNear] = useState(priority);
  const [progress, setProgress] = useState<Progress>(0);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [instant, setInstant] = useState(false);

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

  useEffect(() => {
    if (retryTimer.current) clearTimeout(retryTimer.current);
    retryTimer.current = null;
    attempts.current = 0;
    hadError.current = false;
    recoveryUsed.current = false;
    setFailed(false);
    setLoaded(false);
    setImageSrc({ base: src, value: src });
    return () => {
      if (retryTimer.current) clearTimeout(retryTimer.current);
      retryTimer.current = null;
    };
  }, [src]);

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

  const handleLoad = () => {
    if (!src) return;
    if (retryTimer.current) clearTimeout(retryTimer.current);
    retryTimer.current = null;
    const recovered = hadError.current;
    hadError.current = false;
    recoveryUsed.current = false;
    attempts.current = 0;
    setLoaded(true);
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
      setFailed(true);
    } else if (!retryTimer.current) {
      retry(retryDelays[attempts.current] + retryStagger(src));
    }
  };
  // Keep latest handleError in a ref so the streaming fetch effect doesn't restart on render.
  const latestHandleError = useRef(handleError);
  useEffect(() => {
    latestHandleError.current = handleError;
  });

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

  // Stream via fetch + blob URL so we can report download progress for the loading ring.
  const plainSrc = current === src ? src : null;
  useEffect(() => {
    if (!downloadUrl) return;
    if (plainSrc && seen().has(plainSrc)) {
      setInstant(true);
      setObjectUrl(downloadUrl);
      return;
    }
    setInstant(false);
    const controller = new AbortController();
    let created: string | null = null;
    setProgress(0);
    setObjectUrl(null);
    void (async () => {
      try {
        const response = await fetch(downloadUrl, {
          signal: controller.signal,
          credentials: 'include',
        });
        if (!response.ok || !response.body) throw new Error(`Cover answered ${response.status}`);
        const total = Number(response.headers.get('content-length')) || 0;
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let received = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.byteLength;
          setProgress(total ? Math.min(1, received / total) : unsizedProgress(received));
        }
        if (controller.signal.aborted) return;
        setProgress(1);
        const type = response.headers.get('content-type') ?? undefined;
        created = URL.createObjectURL(new Blob(chunks as BlobPart[], { type }));
        setObjectUrl(created);
      } catch {
        if (!controller.signal.aborted) latestHandleError.current();
      }
    })();
    return () => {
      controller.abort();
      if (created) URL.revokeObjectURL(created);
    };
  }, [downloadUrl, plainSrc]);

  const showPlaceholder = !src || failed;

  return (
    <div ref={box} className={cn('relative overflow-hidden bg-muted', rounded, className)}>
      {showPlaceholder ? (
        <div className="grid h-full w-full place-items-center text-muted-foreground/40">
          <ImageOff className="h-1/4 max-h-5 w-auto" />
        </div>
      ) : (
        <>
          {!loaded && !instant && <CoverProgress progress={progress} />}
          {objectUrl && (
            // eslint-disable-next-line @next/next/no-img-element -- the bytes downloaded above
            <img
              src={objectUrl}
              data-src={current ?? undefined}
              alt={blur ? `Adult cover hidden: ${alt}` : alt}
              decoding="async"
              onLoad={handleLoad}
              onError={handleError}
              className={cn(
                'absolute inset-0 h-full w-full object-cover',
                blur && 'blur-xl',
                instant
                  ? !loaded && 'opacity-0'
                  : loaded
                    ? 'opacity-100 transition-opacity duration-200 cover-paint-reveal'
                    : 'opacity-0 [clip-path:inset(0_0_100%_0)] motion-reduce:[clip-path:none]',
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
