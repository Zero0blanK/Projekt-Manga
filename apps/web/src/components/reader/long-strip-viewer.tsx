import { useLatest } from '@/lib/use-latest';
import { isChallengeRequired } from '@/lib/source-browser';
import { ManualSourceCheck } from './manual-source-check';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Lenis from 'lenis';
import { MangaPage } from '@/components/reader/manga-page';
import type { Manga } from '@/lib/manga-data';
import { READING_LINE, pageAtLine } from '@/lib/long-strip-position';
import { useScrollBehavior } from '@/lib/scroll';
import { useReaderInput } from '@/components/reader/use-reader-input';

type ChapterPages = {
  status: 'loading' | 'loaded' | 'error';
  urls: string[];
  needsCheck?: boolean;
};

const DIRECTION_THRESHOLD_PX = 24;
// Scroll events fire asynchronously after scrollTop assignment, so ignore them for this window.
const PROGRAMMATIC_SCROLL_WINDOW_MS = 150;
const SMOOTH_SCROLL_LERP = 0.12;
/** Keep chapters within ±2 of the active chapter mounted; collapse far-off ones to height-preserving placeholders. */
const CHAPTER_WINDOW_RADIUS = 2;

/** Continuous vertical webtoon/long-strip viewer that auto-appends subsequent chapters. */
export function LongStripViewer({
  manga,
  ready,
  startChapter,
  startPage,
  getNextChapter,
  getChapterLabel = (chapter) => `Chapter ${chapter}`,
  getChapterTitle,
  getChapterPageCount,
  fetchPages,
  onPositionChange,
  zoom = 1,
  pageGap = 0,
  autoAdvance = false,
  onPageReady,
  completionActions,
  getChapterIdentity,
  getTranslationScope,
  releaseVersion,
  onScrollDirection,
  onVisiblePageUrl,
  scrollSpeed = 1,
  autoScrollPixelsPerSecond = 0,
}: {
  manga: Manga;
  ready: boolean;
  startChapter: number;
  startPage: number;
  getNextChapter: (chapter: number) => number | null;
  getChapterTitle: (chapter: number) => string;
  getChapterLabel?: (chapter: number) => string;
  getChapterPageCount: (chapter: number) => number;
  fetchPages: (chapter: number) => Promise<string[]>;
  onPositionChange: (chapter: number, page: number, total: number) => void;
  zoom?: number;
  pageGap?: number;
  autoAdvance?: boolean;
  onPageReady?: (chapter: number, page: number) => void;
  completionActions?: React.ReactNode;
  getChapterIdentity?: (chapter: number) => string;
  /** Each chapter, for saved page translations. */
  getTranslationScope?: (chapter: number) => string | undefined;
  releaseVersion?: string | null;
  onScrollDirection?: (direction: 'up' | 'down') => void;
  onVisiblePageUrl?: (url: string | undefined) => void;
  scrollSpeed?: number;
  autoScrollPixelsPerSecond?: number;
}) {
  const [loadedChapters, setLoadedChapters] = useState<number[]>([startChapter]);
  const [activeChapter, setActiveChapter] = useState<number>(startChapter);
  const [pagesByChapter, setPagesByChapter] = useState<Record<number, ChapterPages>>({});
  const [retryToken, setRetryToken] = useState(0);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const pageEls = useRef(new Map<string, HTMLDivElement>());
  const chapterEls = useRef(new Map<number, HTMLDivElement>());
  const chapterHeights = useRef(new Map<number, number>());
  const programmaticUntil = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const lenisRef = useRef<Lenis | null>(null);
  const scrollBehavior = useScrollBehavior();
  const smoothScroll = scrollBehavior === 'smooth';
  const prevZoomRef = useRef(zoom);

  useEffect(() => {
    const wrapper = scrollRef.current;
    const content = contentRef.current;
    if (!smoothScroll || !wrapper || !content) return;
    const lenis = new Lenis({
      wrapper,
      content,
      autoRaf: true,
      lerp: SMOOTH_SCROLL_LERP,
      wheelMultiplier: scrollSpeed,
      syncTouch: false,
      respectReducedMotion: true,
    });
    lenisRef.current = lenis;
    return () => {
      lenis.destroy();
      lenisRef.current = null;
    };
  }, [smoothScroll, scrollSpeed]);

  const jumpTo = (target: number | HTMLElement) => {
    const el = scrollRef.current;
    const lenis = lenisRef.current;
    if (lenis) {
      lenis.resize();
      lenis.scrollTo(target, { immediate: true, force: true });
    } else if (typeof target === 'number') {
      if (el) el.scrollTop = target;
    } else {
      target.scrollIntoView({ block: 'start' });
    }
  };
  const jumpToRef = useLatest(jumpTo);
  const fetchedIdentities = useRef(new Map<number, string>());
  const identityRef = useLatest(getChapterIdentity);
  const pagesRef = useLatest(pagesByChapter);
  const fetchPagesRef = useLatest(fetchPages);
  const nextChapterRef = useLatest(getNextChapter);

  useEffect(() => {
    if (!ready) return;
    for (const chapterNum of loadedChapters) {
      const identity = identityRef.current?.(chapterNum) ?? String(chapterNum);
      if (pagesRef.current[chapterNum] && fetchedIdentities.current.get(chapterNum) === identity)
        continue;
      fetchedIdentities.current.set(chapterNum, identity);
      setPagesByChapter((prev) => ({ ...prev, [chapterNum]: { status: 'loading', urls: [] } }));
      fetchPagesRef
        .current(chapterNum)
        .then((urls) => {
          if ((identityRef.current?.(chapterNum) ?? String(chapterNum)) !== identity) return;
          setPagesByChapter((prev) => ({
            ...prev,
            [chapterNum]: { status: urls.length > 0 ? 'loaded' : 'error', urls },
          }));
        })
        .catch((error: unknown) => {
          if ((identityRef.current?.(chapterNum) ?? String(chapterNum)) !== identity) return;
          setPagesByChapter((prev) => ({
            ...prev,
            [chapterNum]: { status: 'error', urls: [], needsCheck: isChallengeRequired(error) },
          }));
        });
    }
  }, [loadedChapters, ready, retryToken, releaseVersion, identityRef, pagesRef, fetchPagesRef]);

  // Rescale scrollTop and cached virtualized chapter heights with zoom so the reading position stays anchored.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const prevZoom = prevZoomRef.current;
    if (el && prevZoom !== zoom) {
      const ratio = zoom / prevZoom;
      for (const [chapterNum, height] of chapterHeights.current) {
        chapterHeights.current.set(chapterNum, height * ratio);
      }
      programmaticUntil.current = performance.now() + PROGRAMMATIC_SCROLL_WINDOW_MS;
      jumpToRef.current(el.scrollTop * ratio);
    }
    prevZoomRef.current = zoom;
  }, [zoom, jumpToRef]);

  const startPageRef = useLatest(startPage);

  // Only reset when jumping to a chapter not already in the streamed strip.
  useEffect(() => {
    setActiveChapter(startChapter);
    setLoadedChapters((prev) => {
      if (prev.includes(startChapter)) return prev;
      jumpedTo.current = null;
      lastReported.current = null;
      lastMatchedKey.current = null;
      pendingInitialJump.current = startPageRef.current > 1;
      return [startChapter];
    });
  }, [manga.id, startChapter, startPageRef]);

  const jumpedTo = useRef<string | null>(null);
  // Suppress position reporting until the resume jump lands so skeletons don't overwrite startPage with 1.
  const pendingInitialJump = useRef(startPage > 1);
  const scheduleReport = useRef<() => void>(() => undefined);

  useEffect(() => {
    const target = `${startChapter}:${startPage}`;
    if (jumpedTo.current === target) return;
    if ((pagesByChapter[startChapter]?.urls.length ?? 0) < startPage) {
      // Keep the resume target during failures. Only a loaded, shorter release
      // proves the requested page no longer exists.
      if (pagesByChapter[startChapter]?.status === 'loaded') pendingInitialJump.current = false;
      return;
    }
    const el = pageEls.current.get(target);
    if (!el) return;
    jumpedTo.current = target;
    const rect = el.getBoundingClientRect();
    const alreadyInView = rect.bottom > 0 && rect.top < window.innerHeight;
    if (!alreadyInView) jumpToRef.current(el);
    requestAnimationFrame(() => {
      pendingInitialJump.current = false;
      scheduleReport.current();
    });
  }, [startChapter, startPage, pagesByChapter, jumpToRef]);

  // Wait until the last chapter has rendered pages AND the reader has actually reached it
  // so a slow/short/loading chapter can never chain-append and skip multiple chapters ahead.
  const lastLoaded = loadedChapters[loadedChapters.length - 1];
  const lastChapterHasPages = (pagesByChapter[lastLoaded]?.urls.length ?? 0) > 0;
  const canAppendNext = ready && lastChapterHasPages && autoAdvance && activeChapter === lastLoaded;

  useEffect(() => {
    if (!canAppendNext) return;
    const sentinel = sentinelRef.current;
    const root = scrollRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0].isIntersecting) return;
        setLoadedChapters((prev) => {
          const next = nextChapterRef.current(prev[prev.length - 1]);
          if (next === null || prev.includes(next)) return prev;
          return [...prev, next];
        });
      },
      { root, rootMargin: '600px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [canAppendNext, loadedChapters.length, nextChapterRef]);

  // Ref avoids stale closure in the scroll listener, which only rebinds when loadedChapters changes.
  const onPositionChangeRef = useRef(onPositionChange);
  onPositionChangeRef.current = onPositionChange;
  const onVisiblePageUrlRef = useLatest(onVisiblePageUrl);

  const lastReported = useRef<string | null>(null);
  const lastMatchedKey = useRef<string | null>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let frame = 0;
    const measureMountedChapters = () => {
      for (const [chapterNum, node] of chapterEls.current) {
        if (node.dataset.virtualizedChapter) continue;
        const height = node.offsetHeight || node.getBoundingClientRect().height;
        if (height > 0) chapterHeights.current.set(chapterNum, height);
      }
    };
    measureMountedChapters();

    // Observe chapter container size changes (e.g. images finishing decode) instead of
    // forcing offsetHeight layout queries on every scroll frame.
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const target = entry.target as HTMLElement;
          if (target.dataset.virtualizedChapter) continue;
          const chapterNum = Number(target.dataset.chapterNum);
          const height = entry.contentRect.height || target.offsetHeight;
          if (Number.isFinite(chapterNum) && height > 0) {
            chapterHeights.current.set(chapterNum, height);
          }
        }
      });
      for (const [chapterNum, node] of chapterEls.current) {
        if (node.dataset.virtualizedChapter) continue;
        node.dataset.chapterNum = String(chapterNum);
        resizeObserver.observe(node);
      }
    }

    const report = () => {
      frame = 0;
      if (pendingInitialJump.current) return;
      const box = el.getBoundingClientRect();
      const lineY = box.top + el.clientHeight * READING_LINE;
      for (const [chapterNum, node] of chapterEls.current) {
        if (!node.dataset.virtualizedChapter) continue;
        const rect = node.getBoundingClientRect();
        if (rect.top <= lineY && rect.bottom >= lineY) {
          setActiveChapter((prev) => (prev === chapterNum ? prev : chapterNum));
          return;
        }
      }
      // Fast O(1) path: on 95%+ of scroll frames the reading line is still on the same page.
      let key: string | null = null;
      const prevKey = lastMatchedKey.current;
      if (prevKey) {
        const prevEl = pageEls.current.get(prevKey);
        if (prevEl) {
          const r = prevEl.getBoundingClientRect();
          if (r.top <= lineY && r.bottom > lineY) {
            key = prevKey;
          }
        }
      }
      if (!key) {
        key = pageAtLine(pageEls.current, lineY);
      }
      if (!key) return;
      lastMatchedKey.current = key;
      const [chapterStr, pageStr] = key.split(':');
      const visibleChapter = Number(chapterStr);
      const visiblePage = Number(pageStr);
      const urls = pagesByChapter[visibleChapter]?.urls ?? [];
      const total = urls.length;
      // Never advance activeChapter or report progress from unloaded placeholder skeletons.
      if (total === 0) return;
      setActiveChapter((prev) => (prev === visibleChapter ? prev : visibleChapter));
      const visibleUrl = urls[visiblePage - 1];
      const signature = `${key}:${total}:${visibleUrl ?? ''}`;
      if (signature === lastReported.current) return;
      lastReported.current = signature;
      // Record self-emitted position so the parent echoing startChapter/startPage back
      // never triggers a programmatic resume jump.
      jumpedTo.current = key;
      onVisiblePageUrlRef.current?.(visibleUrl);
      onPositionChangeRef.current(visibleChapter, visiblePage, total);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(report);
    };
    const onResize = () => {
      measureMountedChapters();
      schedule();
    };
    scheduleReport.current = schedule;
    schedule();
    el.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      resizeObserver?.disconnect();
      el.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', onResize);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [loadedChapters, pagesByChapter, onVisiblePageUrlRef]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !onScrollDirection) return;
    let last = el.scrollTop;
    let reported: 'up' | 'down' | null = null;
    const onScroll = () => {
      const top = el.scrollTop;
      if (performance.now() < programmaticUntil.current) {
        last = top;
        return;
      }
      const delta = top - last;
      if (Math.abs(delta) < DIRECTION_THRESHOLD_PX) return;
      last = top;
      const direction = delta > 0 && top > DIRECTION_THRESHOLD_PX ? 'down' : 'up';
      if (direction === reported) return;
      reported = direction;
      onScrollDirection(direction);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [onScrollDirection]);

  useEffect(() => {
    const el = scrollRef.current;
    // Leave native momentum scrolling untouched at default speed (Lenis handles smoothScroll).
    if (!el || scrollSpeed === 1 || smoothScroll) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientHeight : 1;
      event.preventDefault();
      el.scrollTop += event.deltaY * unit * scrollSpeed;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [scrollSpeed, smoothScroll]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || autoScrollPixelsPerSecond <= 0) return;
    let frame = 0;
    let previous: number | null = null;
    // Carry sub-pixel deltas across frames so slow speeds don't stall on integer scrollTop.
    let carry = 0;
    const step = (now: number) => {
      if (lenisRef.current?.isScrolling === 'smooth') {
        previous = now;
        frame = requestAnimationFrame(step);
        return;
      }
      if (previous !== null) {
        const seconds = Math.min(0.25, (now - previous) / 1000);
        carry += autoScrollPixelsPerSecond * seconds;
        const whole = Math.floor(carry);
        if (whole > 0) {
          carry -= whole;
          const before = el.scrollTop;
          programmaticUntil.current = performance.now() + PROGRAMMATIC_SCROLL_WINDOW_MS;
          jumpToRef.current(before + whole);
          if (el.scrollTop === before) carry = 0;
        }
      }
      previous = now;
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [autoScrollPixelsPerSecond, jumpToRef]);

  const scrollToSmoothly = (top: number) => {
    const el = scrollRef.current;
    const lenis = lenisRef.current;
    if (lenis) {
      lenis.resize();
      lenis.scrollTo(top);
    } else {
      el?.scrollTo({ top, behavior: scrollBehavior });
    }
  };
  const scrollByScreen = (direction: 1 | -1) => {
    const el = scrollRef.current;
    if (!el) return false;
    const from = lenisRef.current?.targetScroll ?? el.scrollTop;
    scrollToSmoothly(from + direction * el.clientHeight * 0.9);
  };
  useReaderInput({
    nextPage: () => scrollByScreen(1),
    prevPage: () => scrollByScreen(-1),
    firstPage: () => scrollToSmoothly(0),
    lastPage: () => {
      const el = scrollRef.current;
      if (el) scrollToSmoothly(el.scrollHeight);
    },
  });

  return (
    <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]">
      <div
        ref={contentRef}
        className="mx-auto flex flex-col [overflow-anchor:none]"
        style={{ maxWidth: `${36 * zoom}rem` }}
      >
        {loadedChapters.map((chapterNum, chapterIdx) => {
          const activeIdx = Math.max(0, loadedChapters.indexOf(activeChapter));
          const preservedHeight = chapterHeights.current.get(chapterNum) ?? 0;
          const isVirtualized =
            Math.abs(chapterIdx - activeIdx) > CHAPTER_WINDOW_RADIUS && preservedHeight > 0;
          if (isVirtualized) {
            return (
              <div
                key={chapterNum}
                ref={(el) => {
                  if (el) chapterEls.current.set(chapterNum, el);
                  else chapterEls.current.delete(chapterNum);
                }}
                data-virtualized-chapter={chapterNum}
                style={{ height: `${preservedHeight}px` }}
                aria-hidden="true"
              />
            );
          }
          const entry = pagesByChapter[chapterNum];
          const pages = entry?.urls ?? [];
          const skeletonCount = getChapterPageCount(chapterNum) || 3;
          const pageCount = pages.length || skeletonCount;
          return (
            <div
              key={chapterNum}
              ref={(el) => {
                if (el) chapterEls.current.set(chapterNum, el);
                else chapterEls.current.delete(chapterNum);
              }}
            >
              <div className="py-3 text-center text-[11px] uppercase tracking-[0.2em] text-white/60">
                {[getChapterLabel(chapterNum), getChapterTitle(chapterNum)]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
              {entry?.status === 'error' && pages.length === 0 ? (
                <div className="px-6 py-12 text-center text-sm text-white/50">
                  Couldn&apos;t load this chapter&apos;s pages.
                  {entry.needsCheck && <ManualSourceCheck sourceId={manga.source} />}
                  <button
                    type="button"
                    className="ml-2 text-primary hover:underline"
                    onClick={() => {
                      setPagesByChapter((prev) => {
                        const next = { ...prev };
                        delete next[chapterNum];
                        return next;
                      });
                      setRetryToken((value) => value + 1);
                    }}
                  >
                    Try again
                  </button>
                </div>
              ) : chapterIdx > 0 && pages.length === 0 ? (
                <div
                  role="status"
                  aria-label={`Loading ${getChapterLabel(chapterNum)}`}
                  className="flex items-center justify-center py-12 [overflow-anchor:none]"
                >
                  <span
                    aria-hidden="true"
                    className="size-6 animate-spin rounded-full border-2 border-white/15 border-t-primary motion-reduce:animate-none"
                  />
                </div>
              ) : (
                Array.from({ length: pageCount }, (_, i) => i + 1).map((p) => {
                  const key = `${chapterNum}:${p}`;
                  return (
                    <div
                      key={`${getChapterIdentity?.(chapterNum) ?? chapterNum}:${p}`}
                      ref={(el) => {
                        if (el) pageEls.current.set(key, el);
                        else pageEls.current.delete(key);
                      }}
                      data-key={key}
                      style={pageGap > 0 && p > 1 ? { marginTop: pageGap } : undefined}
                    >
                      <MangaPage
                        manga={manga}
                        pageNumber={p}
                        totalPages={pageCount}
                        imageUrl={pages[p - 1]}
                        translationScope={getTranslationScope?.(chapterNum)}
                        className="w-full"
                        fit="width"
                        cropAxis="horizontal"
                        seamless={pageGap === 0}
                        onReady={() => onPageReady?.(chapterNum, p)}
                      />
                    </div>
                  );
                })
              )}
            </div>
          );
        })}
        <div ref={sentinelRef} className="h-1 [overflow-anchor:none]" />
        {completionActions && (
          <div className="flex flex-wrap justify-center gap-3 p-6 text-white [overflow-anchor:none]">
            {completionActions}
          </div>
        )}
      </div>
    </div>
  );
}
