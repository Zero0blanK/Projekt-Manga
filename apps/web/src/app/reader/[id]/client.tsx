'use client';

import { useEffect, useRef, useState } from 'react';
import { SelectMenu } from '@/components/ui/select-menu';
import { Button } from '@/components/ui/button';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  getMangaChapters,
  getSourceChapterPages,
  getDownloadedChapterPages,
  buildDownloadedPageUrl,
  buildImageProxyUrl,
  markChapterAsRead,
  type MangaChapterRecord,
} from '@projekt-manga/api-client';
import type { Manga } from '@/lib/manga-data';
import {
  useReaderSettings,
  ReaderColorFilterContext,
  SCROLL_SPEED_MIN,
  SCROLL_SPEED_MAX,
  SCROLL_SPEED_STEP,
  AUTO_SCROLL_PIXELS_PER_SECOND,
  formatScrollSpeed,
} from '@/lib/reader-settings';
import { useWakeLock } from '@/lib/use-wake-lock';
import { ReaderHeader } from '@/components/reader/reader-header';
import { PagedViewer } from '@/components/reader/paged-viewer';
import { LongStripViewer } from '@/components/reader/long-strip-viewer';
import { ReaderProgressBar } from '@/components/reader/reader-progress-bar';
import { usePagePrefetch } from '@/components/reader/use-page-prefetch';
import { useChapterPages, useLoadedPage } from '@/components/reader/use-chapter-pages';
import { useAutoMarkRead, useReaderProgress } from '@/components/reader/use-reader-progress';
import { reportError } from '@/lib/report-error';
import { fetchDownloads } from '@/lib/shared-queries';
import { invalidateSavedReadingProgress } from '@/lib/query-client';
import { useProfilePreference, useReadingQueue } from '@/lib/profile-preferences';
import { Pause, Play } from 'lucide-react';
import { ReaderSpeedSlider } from '@/components/reader/reader-speed-slider';
import { libraryActions, useLibraryState, useMangaLibrary } from '@/lib/library-store';
import {
  parseChapterParam,
  parsePreferredGroup,
  selectChapterRelease,
} from '@/lib/reader-preferences';
import { useTitleLayoutChoice } from '@/components/reader/use-title-layout-choice';
import { ReaderPersonalTools } from '@/components/reader/reader-personal-tools';
import { ReaderTintOverlay } from '@/components/reader/reader-tint';
import { afterChapterRead, downloadAhead } from '@/lib/auto-downloads';
import { markDuplicatesRead } from '@/lib/chapter-gaps';
import { useSourceIncognito } from '@/lib/incognito';
import { useAutoAdvanceCountdown } from '@/lib/auto-advance';
import { useReaderZoom, ZOOM_MAX, ZOOM_MIN } from '@/lib/reader-zoom';
import { toast } from '@/hooks/use-toast';
import { useReaderInput } from '@/components/reader/use-reader-input';
import { useChapterOrder } from '@/components/reader/use-chapter-order';
import { useNextChapterPreload } from '@/components/reader/use-next-chapter-preload';
import { useReaderChrome } from '@/components/reader/use-reader-chrome';
import { ReaderShortcuts } from '@/components/reader/reader-shortcuts';
import { WebtoonSuggestion } from '@/components/reader/webtoon-suggestion';
import { resolveWebtoonLayout } from '@/lib/webtoon-layout';
import { setPageAsCover } from '@/components/reader/set-page-as-cover';
import { LinkedSourceFallback } from '@/components/reader/linked-source-fallback';
import { ReaderContextMenu } from '@/components/reader/reader-context-menu';
import { TranslationModelPrompt } from '@/components/reader/translation-model-prompt';

const parseFlag = (raw: unknown) => raw === true;

