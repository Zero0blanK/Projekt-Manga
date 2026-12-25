import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { useSetting } from '@/lib/app-store';
import { usePageColorFilter } from '@/lib/reader-settings';
import {
  FULL_VIEW,
  READER_CROP_BORDERS,
  colorFilterStyle,
  halfOf,
  isFullView,
  measureContentBounds,
  type ViewRect,
} from '@/lib/page-image';
import { cn } from '@/lib/utils';
import { measurePanels } from '@/lib/panel-detect';
import {
  READER_ENHANCE,
  enhancedPageUrl,
  releaseEnhancedPageUrl,
  retainEnhancedPageUrl,
  shouldEnhance,
} from '@/lib/enhance';
import {
  READER_AUTO_TRANSLATE,
  READER_TRANSLATE_TARGET,
  autoTranslatePage,
  bindPage,
  fitFontSize,
  translateTargetFor,
  usePageTranslation,
} from '@/lib/page-translation';
import { FittedText } from '@/components/reader/fitted-text';
import type { Manga } from '@/lib/manga-data';

type BoxSize = { width: number; height: number };
const resizeCallbacks = new WeakMap<Element, (box: BoxSize) => void>();
let sharedResizeObserver: ResizeObserver | null = null;
let sharedResizeCtor: typeof ResizeObserver | null = null;

function observeElementResize(element: Element, callback: (box: BoxSize) => void): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {};
  if (!sharedResizeObserver || sharedResizeCtor !== ResizeObserver) {
    sharedResizeCtor = ResizeObserver;
    sharedResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        resizeCallbacks.get(entry.target)?.({
          width: entry.contentRect.width,
          height: entry.contentRect.height,
        });
      }
    });
  }
  resizeCallbacks.set(element, callback);
  sharedResizeObserver.observe(element);
  return () => {
    resizeCallbacks.delete(element);
    sharedResizeObserver?.unobserve(element);
  };
}

const PAGE_RING_RADIUS = 22;
const PAGE_RING_CIRCUMFERENCE = 2 * Math.PI * PAGE_RING_RADIUS;
const PAGE_UNSIZED_HALF_BYTES = 128 * 1024;
const pageUnsizedProgress = (received: number) =>
  0.9 * (received / (received + PAGE_UNSIZED_HALF_BYTES));

function isAppImageEndpoint(url: string): boolean {
  try {
    const { pathname } = new URL(url, 'http://localhost');
    return pathname.includes('/api/source/image-proxy') || pathname.includes('/api/downloads/');
  } catch {
    return false;
  }
}

function shouldStreamPage(url: string): boolean {
  if (url.startsWith('blob:') || url.startsWith('data:')) return false;
  return url.startsWith('http://') || url.startsWith('https://') || isAppImageEndpoint(url);
}

class HttpStatusError extends Error {
  status: number;
  constructor(status: number) {
    super(`Page answered ${status}`);
    this.status = status;
  }
}

