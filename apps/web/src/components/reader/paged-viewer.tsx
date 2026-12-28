'use client';

import { useLatest } from '@/lib/use-latest';
import { useEffect, useRef, useState } from 'react';
import { TapZonesHint } from '@/components/reader/tap-zones-hint';
import { ChevronLeft, ChevronRight, ArrowRight, ArrowLeft } from 'lucide-react';
import { MangaPage } from '@/components/reader/manga-page';
import { useSetting } from '@/lib/app-store';
import {
  READER_ROTATE_WIDE,
  READER_SPLIT_WIDE,
  READER_SWAP_SPREAD,
  buildReaderUnits,
  isWidePage,
} from '@/lib/page-image';
import { looksLikeWebtoon, tallyPageShape } from '@/lib/webtoon-layout';
import { useScrollBehavior } from '@/lib/scroll';
import { READER_ZONE_LAYOUT, zoneAt } from '@/lib/click-zones';
import {
  DOUBLE_CLICK_WINDOW_MS,
  READER_DOUBLE_CLICK_ZOOM,
  READER_WHEEL_ACTION,
} from '@/lib/reader-keys';
import { DOUBLE_CLICK_ZOOM, ZOOM_STEP, clampZoom } from '@/lib/reader-zoom';
import { useReaderInput } from '@/components/reader/use-reader-input';
import { READER_GUIDED_VIEW } from '@/lib/panel-detect';
import type { ViewRect } from '@/lib/page-image';
import type { Manga } from '@/lib/manga-data';