function positiveIntParam(searchParams: URLSearchParams, key: string): number | undefined {
  const raw = Number(searchParams.get(key));
  return Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

export function ReaderPageClient({ manga }: { manga: Manga }) {
  const incognito = useSourceIncognito(manga.source);
  const searchParams = useSearchParams();
  const router = useRouter();
  const requestedChapter = parseChapterParam(searchParams.get('ch')) ?? manga.currentChapter ?? 1;
  const requestedPage = positiveIntParam(searchParams, 'page');
  const requestedRowId = searchParams.get('chapterId');
  const requestedChapterKey = searchParams.get('chapterKey');
  const [queue, setQueue] = useReadingQueue();
  const { manga: library } = useMangaLibrary();
  const queuedIds = queue.filter((id) => id !== manga.id);
  const nextQueued = queuedIds.map((id) => library.find((item) => item.id === id)).find(Boolean);
  const missingQueued = queuedIds.some((id) => !library.some((item) => item.id === id));
  const [preferredGroup, setPreferredGroup] = useProfilePreference(
    `reader-group:${manga.source}:${manga.id}`,
    parsePreferredGroup,
    '',
  );
  const {
    effectiveLayout: configuredLayout,
    pageLayout,
    titlePageLayout,
    readingDirection,
    immersiveMode: immersiveSetting,
    preloadNextChapter,
    pagePrefetchAhead,
    chapterPrefetchCount,
    offsetFirstPage,
    showPageNumber,
    keepScreenAwake,
    background,
    brightness,
    stripGap,
    tapActions,
    autoAdvance,
    zoomBehavior,
    hideChromeOnScroll,
    scrollSpeed,
    autoScroll: autoScrollOnOpen,
    autoScrollSpeed,
    autoScrollPixelsPerSecond,
    colorFilter,
    tint,
    tintStrength,
  } = useReaderSettings(manga.source, manga.id);

  useWakeLock(keepScreenAwake);

  const [chapters, setChapters] = useState<MangaChapterRecord[]>([]);
  const requestedChapterId =
    requestedRowId ??
    (requestedChapterKey
      ? (chapters.find((record) => record.source_chapter_key === requestedChapterKey)?.id ??
        requestedChapterKey)
      : null);
  const [chaptersLoaded, setChaptersLoaded] = useState(false);
  const [chaptersError, setChaptersError] = useState(false);
  const [chaptersRetry, setChaptersRetry] = useState(0);
  const [chapter, setChapter] = useState(requestedChapter);
  const [page, setPage] = useState(requestedPage ?? 1);
  const { zoom, setZoom, zoomIn, zoomOut, zoomReset } = useReaderZoom();
  const [webtoonSeen, setWebtoonSeen] = useState(false);
  const [webtoonRemembered, setWebtoonRemembered] = useProfilePreference(
    `webtoon-detected:${manga.source}:${manga.id}`,
    parseFlag,
    false,
  );
  const looksLikeWebtoon = webtoonSeen || webtoonRemembered;
  const effectiveLayout = resolveWebtoonLayout({
    layout: configuredLayout,
    webtoon: looksLikeWebtoon,
    titleLayout: titlePageLayout,
  });
  const autoLongStrip = effectiveLayout === 'Long strip' && configuredLayout !== 'Long strip';
  const overrideBase = {
    zoomBehavior,
    brightness,
    stripGap,
    pagePrefetchAhead,
    chapterPrefetchCount,
    colorFilter,
    tint,
    tintStrength,
  };
  const chooseTitleLayout = useTitleLayoutChoice({
    source: manga.source,
    mangaId: manga.id,
    autoLongStrip,
    readingDirection,
    base: overrideBase,
  });
  // Re-sync immersive when localStorage settings hydrate after initial render.
  const [immersive, setImmersive] = useState(immersiveSetting);
  const longStrip = effectiveLayout === 'Long strip';
  const longStripRef = useRef(longStrip);
  longStripRef.current = longStrip;
  const [autoScrolling, setAutoScrolling] = useState(autoScrollOnOpen && longStrip);
  useEffect(() => {
    setAutoScrolling(autoScrollOnOpen && longStrip);
  }, [autoScrollOnOpen, longStrip]);
  useEffect(() => {
    setImmersive(immersiveSetting);
  }, [immersiveSetting]);

  const {
    chapterByNumber,
    sortedChapterNumbers,
    currentRecord,
    nextChapterAfter,
    nextChapter,
    prevChapter,
    nextRelease,
    prevRelease,
    byRelease,
    stopIndexOf,
    stripStop,
    nextStopAfter,
    isBookmarked,
    toggleChapterBookmark,
  } = useChapterOrder({
    mangaId: manga.id,
    chapters,
    chapter,
    preferredGroup,
    requestedChapterId,
  });
  const missingChapter = chaptersLoaded && chapters.length > 0 && !chapterByNumber.has(chapter);
  const nearestChapter = missingChapter
    ? sortedChapterNumbers.reduce((best, n) =>
        Math.abs(n - chapter) < Math.abs(best - chapter) ? n : best,
      )
    : null;
  const invalidChapterId =
    chaptersLoaded &&
    requestedChapterId !== null &&
    !chapters.some((record) => record.id === requestedChapterId);
  const { imageReady, markPageLoaded } = useLoadedPage(currentRecord?.id, page);
  const onPageReady = (chapterNumber: number, pageNumber: number) => {
    const record = chapterByNumber.get(chapterNumber);
    if (record) markPageLoaded(record.id, pageNumber);
  };

  const fetchReleasePages = async (record: MangaChapterRecord): Promise<string[]> => {
    const downloads = await fetchDownloads().catch(() => null);
    const maybeOffline =
      !downloads ||
      downloads.some((item) => item.chapter_id === record.id && item.status === 'COMPLETED');
    if (maybeOffline) {
      try {
        const offline = await getDownloadedChapterPages(record.id);
        if (offline.length > 0) {
          return offline
            .slice()
            .sort((a, b) => a.index - b.index)
            .map((p) => buildDownloadedPageUrl(record.id, p.index));
        }
      } catch {
        // Fall through to live source if offline files are absent or unreadable.
      }
    }

    const allItems: Array<{ index: number; image_url?: string }> = [];
    let offset = 0;
    const pageLimit = 100;
    for (let batch = 0; batch < 50; batch++) {
      const result = await getSourceChapterPages(manga.source, record.source_chapter_key, {
        mangaSlug: manga.slug,
        pagination: { limit: pageLimit, offset },
      });
      allItems.push(...result.items);
      offset += result.items.length;
      if (result.items.length === 0 || offset >= result.total) break;
    }
    return allItems
      .sort((a, b) => a.index - b.index)
      .map((p) => (p.image_url ? buildImageProxyUrl(p.image_url, manga.source) : ''))
      .filter(Boolean);
  };

  const { pageUrls, pagesError, pagesFor, retryPages } = useChapterPages({
    chapter,
    record: currentRecord,
    enabled: chapters.length > 0 && effectiveLayout !== 'Long strip' && !invalidChapterId,
    load: fetchReleasePages,
  });
  const fetchPages = (chapterNumber: number): Promise<string[]> => {
    const record = chapterByNumber.get(chapterNumber);
    return record ? pagesFor(record) : Promise.resolve([]);
  };
  const title = currentRecord?.name ?? `Chapter ${chapter}`;
  const [observedTotal, setObservedTotal] = useState<{ chapter: number; total: number } | null>(
    null,
  );
  const knownTotal =
    (observedTotal?.chapter === chapter ? observedTotal.total : 0) ||
    pageUrls.length ||
    currentRecord?.page_count ||
    0;
  const totalPages = knownTotal || 1;
  useEffect(() => {
    if (knownTotal > 0 && page > knownTotal) setPage(knownTotal);
  }, [knownTotal, page]);

  usePagePrefetch(pageUrls, page, pagePrefetchAhead);

  useEffect(() => {
    const controller = new AbortController();
    setChaptersError(false);
    getMangaChapters(manga.id, manga.slug, manga.source, controller.signal)
      .then((rows) => {
        if (!controller.signal.aborted) {
          setChapters(
            rows.filter((record) => record.manga_id === null || record.manga_id === manga.id),
          );
          setChaptersLoaded(true);
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setChaptersError(true);
          reportError(error, "Couldn't load this title's chapter list.");
        }
      });
    return () => controller.abort();
  }, [manga.id, manga.slug, manga.source, chaptersRetry]);

  useNextChapterPreload({
    enabled: preloadNextChapter && effectiveLayout !== 'Long strip',
    chapter,
    page,
    pageUrls,
    pagePrefetchAhead,
    chapterPrefetchCount,
    nextChapterAfter,
    fetchPages,
  });

  const {
    shown: chromeShown,
    interaction: chromeInteraction,
    onScrollDirection,
    toggle: toggleChrome,
  } = useReaderChrome({ immersive, longStrip, hideChromeOnScroll });

  const progressRecord = chapterByNumber.get(chapter);
  const canSave = !incognito && !!progressRecord && knownTotal > 0 && !!imageReady;
  const { flushProgress } = useReaderProgress(
    {
      source: manga.source,
      mangaSlug: manga.slug,
      history: { manga_id: manga.id, title: manga.title },
    },
    canSave && !invalidChapterId
      ? {
          sourceChapterKey: progressRecord.source_chapter_key,
          page: Math.min(page, knownTotal),
          pageCount: knownTotal,
          body: { page_count: knownTotal, source: manga.source },
        }
      : null,
  );

  // Apply URL params once per address so chapter list updates don't reset the reader's page.
  const appliedAddress = useRef<string | null>(null);
  const addressState = useRef({ chapter, flushProgress });
  addressState.current = { chapter, flushProgress };
  const requestedTarget = requestedChapterId
    ? chapters.find((record) => record.id === requestedChapterId)?.chapter_number
    : requestedChapter;
  useEffect(() => {
    if (requestedTarget === undefined) return;
    const address = `${requestedTarget}:${requestedChapterId}:${requestedPage}`;
    if (appliedAddress.current === address) return;
    appliedAddress.current = address;
    if (addressState.current.chapter !== requestedTarget) addressState.current.flushProgress();
    setChapter(requestedTarget);
    setPage(requestedPage ?? 1);
  }, [requestedTarget, requestedChapterId, requestedPage]);

  const downloadAheadFor = useRef<number | null>(null);
  const downloadAheadRef = useRef(() => {});
  downloadAheadRef.current = () => {
    void downloadAhead(manga, chapter, sortedChapterNumbers, (number) =>
      chapterByNumber.get(number),
    ).catch(() => undefined);
  };
  useEffect(() => {
    if (incognito || chapters.length === 0 || downloadAheadFor.current === chapter) return;
    downloadAheadFor.current = chapter;
    downloadAheadRef.current();
  }, [chapter, chapters.length, incognito]);

  const finishedRecord =
    canSave && !invalidChapterId && page >= knownTotal && !progressRecord.is_read
      ? progressRecord
      : null;
  useAutoMarkRead(finishedRecord?.id ?? null, () => {
    const record = finishedRecord!;
    return markChapterAsRead(manga.slug, record.source_chapter_key, {
      page_count: knownTotal,
      source: manga.source,
    }).then(() => {
      invalidateSavedReadingProgress();
      setChapters((prev) => prev.map((c) => (c.id === record.id ? { ...c, is_read: true } : c)));
      void afterChapterRead(manga, record.chapter_number, sortedChapterNumbers, (number) =>
        chapterByNumber.get(number),
      ).catch(() => undefined);
      void markDuplicatesRead(manga, chapters, record.chapter_number, record.id)
        .then((marked) => {
          if (marked.length === 0) return;
          const ids = new Set(marked);
          setChapters((prev) => prev.map((c) => (ids.has(c.id) ? { ...c, is_read: true } : c)));
        })
        .catch(() => undefined);
    });
  });

  const goToPage = (p: number) => setPage(Math.max(1, Math.min(totalPages, p)));

  const goToChapter = (target: number, atPage: number, releaseId?: string) => {
    if (!Number.isFinite(target) || target < 0 || !chapterByNumber.has(target)) return;
    flushProgress();
    setChapter(target);
    setPage(atPage);
    const record =
      (releaseId && chapters.find((c) => c.id === releaseId)) ||
      selectChapterRelease(chapters, target, preferredGroup);
    router.replace(
      `/reader/${manga.id}?ch=${target}&page=${atPage}${record ? `&chapterId=${encodeURIComponent(record.id)}` : ''}`,
    );
  };

  const pagesPerView = effectiveLayout === 'Single page' ? 1 : 2;
  const hasNextChapter = nextChapter !== null;
  const hasPrevChapter = prevChapter !== null;
  const { shelf, loading: shelfLoading } = useLibraryState();
  const inLibrary = library.some((item) => item.id === manga.id);
  const filedAsReading = useRef(false);
  useEffect(() => {
    if (filedAsReading.current || shelfLoading || !inLibrary || !imageReady || incognito) return;
    filedAsReading.current = true;
    if (!shelf[manga.id]) void libraryActions.setShelf(manga.id, 'reading').catch(() => {});
  }, [shelfLoading, inLibrary, imageReady, incognito, shelf, manga.id]);

  const autoAdvanceCountdown = useAutoAdvanceCountdown(
    !!autoAdvance &&
      !!currentRecord &&
      !!imageReady &&
      page >= totalPages &&
      nextChapter !== null &&
      effectiveLayout !== 'Long strip',
    currentRecord?.id,
    () => {
      if (nextChapter !== null) goToChapter(nextChapter, 1, nextRelease?.id);
    },
  );

  const requestNextChapter = () => {
    if (nextChapter !== null) goToChapter(nextChapter, 1, nextRelease?.id);
  };
  const requestPrevChapter = () => {
    if (prevChapter === null) return;
    goToChapter(
      prevChapter,
      (prevRelease ?? chapterByNumber.get(prevChapter))?.page_count || 1,
      prevRelease?.id,
    );
  };

  const toggleCurrentBookmark = () => {
    if (!currentRecord) return;
    const key = currentRecord.source_chapter_key;
    const next = !isBookmarked(key);
    toggleChapterBookmark(key);
    toast({ description: next ? `Bookmarked ${title}` : `Removed the bookmark from ${title}` });
  };

  useReaderInput({
    zoomIn,
    zoomOut,
    zoomReset,
    toggleControls: () => setImmersive((v) => !v),
    autoScroll: () => {
      if (!longStripRef.current) return false;
      setAutoScrolling((v) => !v);
    },
    nextChapter: () => {
      if (nextChapter === null) return false;
      requestNextChapter();
    },
    bookmarkChapter: () => {
      if (!currentRecord) return false;
      toggleCurrentBookmark();
    },
    prevChapter: () => {
      if (prevChapter === null) return false;
      requestPrevChapter();
    },
  });

  const handleStripRelease = (index: number, streamPage: number, streamTotal: number) => {
    const record = stripStop(index);
    if (!record) return;
    if (record.id !== currentRecord?.id) {
      setChapter(record.chapter_number);
      router.replace(
        `/reader/${manga.id}?ch=${record.chapter_number}&page=${streamPage}&chapterId=${encodeURIComponent(record.id)}`,
      );
    }
    setPage(streamPage);
    if (streamTotal > 0) setObservedTotal({ chapter: record.chapter_number, total: streamTotal });
  };

  const handleStreamPosition = (streamChapter: number, streamPage: number, streamTotal: number) => {
    if (streamChapter !== chapter) {
      setChapter(streamChapter);
      // Encode page in URL so the URL-sync effect doesn't reset the newly entered chapter to page 1.
      router.replace(`/reader/${manga.id}?ch=${streamChapter}&page=${streamPage}`);
    }
    setPage(streamPage);
    if (streamTotal > 0) setObservedTotal({ chapter: streamChapter, total: streamTotal });
  };

  const chromeHidden = immersive && !chromeShown;
  const chromeWrap = immersive
    ? `fixed inset-x-0 z-30 transition-opacity duration-300 ${chromeShown ? 'opacity-100' : 'pointer-events-none opacity-0'}`
    : '';

  if (invalidChapterId)
    return (
      <div
        role="alert"
        className="fixed inset-0 z-50 grid place-content-center gap-4 bg-background p-6 text-center"
      >
        <p className="text-sm text-foreground">
          This chapter release does not belong to this title.
        </p>
        <Button onClick={() => router.replace(`/reader/${manga.id}?ch=${requestedChapter}`)}>
          Open the chapter list
        </Button>
        <Button variant="outline" onClick={() => router.push('/')}>
          Return to library
        </Button>
      </div>
    );

  const completionActions = (
    <>
      {effectiveLayout === 'Long strip' && (
        <button
          type="button"
          className="rounded border border-white/20 px-4 py-2"
          onClick={requestNextChapter}
        >
          {hasNextChapter ? `Next chapter ${nextChapter}` : 'No next chapter available'}
        </button>
      )}
      <button
        type="button"
        className="rounded border border-white/20 px-4 py-2"
        onClick={() => router.push('/')}
      >
        Return to library
      </button>
      {nextQueued && (
        <button
          type="button"
          className="rounded border border-white/20 px-4 py-2"
          onClick={() => {
            setQueue(
              queue.filter(
                (id) =>
                  id !== manga.id && id !== nextQueued.id && library.some((item) => item.id === id),
              ),
            );
            router.push(
              `/reader/${nextQueued.id}?ch=${nextQueued.currentChapter ?? 1}&page=${nextQueued.currentPage || 1}`,
            );
          }}
        >
          Read next: {nextQueued.title}
        </button>
      )}
      {missingQueued && (
        <p role="status" className="text-xs">
          Unavailable queued titles are skipped.
        </p>
      )}
    </>
  );

  return (
    <ReaderColorFilterContext.Provider value={colorFilter}>
      <div className="fixed inset-0 z-50 flex flex-col" style={{ background }}>
        <TranslationModelPrompt />
        {brightness < 100 && (
          <div
            aria-hidden
            className="pointer-events-none fixed inset-0 z-20 bg-black"
            style={{ opacity: (100 - brightness) / 100 }}
          />
        )}
        <ReaderTintOverlay tint={tint} strength={tintStrength} />
        <ReaderShortcuts />
        <LinkedSourceFallback
          mangaId={manga.id}
          chapterNumber={chapter}
          need={
            pagesError
              ? 'same'
              : chaptersLoaded && nextChapter === null && page >= totalPages
                ? 'next'
                : null
          }
        />
        <WebtoonSuggestion
          source={manga.source}
          mangaId={manga.id}
          visible={autoLongStrip}
          pagedLayout={pageLayout}
          readingDirection={readingDirection}
          base={overrideBase}
        />
        <h1 className="sr-only">
          {manga.title}, Chapter {chapter}
        </h1>
        <div
          {...chromeInteraction}
          inert={chromeHidden}
          aria-hidden={chromeHidden || undefined}
          className={immersive ? `${chromeWrap} top-0` : chromeShown ? 'relative z-30' : 'hidden'}
        >
          <ReaderHeader
            manga={manga}
            chapters={chapters}
            chapter={chapter}
            chapterId={currentRecord?.id}
            title={incognito ? `Incognito · ${title}` : title}
            currentLayout={effectiveLayout}
            onChooseLayout={chooseTitleLayout}
            zoom={zoom}
            zoomMin={ZOOM_MIN}
            zoomMax={ZOOM_MAX}
            onZoomIn={zoomIn}
            onZoomOut={zoomOut}
            onZoomReset={zoomReset}
            page={page}
            pageImageUrl={pageUrls[page - 1]}
            bookmarked={currentRecord ? isBookmarked(currentRecord.source_chapter_key) : false}
            onToggleBookmark={currentRecord ? toggleCurrentBookmark : undefined}
          />
          <div className="flex flex-wrap items-center justify-center gap-2 bg-black/80 px-3 py-1 text-xs text-white">
            {longStrip && (
              <ReaderSpeedSlider
                label="Scroll"
                settingKey="readerScrollSpeed"
                value={scrollSpeed}
                min={SCROLL_SPEED_MIN}
                max={SCROLL_SPEED_MAX}
                step={SCROLL_SPEED_STEP}
                format={formatScrollSpeed}
              />
            )}
            {longStrip && (
              <button
                type="button"
                onClick={() => setAutoScrolling((v) => !v)}
                aria-pressed={autoScrolling}
                aria-label={autoScrolling ? 'Stop auto-scrolling' : 'Start auto-scrolling'}
                title="Auto-scroll (A)"
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 transition ${
                  autoScrolling
                    ? 'border-primary/60 bg-primary/20 text-primary'
                    : 'border-white/20 text-white/70 hover:border-white/40 hover:text-white'
                }`}
              >
                {autoScrolling ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
                Auto-scroll
              </button>
            )}
            {longStrip && autoScrolling && (
              <ReaderSpeedSlider
                label="Speed"
                settingKey="readerAutoScrollSpeed"
                value={autoScrollSpeed}
                min={1}
                max={AUTO_SCROLL_PIXELS_PER_SECOND.length}
                step={1}
                format={(value) => `${value}×`}
              />
            )}
            <div className="flex items-center gap-2">
              Translation group
              <SelectMenu
                label="Translation group"
                value={currentRecord?.id ?? ''}
                onChange={(id) => {
                  const record = chapters.find((item) => item.id === id);
                  if (!record) return;
                  flushProgress();
                  setPreferredGroup(record.scanlator ?? '');
                  router.replace(
                    `/reader/${manga.id}?ch=${record.chapter_number}&page=1&chapterId=${encodeURIComponent(record.id)}`,
                  );
                }}
                options={chapters
                  .filter((record) => record.chapter_number === chapter)
                  .map((record) => ({
                    value: record.id,
                    label: record.scanlator || 'Unknown group',
                  }))}
              />
            </div>
            {preferredGroup && currentRecord && currentRecord.scanlator !== preferredGroup && (
              <span role="status">
                {preferredGroup} has no release here; using{' '}
                {currentRecord.scanlator || 'an available group'}.
              </span>
            )}
            <ReaderPersonalTools
              source={manga.source}
              mangaId={manga.id}
              chapterId={currentRecord?.id}
              page={page}
            />
          </div>
        </div>

        <ReaderContextMenu
          pageUrls={pageUrls}
          page={page}
          mangaTitle={manga.title}
          chapter={chapter}
          loadPageUrls={() => fetchPages(chapter)}
          onSetCover={(url) => void setPageAsCover(manga.id, url)}
        >
          {effectiveLayout === 'Long strip' ? (
            <LongStripViewer
              key={`${manga.id}:${preferredGroup}:${byRelease ? 'releases' : 'numbers'}`}
              manga={manga}
              ready={chapters.length > 0 && !invalidChapterId}
              startPage={page}
              {...(byRelease
                ? {
                    startChapter: Math.max(0, stopIndexOf(currentRecord)),
                    getNextChapter: nextStopAfter,
                    getChapterLabel: (i: number) => {
                      const stop = stripStop(i);
                      return stop
                        ? `Chapter ${stop.chapter_number}${stop.scanlator ? ` · ${stop.scanlator}` : ''}`
                        : '';
                    },
                    getChapterTitle: (i: number) => stripStop(i)?.name ?? '',
                    getChapterPageCount: (i: number) => stripStop(i)?.page_count ?? 0,
                    fetchPages: (i: number) => {
                      const stop = stripStop(i);
                      return stop ? pagesFor(stop) : Promise.resolve([]);
                    },
                    onPositionChange: handleStripRelease,
                    onPageReady: (i: number, p: number) => {
                      const stop = stripStop(i);
                      if (stop) onPageReady(stop.chapter_number, p);
                    },
                    getChapterIdentity: (i: number) => stripStop(i)?.id ?? '',
                  }
                : {
                    startChapter: chapter,
                    getNextChapter: nextChapterAfter,
                    getChapterTitle: (n: number) => chapterByNumber.get(n)?.name ?? `Chapter ${n}`,
                    getChapterPageCount: (n: number) => chapterByNumber.get(n)?.page_count ?? 0,
                    fetchPages,
                    onPositionChange: handleStreamPosition,
                    onPageReady,
                    getChapterIdentity: (n: number) => chapterByNumber.get(n)?.id ?? '',
                  })}
              zoom={zoom}
              pageGap={stripGap}
              autoAdvance={autoAdvance}
              completionActions={completionActions}
              releaseVersion={requestedChapterId}
              onScrollDirection={onScrollDirection}
              scrollSpeed={scrollSpeed}
              autoScrollPixelsPerSecond={autoScrolling ? autoScrollPixelsPerSecond : 0}
            />
          ) : (
            <PagedViewer
              key={currentRecord?.id ?? chapter}
              manga={manga}
              page={page}
              totalPages={totalPages}
              pageUrls={pageUrls}
              pagesPerView={pagesPerView}
              readingDirection={readingDirection}
              onPositionChange={setPage}
              hasNextChapter={hasNextChapter}
              nextChapterNumber={nextChapter ?? 0}
              onRequestNextChapter={requestNextChapter}
              hasPrevChapter={hasPrevChapter}
              prevChapterNumber={prevChapter ?? 0}
              onRequestPrevChapter={requestPrevChapter}
              zoom={zoom}
              onZoomChange={setZoom}
              offsetFirstPage={offsetFirstPage}
              onPageReady={(p) => onPageReady(chapter, p)}
              tapActions={tapActions}
              onToggleControls={toggleChrome}
              completionActions={completionActions}
              fitOverride={zoomBehavior}
              autoAdvanceSecondsLeft={autoAdvanceCountdown.secondsLeft}
              onCancelAutoAdvance={autoAdvanceCountdown.cancel}
              onLooksLikeWebtoon={() => {
                setWebtoonSeen(true);
                setWebtoonRemembered(true);
              }}
            />
          )}
        </ReaderContextMenu>

        {chaptersError && (
          <div
            role="alert"
            className="fixed inset-x-4 top-28 z-40 mx-auto max-w-md rounded-xl border border-destructive/40 bg-black/90 p-4 text-center text-sm text-white sm:top-24"
          >
            Couldn&apos;t load the chapter list.
            <button
              type="button"
              onClick={() => setChaptersRetry((value) => value + 1)}
              className="ml-2 text-primary hover:underline"
            >
              Try again
            </button>
          </div>
        )}
        {missingChapter && nearestChapter !== null && (
          <div
            role="alert"
            className="fixed inset-x-4 top-20 z-40 mx-auto max-w-md rounded-xl border border-border/60 bg-black/90 p-4 text-center text-sm text-white"
          >
            <p>This title has no chapter {chapter}.</p>
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              <button
                type="button"
                onClick={() => router.replace(`/reader/${manga.id}?ch=${nearestChapter}`)}
                className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground"
              >
                Read chapter {nearestChapter}
              </button>
              <button
                type="button"
                onClick={() => router.push(`/manga/${manga.id}`)}
                className="rounded-lg border border-white/30 px-3 py-1.5 text-xs font-medium"
              >
                See all chapters
              </button>
            </div>
          </div>
        )}
        {pagesError && !missingChapter && effectiveLayout !== 'Long strip' && (
          <div
            role="alert"
            className="fixed inset-x-4 top-28 z-40 mx-auto max-w-md rounded-xl border border-destructive/40 bg-black/90 p-4 text-center text-sm text-white sm:top-24"
          >
            Couldn&apos;t load this chapter&apos;s pages.
            <button
              type="button"
              onClick={retryPages}
              className="ml-2 text-primary hover:underline"
            >
              Try again
            </button>
          </div>
        )}

        {showPageNumber && (
          <div className="pointer-events-none fixed bottom-16 right-5 z-30 rounded-full bg-black/60 px-3 py-1 text-[11px] font-medium tabular-nums text-white/80 backdrop-blur">
            {page} / {totalPages}
          </div>
        )}

        <div
          {...chromeInteraction}
          inert={chromeHidden}
          aria-hidden={chromeHidden || undefined}
          className={immersive ? `${chromeWrap} bottom-0` : 'relative z-30'}
        >
          <ReaderProgressBar page={page} totalPages={totalPages} onSeek={goToPage} />
        </div>
      </div>
    </ReaderColorFilterContext.Provider>
  );
}