function PageLoadingRing({
  progress,
  determinate,
  hasBytes,
  pageNumber,
  seamless,
}: {
  progress: number;
  determinate: boolean;
  hasBytes: boolean;
  pageNumber: number;
  seamless: boolean;
}) {
  const pct = Math.round(Math.max(0, Math.min(1, progress)) * 100);
  const spinning = !determinate && !hasBytes;
  const arcFraction = spinning ? 0.25 : Math.max(progress, 0.03);
  return (
    <div
      role="progressbar"
      aria-label={`Loading page ${pageNumber}`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={determinate || hasBytes ? pct : undefined}
      className={cn(
        'absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-white/[0.03] select-none',
        !seamless && 'rounded-lg',
      )}
    >
      <div className="relative grid size-14 place-items-center">
        <svg
          viewBox="0 0 56 56"
          className={cn(
            'size-14 text-primary',
            spinning ? 'animate-spin motion-reduce:animate-none' : '-rotate-90',
          )}
          aria-hidden="true"
        >
          <circle
            cx="28"
            cy="28"
            r={PAGE_RING_RADIUS}
            fill="none"
            strokeWidth="3.5"
            className="stroke-white/15"
          />
          <circle
            cx="28"
            cy="28"
            r={PAGE_RING_RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth="3.5"
            strokeLinecap="round"
            strokeDasharray={PAGE_RING_CIRCUMFERENCE}
            strokeDashoffset={PAGE_RING_CIRCUMFERENCE * (1 - arcFraction)}
            className={
              spinning ? undefined : 'transition-[stroke-dashoffset] duration-150 ease-out'
            }
          />
        </svg>
        {determinate && (
          <span className="absolute text-[11px] font-semibold tabular-nums text-white/90">
            {pct}%
          </span>
        )}
      </div>
      <span className="text-xs font-medium tabular-nums text-white/50">Page {pageNumber}</span>
    </div>
  );
}

export function MangaPage({
  manga,
  pageNumber,
  totalPages,
  imageUrl,
  className,
  /** Which dimension `className` constrains, so the other can size to the real image's
   * aspect ratio instead of being locked into a portrait guess — real pages range from
   * tall single pages to wide double-page spreads. "fixed" means className sets both. */
  fit = 'height',
  seamless = false,
  half,
  rotate = false,
  focus,
  panelsRtl,
  onPanels,
  cropAxis = 'both',
  onNaturalSize,
  onReady,
  translationScope,
}: {
  manga: Manga;
  pageNumber: number;
  totalPages: number;
  /** Real page image URL (already routed through the server's image proxy), when known. */
  imageUrl?: string;
  className?: string;
  fit?: 'width' | 'height' | 'fixed';
  /** Webtoon-style: no rounded corners or border, so adjacent pages butt together. */
  seamless?: boolean;
  /** Show only this half of the image: one side of a split double page. */
  half?: 'left' | 'right';
  /** Turn the page a quarter clockwise: a double page shown upright on a tall screen. */
  rotate?: boolean;
  /** Which margins "Crop borders" may remove. The long strip keeps top and bottom, which
   * are the gaps between panels. */
  cropAxis?: 'both' | 'horizontal';
  /** Guided view: show only this panel (fractions of the page) instead of the page. */
  focus?: ViewRect | null;
  /** Guided view: find the page's panels once it loads, in this reading direction. */
  panelsRtl?: boolean;
  onPanels?: (panels: ViewRect[]) => void;
  /** The image's real size once it loads, for spotting double pages. */
  onNaturalSize?: (width: number, height: number) => void;
  onReady?: () => void;
  /** The chapter this page belongs to, for its saved translation (page-translation.ts). */
  translationScope?: string;
}) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const streamable = Boolean(imageUrl && shouldStreamPage(imageUrl));
  const [near, setNear] = useState(!seamless);
  const [streamedUrl, setStreamedUrl] = useState<string | null>(null);
  const [streamFallback, setStreamFallback] = useState(false);
  const [progress, setProgress] = useState(0);
  const [determinate, setDeterminate] = useState(false);
  const [hasBytes, setHasBytes] = useState(false);
  const colorFilter = usePageColorFilter();
  const cropBorders = useSetting(READER_CROP_BORDERS, false) as boolean;
  const enhance = useSetting(READER_ENHANCE, false) as boolean;
  // The enhanced copy of a low-resolution page, once made (lib/enhance.ts).
  const [enhancedSrc, setEnhancedSrc] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const leasedEnhancedRef = useRef<string | null>(null);
  const setLeasedEnhancedSrc = (next: string | null) => {
    const prev = leasedEnhancedRef.current;
    if (prev === next) return;
    if (next) retainEnhancedPageUrl(next);
    if (prev) releaseEnhancedPageUrl(prev);
    leasedEnhancedRef.current = next;
    setEnhancedSrc(next);
  };
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (leasedEnhancedRef.current) {
        releaseEnhancedPageUrl(leasedEnhancedRef.current);
        leasedEnhancedRef.current = null;
      }
    };
  }, []);
  const pageKey = useRef('');
  pageKey.current = `${manga.id}:${pageNumber}:${imageUrl}`;
  // Reading pixels needs a CORS-approved image. Should the server not allow this origin,
  // the image is loaded again the ordinary way and shown uncropped instead of failing.
  const [corsRefused, setCorsRefused] = useState(false);
  // Guided view reads pixels too, to find panels.
  const readPixels = (cropBorders || !!onPanels || enhance) && !corsRefused && fit !== 'fixed';
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [content, setContent] = useState<ViewRect>(FULL_VIEW);
  const translation = usePageTranslation(imageUrl);
  const autoTranslate = useSetting(READER_AUTO_TRANSLATE, false) === true;
  const translateInto = useSetting(READER_TRANSLATE_TARGET, 'English') as string;
  // A saved translation shows again on opening the chapter, translated by hand or not.
  useEffect(() => {
    if (translationScope && imageUrl)
      void bindPage(
        imageUrl,
        { scope: translationScope, page: pageNumber },
        translateTargetFor(translateInto),
      );
  }, [translationScope, imageUrl, pageNumber, translateInto]);
  // Settings › Reader › Translate pages automatically: as soon as the page has loaded.
  useEffect(() => {
    if (autoTranslate && natural && imageUrl)
      autoTranslatePage(imageUrl, translateTargetFor(translateInto));
  }, [autoTranslate, natural, imageUrl, translateInto]);

  useEffect(() => {
    setLoaded(false);
    setFailed(false);
    setAttempt(0);
    setCorsRefused(false);
    setNatural(null);
    setContent(FULL_VIEW);
    setLeasedEnhancedSrc(null);
    setStreamedUrl(null);
    setStreamFallback(false);
    setProgress(0);
    setDeterminate(false);
    setHasBytes(false);
  }, [manga.id, pageNumber, imageUrl]);
  useEffect(() => {
    if (!enhance) setLeasedEnhancedSrc(null);
  }, [enhance]);
  // The page's box, for fitting a cropped page inside it (see `stage` below).
  const wrapper = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    const element = wrapper.current;
    if (!element) return;
    return observeElementResize(element, setBox);
  }, [imageUrl]);

  useEffect(() => {
    if (!seamless || !streamable) {
      setNear(true);
      return;
    }
    if (near) return;
    const element = wrapper.current;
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
      { rootMargin: '900px 0px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [seamless, streamable, near, imageUrl]);

  // Stream network/proxied reader pages to drive the Mihon-style byte-progress ring, then
  // hand the decoded same-origin blob URL to <img> so pixel ops (crop/panels/enhance) work cleanly.
  useEffect(() => {
    if (!imageUrl || !streamable || streamFallback || !near) return;
    const controller = new AbortController();
    let created: string | null = null;
    setStreamedUrl(null);
    setProgress(0);
    setDeterminate(false);
    setHasBytes(false);
    const fetchUrl =
      attempt > 0
        ? `${imageUrl}${imageUrl.includes('?') ? '&' : '?'}_pm_retry=${Date.now()}-${attempt}`
        : imageUrl;
    void (async () => {
      try {
        const response = await fetch(fetchUrl, {
          signal: controller.signal,
          credentials: 'include',
        });
        if (!response.ok) throw new HttpStatusError(response.status);
        let blob: Blob;
        if (response.body) {
          const total = Number(response.headers.get('content-length')) || 0;
          if (!controller.signal.aborted) setDeterminate(total > 0);
          const reader = response.body.getReader();
          const chunks: Uint8Array[] = [];
          let received = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            received += value.byteLength;
            if (!controller.signal.aborted) {
              setHasBytes(true);
              setProgress(
                total > 0 ? Math.min(1, received / total) : pageUnsizedProgress(received),
              );
            }
          }
          if (controller.signal.aborted) return;
          const type = response.headers.get('content-type') ?? undefined;
          blob = new Blob(chunks as BlobPart[], { type });
        } else {
          blob = await response.blob();
        }
        if (controller.signal.aborted) return;
        setProgress(1);
        created = URL.createObjectURL(blob);
        setStreamedUrl(created);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (!(err instanceof HttpStatusError) && !isAppImageEndpoint(imageUrl)) {
          setStreamFallback(true);
          return;
        }
        setFailed(true);
        setLoaded(false);
      }
    })();
    return () => {
      controller.abort();
      if (created) URL.revokeObjectURL(created);
    };
  }, [imageUrl, streamable, streamFallback, near, attempt]);

  if (!imageUrl) {
    return (
      <Skeleton className={cn('aspect-2/3 bg-white/10', !seamless && 'rounded-lg', className)} />
    );
  }

  // A turned page isn't cropped or halved: it is shown whole, on its side.
  const turned = rotate && natural && fit !== 'fixed';
  const view =
    natural && fit !== 'fixed' && !turned
      ? (focus ?? (half ? halfOf(content, half) : content))
      : FULL_VIEW;
  const viewed = !isFullView(view) && natural;
  // A cropped or halved page: the wrapper takes the visible part's shape and clips, and
  // the image is scaled and shifted so only that part shows through.
  // Turned: the box takes the turned page's (portrait) shape, and the image, sized to the
  // box's height, is centred and rotated into it.
  const wrapperStyle: CSSProperties | undefined = turned
    ? { aspectRatio: `${natural.height} / ${natural.width}` }
    : viewed
      ? { aspectRatio: `${view.w * natural.width} / ${view.h * natural.height}` }
      : undefined;
  const imgStyle: CSSProperties = {
    filter: colorFilterStyle(colorFilter),
    ...(turned && {
      position: 'absolute',
      left: '50%',
      top: '50%',
      width: `${(natural.width / natural.height) * 100}%`,
      height: 'auto',
      maxWidth: 'none',
      maxHeight: 'none',
      transform: 'translate(-50%, -50%) rotate(90deg)',
    }),
    ...(viewed && {
      position: 'absolute',
      width: `${100 / view.w}%`,
      height: `${100 / view.h}%`,
      maxWidth: 'none',
      maxHeight: 'none',
      left: `${(-view.x / view.w) * 100}%`,
      top: `${(-view.y / view.h) * 100}%`,
    }),
  };

  // A cropped or halved page is drawn in a stage of the visible part's own shape, fitted
  // inside the box the layout gives the page: a spread or a fixed-height layout sets both
  // sides of that box, and scaling the image to it would stretch the page.
  let stage: CSSProperties = { display: 'contents' };
  if (viewed) {
    const shape = (view.w * natural.width) / (view.h * natural.height);
    const width = box ? Math.min(box.width, box.height * shape) : 0;
    const height = box ? width / shape : 0;
    stage =
      box && width > 0 && height > 0
        ? {
            position: 'absolute',
            overflow: 'hidden',
            width,
            height,
            left: (box.width - width) / 2,
            top: (box.height - height) / 2,
          }
        : { position: 'absolute', inset: 0, overflow: 'hidden' };
  }

  const imgSizeClass =
    fit === 'fixed'
      ? 'h-full w-full'
      : fit === 'width'
        ? 'w-full h-auto max-h-full'
        : 'h-full w-auto max-w-full';

  return (
    <div
      className={cn(
        'relative overflow-hidden',
        // Until the real image loads (and we know its actual aspect ratio), hold a
        // guessed portrait box so layout doesn't collapse to zero size; once loaded,
        // drop it so the box reflows to the image's real shape instead of letterboxing.
        !loaded && 'aspect-2/3',
        // Borders are skipped in seamless mode: adjacent borders would draw a visible line
        // between pages. The bordered, rounded card look is for the spaced modes.
        seamless ? '' : 'rounded-lg border border-white/5',
        className,
      )}
      ref={wrapper}
      style={wrapperStyle}
      data-page={pageNumber}
      data-image-url={imageUrl}
      data-enhanced={enhancedSrc ? 'true' : undefined}
      data-translated={translation?.status === 'done' && translation.shown ? 'true' : undefined}
    >
      {!loaded && !failed && (
        <PageLoadingRing
          progress={progress}
          determinate={determinate}
          hasBytes={hasBytes}
          pageNumber={pageNumber}
          seamless={seamless}
        />
      )}
      {failed && (
        <div
          role="alert"
          className="absolute inset-0 z-10 grid place-content-center gap-3 bg-black/90 p-4 text-center text-sm text-white"
        >
          <p>Page {pageNumber} could not load.</p>
          <button
            type="button"
            className="rounded border border-white/30 px-4 py-2"
            onClick={() => {
              setFailed(false);
              setLoaded(false);
              setStreamFallback(false);
              setProgress(0);
              setDeterminate(false);
              setHasBytes(false);
              setAttempt((value) => value + 1);
            }}
          >
            Retry page {pageNumber}
          </button>
        </div>
      )}
      <div style={stage} data-page-stage>
        {(() => {
          const resolvedSrc =
            enhancedSrc ?? (streamable && !streamFallback ? streamedUrl : imageUrl);
          if (!resolvedSrc) return null;
          const isBlobSrc = resolvedSrc.startsWith('blob:');
          return (
            /* eslint-disable-next-line @next/next/no-img-element -- arbitrary external hosts via the server's image proxy */
            <img
              key={`${attempt}:${readPixels}`}
              src={resolvedSrc}
              crossOrigin={readPixels && !isBlobSrc ? 'use-credentials' : undefined}
              alt={`${manga.title} — page ${pageNumber} of ${totalPages}`}
              onLoad={(event) => {
                const img = event.currentTarget;
                setNatural({ width: img.naturalWidth, height: img.naturalHeight });
                onNaturalSize?.(img.naturalWidth, img.naturalHeight);
                setContent(
                  readPixels && cropBorders
                    ? measureContentBounds(img, cropAxis === 'horizontal')
                    : FULL_VIEW,
                );
                if (onPanels) onPanels(readPixels ? measurePanels(img, panelsRtl ?? true) : []);
                // A page smaller than it's shown gets the enhanced copy once it's ready; the
                // copy's own load lands here too, and is left alone.
                if (
                  enhance &&
                  readPixels &&
                  !enhancedSrc &&
                  shouldEnhance(
                    img.naturalWidth,
                    img.naturalHeight,
                    wrapper.current?.getBoundingClientRect().width ?? 0,
                    window.devicePixelRatio || 1,
                  )
                ) {
                  const key = pageKey.current;
                  void enhancedPageUrl(img).then((url) => {
                    if (url && mountedRef.current && pageKey.current === key) {
                      setLeasedEnhancedSrc(url);
                    }
                  });
                }
                setLoaded(true);
                setFailed(false);
                onReady?.();
              }}
              onError={() => {
                if (readPixels && !isBlobSrc) {
                  setCorsRefused(true);
                  return;
                }
                setFailed(true);
                setLoaded(false);
              }}
              loading={seamless ? 'lazy' : 'eager'}
              className={cn(
                viewed || turned ? '' : imgSizeClass,
                'object-contain',
                loaded
                  ? 'opacity-100 transition-opacity duration-150 ease-out motion-reduce:transition-none'
                  : 'opacity-0',
              )}
              style={imgStyle}
            />
          );
        })()}
        {/* Translate page: each translation over the text it replaces, in page fractions
          mapped through the visible part. A turned page shows the original. */}
        {translation?.status === 'done' && translation.shown && natural && !turned && (
          <div
            className="pointer-events-none absolute inset-0"
            style={{ containerType: 'inline-size' }}
            aria-label={`Translation of page ${pageNumber}`}
          >
            {translation.regions.map((region, index) => (
              <FittedText
                key={index}
                text={region.text}
                lang={translation.target}
                // Never larger than the estimate, and never above dialogue size (about 3% of
                // the page's width): the fit then shrinks it into the bubble.
                maxSize={Math.min(
                  3,
                  fitFontSize(
                    region.text,
                    region.w / view.w,
                    region.h / view.h,
                    (view.h * natural.height) / (view.w * natural.width),
                  ) * 100,
                )}
                style={{
                  left: `${((region.x - view.x) / view.w) * 100}%`,
                  top: `${((region.y - view.y) / view.h) * 100}%`,
                  width: `${(region.w / view.w) * 100}%`,
                  height: `${(region.h / view.h) * 100}%`,
                }}
              />
            ))}
          </div>
        )}
      </div>
      {translation?.status === 'working' && (
        <div
          role="status"
          className="absolute top-2 left-1/2 z-10 -translate-x-1/2 rounded-full bg-black/80 px-3 py-1 text-xs text-white"
        >
          Translating page {pageNumber}…
        </div>
      )}
    </div>
  );
}