/** Horizontal snap-scrolling single/two-page manga viewer with zoom, pan, and guided panel mode. */
export function PagedViewer({
  manga,
  totalPages,
  pageUrls,
  pagesPerView,
  page,
  onPositionChange,
  hasNextChapter,
  nextChapterNumber,
  onRequestNextChapter,
  hasPrevChapter,
  prevChapterNumber,
  onRequestPrevChapter,
  zoom = 1,
  onZoomChange,
  offsetFirstPage = false,
  readingDirection = 'Right to left',
  onPageReady,
  tapActions,
  onToggleControls,
  completionActions,
  fitOverride,
  onVisiblePage,
  autoAdvanceSecondsLeft = null,
  onCancelAutoAdvance,
  onLooksLikeWebtoon,
  translationScope,
}: {
  manga: Manga;
  totalPages: number;
  pageUrls: string[];
  pagesPerView: 1 | 2;
  page: number;
  onPositionChange: (page: number) => void;
  hasNextChapter: boolean;
  nextChapterNumber: number;
  onRequestNextChapter: () => void;
  hasPrevChapter: boolean;
  prevChapterNumber: number;
  onRequestPrevChapter: () => void;
  zoom?: number;
  onZoomChange?: (zoom: number) => void;
  offsetFirstPage?: boolean;
  readingDirection?: string;
  onPageReady?: (page: number) => void;
  tapActions?: { left: string; center: string; right: string };
  onToggleControls?: () => void;
  completionActions?: React.ReactNode;
  fitOverride?: string;
  onVisiblePage?: (page: number) => void;
  autoAdvanceSecondsLeft?: number | null;
  onCancelAutoAdvance?: () => void;
  onLooksLikeWebtoon?: () => void;
  /** This chapter, for saved page translations. */
  translationScope?: string;
}) {
  const globalZoomBehavior = useSetting('zoomBehavior', 'Smart') as string;
  const zoomBehavior = fitOverride ?? globalZoomBehavior;
  const rtl = readingDirection === 'Right to left';
  const scrollBehavior = useScrollBehavior();
  const zoneLayout = useSetting(READER_ZONE_LAYOUT, 'Thirds') as string;
  const wheelAction = useSetting(READER_WHEEL_ACTION, 'Turn page') as string;
  const doubleClickZoom = (useSetting(READER_DOUBLE_CLICK_ZOOM, true) as boolean) && !!onZoomChange;
  const [zoomOrigin, setZoomOrigin] = useState<{ x: number; y: number } | null>(null);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  useEffect(() => {
    if (zoom !== 1) return;
    setZoomOrigin(null);
    setPan({ x: 0, y: 0 });
  }, [zoom]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const unitRefs = useRef<Array<HTMLDivElement | null>>([]);
  const nextPanelRef = useRef<HTMLDivElement | null>(null);
  const prevPanelRef = useRef<HTMLDivElement | null>(null);
  const readyPages = useRef(new Map<number, string>());
  const visibleUnit = useRef(0);
  const visibleHalf = useRef<{ page: number; half?: 'left' | 'right' } | null>(null);
  // Track totalPages and unitCount too: metadata load rebuilds `units` without changing `page`.
  const lastJump = useRef<{ page: number; totalPages: number; unitCount: number } | null>(null);
  const splitWide = useSetting(READER_SPLIT_WIDE, false) as boolean;
  const rotateWide = useSetting(READER_ROTATE_WIDE, false) as boolean;
  const swapSpread = useSetting(READER_SWAP_SPREAD, false) as boolean;
  const guided = (useSetting(READER_GUIDED_VIEW, false) as boolean) && pagesPerView === 1;
  const [panels, setPanels] = useState<ReadonlyMap<number, ViewRect[]>>(() => new Map());
  const [panelStep, setPanelStep] = useState({ page: 0, index: 0 });
  const shapes = useRef({ tall: 0, seen: 0, reported: false });
  // Keyed by URL so another chapter's pages never inherit this chapter's wide-page flags.
  const [wideUrls, setWideUrls] = useState<ReadonlySet<string>>(() => new Set());
  const widePages = new Set<number>();
  pageUrls.forEach((url, i) => url && wideUrls.has(url) && widePages.add(i + 1));

  const readerUnits = buildReaderUnits({
    totalPages,
    pagesPerView,
    offsetFirstPage,
    widePages,
    splitWide,
    rotateWide,
    rtl,
  });
  const units = readerUnits.map((unit) => unit.pages);
  const layout = useLatest({ readerUnits, units, onVisiblePage, onPositionChange, page });
  const atLastSpread = units.length === 0 || units[units.length - 1].includes(page);

  // Mute observer reports until the initial resume jump lands so page 1 isn't written over it.
  const pendingInitialJump = useRef(page > 1);

  useEffect(() => {
    if (
      lastJump.current?.page === page &&
      lastJump.current.totalPages === totalPages &&
      lastJump.current.unitCount === units.length
    )
      return;
    const sameHalf = visibleHalf.current?.page === page ? visibleHalf.current.half : undefined;
    const unitIndex = layout.current.readerUnits.findIndex(
      (u) => u.pages.includes(page) && (sameHalf === undefined || u.half === sameHalf),
    );
    const target = unitRefs.current[unitIndex === -1 ? 0 : unitIndex];
    if (target) {
      target.scrollIntoView({ block: 'nearest', inline: 'start' });
      lastJump.current = { page, totalPages, unitCount: units.length };
      // Only stop muting once we've actually reached the requested page; while
      // totalPages is still the "1 page" placeholder the unit doesn't exist yet.
      if (unitIndex !== -1) {
        requestAnimationFrame(() => {
          pendingInitialJump.current = false;
        });
      }
    }
  }, [page, manga.id, totalPages, offsetFirstPage, units.length, layout]);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || units.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const mostVisible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
        if (!mostVisible) return;
        if (pendingInitialJump.current) return;
        const idx = Number((mostVisible.target as HTMLElement).dataset.unit);
        const { units, readerUnits, onVisiblePage, onPositionChange, page } = layout.current;
        const unit = units[idx];
        visibleUnit.current = idx;
        if (unit) {
          // A page chosen inside the spread on screen stays the current page: going to
          // page 5 shows 4 and 5, and the reader then says 5, not 4.
          const shown = unit.includes(page) ? page : unit[0];
          visibleHalf.current = { page: shown, half: readerUnits[idx]?.half };
          lastJump.current = { page: shown, totalPages, unitCount: units.length };
          onVisiblePage?.(shown);
          if (
            unit.every(
              (p) => Boolean(pageUrls[p - 1]) && readyPages.current.get(p) === pageUrls[p - 1],
            )
          )
            // The chosen page, not the spread's last one: picking page 5 shouldn't read as
            // 6. The last spread still reports the last page, which finishes the chapter.
            onPositionChange(idx === units.length - 1 ? unit[unit.length - 1] : shown);
        }
      },
      { root, threshold: [0.6] },
    );
    unitRefs.current.forEach((el) => el && observer.observe(el));
    return () => observer.disconnect();
  }, [units.length, totalPages, pagesPerView, offsetFirstPage, pageUrls, layout]);

  // Use scrollIntoView rather than scrollBy: snap-mandatory (notably in Firefox) reverts scrollBy.
  const scrollToEl = (el: HTMLElement | null) => {
    if (!el) return false;
    el.scrollIntoView({ behavior: scrollBehavior, block: 'nearest', inline: 'start' });
    return true;
  };

  const currentUnitIndex = units[visibleUnit.current]?.includes(page)
    ? visibleUnit.current
    : Math.max(
        0,
        units.findIndex((u) => u.includes(page)),
      );

  const currentPage = units[currentUnitIndex]?.[0] ?? 0;
  const wholeUnit = (unit: (typeof readerUnits)[number] | undefined) =>
    !!unit && !unit.half && !unit.rotate;
  const pagePanels =
    guided && wholeUnit(readerUnits[currentUnitIndex]) ? (panels.get(currentPage) ?? []) : [];
  const panelIndex = panelStep.page === currentPage ? panelStep.index : 0;
  const advance = () => {
    if (panelIndex < pagePanels.length - 1) {
      setPanelStep({ page: currentPage, index: panelIndex + 1 });
      return;
    }
    if (currentUnitIndex < units.length - 1) {
      setPanelStep({ page: units[currentUnitIndex + 1][0], index: 0 });
      scrollToEl(unitRefs.current[currentUnitIndex + 1]);
    } else scrollToEl(nextPanelRef.current);
  };
  const retreat = () => {
    if (guided && panelIndex > 0) {
      setPanelStep({ page: currentPage, index: panelIndex - 1 });
      return;
    }
    if (currentUnitIndex > 0) {
      const previous = units[currentUnitIndex - 1][0];
      const previousPanels = wholeUnit(readerUnits[currentUnitIndex - 1])
        ? (panels.get(previous)?.length ?? 1)
        : 1;
      setPanelStep({ page: previous, index: Math.max(0, previousPanels - 1) });
      scrollToEl(unitRefs.current[currentUnitIndex - 1]);
    } else scrollToEl(prevPanelRef.current);
  };
  const focusFor = (p: number) => {
    if (!guided) return null;
    const list = panels.get(p) ?? [];
    return list[panelStep.page === p ? panelStep.index : 0] ?? null;
  };

  const leftAction = rtl ? advance : retreat;
  const rightAction = rtl ? retreat : advance;
  const leftLabel = rtl ? 'Next' : 'Previous';
  const rightLabel = rtl ? 'Previous' : 'Next';
  const pointer = useRef<{ x: number; y: number; id: number } | null>(null);
  const performTap = (action: string) => {
    if (action === 'Forward') advance();
    else if (action === 'Back') retreat();
    else if (action === 'Direction') {
      if (rtl) advance();
      else retreat();
    } else if (action === 'Opposite') {
      if (rtl) retreat();
      else advance();
    } else if (action === 'Controls') onToggleControls?.();
  };

  const navRef = useRef({ advance, retreat });
  navRef.current = { advance, retreat };
  const performTapRef = useRef(performTap);
  performTapRef.current = performTap;
  const zoomRef = useRef({ zoom, onZoomChange, wheelAction });
  zoomRef.current = { zoom, onZoomChange, wheelAction };

  useReaderInput({
    nextPage: () => navRef.current.advance(),
    prevPage: () => navRef.current.retreat(),
    firstPage: () => {
      scrollToEl(unitRefs.current[0]);
    },
    lastPage: () => {
      scrollToEl(unitRefs.current[units.length - 1]);
    },
  });

  const anchorAt = (target: EventTarget | null, clientX: number, clientY: number) => {
    const unit =
      (target instanceof Element && target.closest<HTMLElement>('[data-unit]')) ||
      scrollRef.current;
    const box = unit?.getBoundingClientRect();
    return box ? { x: clientX - box.left, y: clientY - box.top } : null;
  };

  // Non-passive wheel listener so preventDefault stops native strip scrolling during page-turn/zoom.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let lastEvent = 0;
    let lastTurn = 0;
    const onWheel = (event: WheelEvent) => {
      const { zoom: current, onZoomChange: setZoom, wheelAction: mode } = zoomRef.current;
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      if (event.ctrlKey || mode === 'Zoom') {
        if (!setZoom) return;
        event.preventDefault();
        if (current === 1) setZoomOrigin(anchorAt(event.target, event.clientX, event.clientY));
        setZoom(clampZoom(current + (event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP)));
        return;
      }
      if (mode !== 'Turn page' || current !== 1) return;
      event.preventDefault();
      // Debounce trackpad/free-spin wheel bursts to one page turn per gesture.
      const now = performance.now();
      const burst = now - lastEvent < 150 && now - lastTurn < 600;
      lastEvent = now;
      if (burst || Math.abs(event.deltaY) < 4) return;
      lastTurn = now;
      if (event.deltaY > 0) navRef.current.advance();
      else navRef.current.retreat();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const lastClick = useRef<{ x: number; y: number; at: number } | null>(null);
  const pendingTap = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (pendingTap.current) clearTimeout(pendingTap.current);
    },
    [],
  );
  const panStart = useRef<{ x: number; y: number; panX: number; panY: number; id: number } | null>(
    null,
  );

  const widthDriven =
    zoomBehavior === 'Fit width' || (zoomBehavior === 'Smart' && pagesPerView === 1);
  const fit: 'width' | 'height' | 'fixed' =
    zoomBehavior === 'Original' ? 'fixed' : widthDriven ? 'width' : 'height';
  const sizeClass =
    zoomBehavior === 'Original'
      ? 'aspect-[2/3] w-[400px] max-w-[calc(100vw-1rem)]'
      : widthDriven
        ? pagesPerView === 2
          ? 'w-[48vw] max-w-sm sm:w-[34vw]'
          : 'w-[calc(100vw-1rem)] max-w-xl sm:w-[60vw]'
        : 'h-[calc(85vh-3rem)]';

  return (
    <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden">
      {tapActions && <TapZonesHint tapActions={tapActions} rtl={rtl} layout={zoneLayout} />}
      {pagePanels.length > 0 && (
        <span
          role="status"
          className="pointer-events-none absolute left-1/2 top-4 z-30 -translate-x-1/2 rounded-full bg-black/60 px-3 py-1 text-xs text-white/80"
        >
          Panel {panelIndex + 1} of {pagePanels.length}
        </span>
      )}
      <button
        type="button"
        onClick={leftAction}
        aria-label={leftLabel}
        className="absolute left-6 z-30 grid h-12 w-12 place-items-center rounded-full border border-white/10 bg-black/50 text-white/70 backdrop-blur transition hover:text-white"
      >
        <ChevronLeft className="h-5 w-5" />
      </button>

      <div
        ref={scrollRef}
        onPointerDown={(event) => {
          panStart.current = null;
          if (
            (!tapActions && !doubleClickZoom && zoom === 1) ||
            !event.isPrimary ||
            event.button !== 0 ||
            (event.target as HTMLElement).closest('button,a,input,textarea,select,[role="dialog"]')
          ) {
            pointer.current = null;
            return;
          }
          pointer.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
          if (zoom !== 1) {
            panStart.current = { ...pointer.current, panX: pan.x, panY: pan.y };
            event.currentTarget.setPointerCapture?.(event.pointerId);
          }
        }}
        onPointerMove={(event) => {
          const start = panStart.current;
          if (!start || start.id !== event.pointerId) return;
          setPan({
            x: start.panX + event.clientX - start.x,
            y: start.panY + event.clientY - start.y,
          });
        }}
        onPointerCancel={() => {
          pointer.current = null;
          panStart.current = null;
        }}
        onPointerUp={(event) => {
          const start = pointer.current;
          pointer.current = null;
          panStart.current = null;
          if (
            !start ||
            start.id !== event.pointerId ||
            Math.hypot(start.x - event.clientX, start.y - event.clientY) > 10 ||
            window.getSelection()?.toString() ||
            document.querySelector('[role="dialog"]')
          )
            return;
          if (doubleClickZoom && onZoomChange) {
            const now = performance.now();
            const previous = lastClick.current;
            if (
              previous &&
              now - previous.at < DOUBLE_CLICK_WINDOW_MS &&
              Math.hypot(previous.x - event.clientX, previous.y - event.clientY) < 24
            ) {
              lastClick.current = null;
              if (pendingTap.current) clearTimeout(pendingTap.current);
              pendingTap.current = null;
              if (zoom === 1) {
                setZoomOrigin(anchorAt(event.target, event.clientX, event.clientY));
                onZoomChange(DOUBLE_CLICK_ZOOM);
              } else onZoomChange(1);
              return;
            }
            lastClick.current = { x: event.clientX, y: event.clientY, at: now };
          }
          if (!tapActions || zoom !== 1) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          const zone = zoneAt(
            (event.clientX - bounds.left) / bounds.width,
            (event.clientY - bounds.top) / bounds.height,
            zoneLayout,
          );
          if (!zone) return;
          const action = tapActions[zone];
          if (!doubleClickZoom) return performTap(action);
          if (pendingTap.current) clearTimeout(pendingTap.current);
          pendingTap.current = setTimeout(() => {
            pendingTap.current = null;
            performTapRef.current(action);
          }, DOUBLE_CLICK_WINDOW_MS);
        }}
        className={`flex h-full w-full ${zoom === 1 ? 'snap-x snap-mandatory' : ''} overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${zoom !== 1 ? 'cursor-grab active:cursor-grabbing' : ''}`}
      >
        {hasPrevChapter && (
          <div
            ref={prevPanelRef}
            className="flex h-full w-full shrink-0 snap-start flex-col items-center justify-center gap-4 px-8 text-center text-white/70"
          >
            <p className="text-sm">Start of this chapter.</p>
            <button
              type="button"
              onClick={onRequestPrevChapter}
              className="flex items-center gap-2 rounded-full border border-white/20 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-white/10"
            >
              <ArrowLeft className="h-4 w-4" /> Back to Chapter {prevChapterNumber}
            </button>
          </div>
        )}

        {units.map((unit, i) => {
          const ordered = rtl !== swapSpread ? [...unit].reverse() : unit;
          const { half, rotate } = readerUnits[i];
          return (
            <div
              key={`${unit[0]}:${half ?? ''}`}
              ref={(el) => {
                unitRefs.current[i] = el;
              }}
              data-unit={i}
              className="flex h-full w-full shrink-0 snap-start items-center justify-center gap-3"
              style={{
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                transformOrigin: zoomOrigin ? `${zoomOrigin.x}px ${zoomOrigin.y}px` : undefined,
              }}
            >
              {ordered.map((p) => (
                <MangaPage
                  key={p}
                  manga={manga}
                  pageNumber={p}
                  totalPages={totalPages}
                  imageUrl={pageUrls[p - 1]}
                  translationScope={translationScope}
                  className={sizeClass}
                  fit={fit}
                  half={half}
                  rotate={rotate}
                  focus={half || rotate ? null : focusFor(p)}
                  panelsRtl={rtl}
                  onPanels={
                    guided && !half && !rotate
                      ? (found) => setPanels((current) => new Map(current).set(p, found))
                      : undefined
                  }
                  onNaturalSize={(width, height) => {
                    const seen = shapes.current;
                    Object.assign(seen, tallyPageShape(seen, width, height));
                    if (!seen.reported && looksLikeWebtoon(seen)) {
                      seen.reported = true;
                      onLooksLikeWebtoon?.();
                    }
                    const url = pageUrls[p - 1];
                    if (url && isWidePage(width, height) && !wideUrls.has(url))
                      setWideUrls((previous) => new Set(previous).add(url));
                  }}
                  onReady={() => {
                    readyPages.current.set(p, pageUrls[p - 1]);
                    onPageReady?.(p);
                    const visibleIdx = visibleUnit.current;
                    const visible = units[visibleIdx];
                    if (
                      !pendingInitialJump.current &&
                      visible?.includes(p) &&
                      visible.every(
                        (number) =>
                          Boolean(pageUrls[number - 1]) &&
                          readyPages.current.get(number) === pageUrls[number - 1],
                      )
                    ) {
                      const shown = visible.includes(layout.current.page)
                        ? layout.current.page
                        : visible[0];
                      onPositionChange(
                        visibleIdx === units.length - 1 ? visible[visible.length - 1] : shown,
                      );
                    }
                  }}
                />
              ))}
            </div>
          );
        })}

        {(hasNextChapter || completionActions) && (
          <div
            ref={nextPanelRef}
            // Present in the scroller from the start so it can be swiped to, but announced
            // only once the reader is on the last page.
            aria-hidden={!atLastSpread}
            inert={!atLastSpread}
            className="flex h-full w-full shrink-0 snap-start flex-col items-center justify-center gap-4 px-8 text-center text-white/70"
          >
            <p className="text-sm">You&apos;ve reached the end of this chapter.</p>
            {hasNextChapter && (
              <button
                type="button"
                onClick={onRequestNextChapter}
                className="flex items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground shadow-glow transition hover:opacity-90"
              >
                Continue to Chapter {nextChapterNumber} <ArrowRight className="h-4 w-4" />
              </button>
            )}
            {completionActions}
          </div>
        )}
      </div>

      {autoAdvanceSecondsLeft !== null && hasNextChapter && (
        <div
          role="status"
          className="absolute bottom-20 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-full border border-white/10 bg-black/80 py-1.5 pl-4 pr-1.5 text-sm text-white shadow-lg backdrop-blur"
        >
          <span className="tabular-nums">
            Chapter {nextChapterNumber} in {autoAdvanceSecondsLeft}s
          </span>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onCancelAutoAdvance?.();
            }}
            className="rounded-full bg-white/15 px-3 py-1 text-xs font-medium transition hover:bg-white/25"
          >
            Stay here
          </button>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onRequestNextChapter();
            }}
            className="rounded-full bg-primary px-3 py-1 text-xs font-semibold text-primary-foreground"
          >
            Go now
          </button>
        </div>
      )}

      <button
        type="button"
        onClick={rightAction}
        aria-label={rightLabel}
        className="absolute right-6 z-30 grid h-12 w-12 place-items-center rounded-full border border-white/10 bg-black/50 text-white/70 backdrop-blur transition hover:text-white"
      >
        <ChevronRight className="h-5 w-5" />
      </button>
    </div>
  );
}
