'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FilterValue, Mangas } from '@projekt-manga/types';
import { searchSourceMangaPage } from '@projekt-manga/api-client';
import type { DisplaySource } from '@/lib/manga-data';
import { sourceKindOf } from '@/lib/content-kinds';
import { SourceResultCard } from '@/components/discover/popular-section';
import { useVisibleSourceResults } from '@/lib/library-titles';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useScrollBehavior } from '@/lib/scroll';
import { reportError } from '@/lib/report-error';
import { scheduleSourceSearch } from '@/lib/source-search-queue';
import { appendSourcePage } from '@/lib/source-pagination';
import { useSourceFilters, useSourceCapabilities } from '@/lib/library-store';
import { sourceLanguageValues, useSourceDisplayLanguage } from '@/lib/source-display-language';
import {
  clearCrossSourceSearchCache,
  crossSourceSearchKey,
  readCrossSourceSearchCache,
  updateCrossSourceSearchScroll,
  writeCrossSourceSearchCache,
} from '@/lib/browse-state';
import { onQueryClientClear } from '@/lib/query-client';

onQueryClientClear(clearCrossSourceSearchCache);

/** Settings for the global search across every source. */
export const GLOBAL_SEARCH_RESULTS_FIRST = 'globalSearchResultsFirst';
export const GLOBAL_SEARCH_HIDE_EMPTY = 'globalSearchHideEmpty';

export type SearchOutcome = number | 'failed' | null;

/**
 * The order a global search shows its sources in. With `resultsFirst`, sources that found
 * something come first (most results first, or in the user's custom rank order when
 * `preserveRank` is true), then those still searching, then the empty ones, then the
 * failures; ties keep the user's source order. `hideEmpty` drops sources that finished with
 * nothing, but keeps failures so they can be retried.
 */
export function orderSearchSources<T extends { id: string }>(
  sources: readonly T[],
  outcomes: Readonly<Record<string, SearchOutcome>>,
  {
    resultsFirst,
    hideEmpty,
    preserveRank = false,
  }: { resultsFirst: boolean; hideEmpty: boolean; preserveRank?: boolean },
): T[] {
  const shown = hideEmpty ? sources.filter((source) => outcomes[source.id] !== 0) : [...sources];
  if (!resultsFirst) return shown;
  const rank = (outcome: SearchOutcome | undefined) =>
    typeof outcome === 'number' && outcome > 0
      ? 0
      : outcome === null || outcome === undefined
        ? 1
        : outcome === 0
          ? 2
          : 3;
  const count = (outcome: SearchOutcome | undefined) => (typeof outcome === 'number' ? outcome : 0);
  return shown.sort((a, b) => {
    const left = outcomes[a.id];
    const right = outcomes[b.id];
    const groupDiff = rank(left) - rank(right);
    if (groupDiff !== 0 || preserveRank) return groupDiff;
    return count(right) - count(left);
  });
}

/** One request's worth of results. Kept small because every page is a live scrape. */
const PAGE_SIZE = 10;
/** Fetch the next page once the reader reaches this many cards from the end — i.e. at
 * card 9 of 10, so the following batch is ready by the time they arrive at it. */
const PREFETCH_MARGIN = 1;

/**
 * Search results for a single extension, as a horizontally scrolling row. Each source
 * paginates independently: sources are separate sites with their own latency and result
 * counts, so one slow or exhausted extension never holds up the others.
 */
export function SourceSearchCarousel({
  source,
  query,
  onSettled,
}: {
  source: DisplaySource;
  query: string;
  /** Told how the first page went — a result count, or `'failed'` — once it has loaded,
   * and `null` while it is (re)loading, so a global search can order and hide sources. */
  onSettled?: (sourceId: string, outcome: number | 'failed' | null) => void;
}) {
  const {
    capabilities,
    error: capabilitiesError,
    retry: retryCapabilities,
  } = useSourceCapabilities(source.id);
  const [displayLanguage] = useSourceDisplayLanguage(source.id);
  const { filters: sourceFilters } = useSourceFilters(
    capabilities?.languageFilter ? source.id : null,
  );
  const language = capabilities?.languageFilter
    ? sourceLanguageValues(sourceFilters, displayLanguage).language
    : undefined;
  const languageFilters = useMemo(() => {
    const filters: Record<string, FilterValue> = {};
    if (language) filters.language = language;
    return filters;
  }, [language]);
  const cacheKey = useMemo(
    () => crossSourceSearchKey(source.id, query, languageFilters),
    [source.id, query, languageFilters],
  );
  const initialCached = readCrossSourceSearchCache(cacheKey);
  const [items, setItems] = useState<Mangas[]>(() => initialCached?.items ?? []);
  const { visible: visibleItems, hidden: hiddenCount } = useVisibleSourceResults(items, source.id);
  const [loading, setLoading] = useState(() => !initialCached);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(() => initialCached?.hasMore ?? false);
  const [nextCursor, setNextCursor] = useState<string | undefined>(() => initialCached?.nextCursor);
  const usedCursors = useRef(new Set<string>(initialCached?.usedCursors ?? []));
  const currentItems = useRef<Mangas[]>(initialCached?.items ?? []);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retryToken, setRetryToken] = useState(0);

  // Counts what the reader would see, so a page of only hidden library titles is "empty".
  const unsearchable = !!capabilities && !capabilities.search;
  const outcome =
    failed || capabilitiesError
      ? 'failed'
      : unsearchable
        ? 0
        : loading
          ? null
          : visibleItems.length;
  useEffect(() => {
    onSettled?.(source.id, outcome);
  }, [onSettled, source.id, outcome]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollBehavior = useScrollBehavior();
  // Guards against a slow response from a previous query appending into a newer one.
  const requestId = useRef(0);
  const loadMoreController = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    const cached = readCrossSourceSearchCache(cacheKey);
    if (cached && cached.scrollLeft > 0 && scrollRef.current) {
      scrollRef.current.scrollLeft = cached.scrollLeft;
    }
  }, [cacheKey]);

  useEffect(() => {
    const id = ++requestId.current;
    const controller = new AbortController();
    const cached = retryToken === 0 ? readCrossSourceSearchCache(cacheKey) : null;
    if (cached) {
      currentItems.current = cached.items;
      usedCursors.current = new Set(cached.usedCursors);
      setItems(cached.items);
      setHasMore(cached.hasMore);
      setNextCursor(cached.nextCursor);
      setLoading(false);
      setLoadingMore(false);
      setLoadMoreError(false);
      setFailed(false);
      return () => controller.abort();
    }
    setLoading(true);
    setLoadingMore(false);
    setItems([]);
    setHasMore(false);
    setNextCursor(undefined);
    currentItems.current = [];
    usedCursors.current = new Set();
    setLoadMoreError(false);
    setFailed(false);
    if (!capabilities?.search) {
      setLoading(!capabilities && !capabilitiesError);
      return () => controller.abort();
    }
    scheduleSourceSearch(controller.signal, () =>
      searchSourceMangaPage(
        source.id,
        { query, limit: PAGE_SIZE, filters: languageFilters },
        controller.signal,
      ),
    )
      .then((result) => {
        if (id !== requestId.current || controller.signal.aborted) return;
        currentItems.current = appendSourcePage([], result, usedCursors.current);
        setItems(currentItems.current);
        setHasMore(result.hasMore);
        setNextCursor(result.nextCursor);
        writeCrossSourceSearchCache(cacheKey, {
          items: currentItems.current,
          hasMore: result.hasMore,
          nextCursor: result.nextCursor,
          usedCursors: [...usedCursors.current],
          scrollLeft: 0,
        });
      })
      .catch(() => {
        if (id === requestId.current && !controller.signal.aborted) setFailed(true);
      })
      .finally(() => {
        if (id === requestId.current) setLoading(false);
      });
    return () => controller.abort();
  }, [source.id, query, retryToken, languageFilters, capabilities, capabilitiesError, cacheKey]);

  useEffect(
    () => () => {
      loadMoreController.current?.abort();
      loadMoreController.current = null;
    },
    [source.id, query, languageFilters, capabilities],
  );

  const loadMore = useCallback(
    (force = false) => {
      if (
        loading ||
        loadingMore ||
        loadMoreController.current ||
        !hasMore ||
        (loadMoreError && !force)
      )
        return;
      const id = requestId.current;
      const controller = new AbortController();
      loadMoreController.current = controller;
      setLoadingMore(true);
      scheduleSourceSearch(controller.signal, () =>
        searchSourceMangaPage(
          source.id,
          {
            query,
            limit: PAGE_SIZE,
            cursor: nextCursor,
            filters: languageFilters,
          },
          controller.signal,
        ),
      )
        .then((result) => {
          if (id !== requestId.current || controller.signal.aborted) return;
          // Live catalogue pages can repeat rows; a duplicate key would break rendering.
          const cursors = new Set(usedCursors.current);
          if (nextCursor) cursors.add(nextCursor);
          const merged = appendSourcePage(currentItems.current, result, cursors);
          currentItems.current = merged;
          usedCursors.current = cursors;
          setItems(merged);
          setHasMore(result.hasMore);
          setNextCursor(result.nextCursor);
          setLoadMoreError(false);
          writeCrossSourceSearchCache(cacheKey, {
            items: merged,
            hasMore: result.hasMore,
            nextCursor: result.nextCursor,
            usedCursors: [...cursors],
            scrollLeft: scrollRef.current?.scrollLeft ?? 0,
          });
        })
        .catch((error) => {
          if (id !== requestId.current || controller.signal.aborted) return;
          // Keep the results already shown, but do not hammer a source that just refused
          // this page; a new search can retry from a clean cursor.
          setLoadMoreError(true);
          reportError(error, `${source.name}: Couldn't load more results.`);
        })
        .finally(() => {
          if (loadMoreController.current === controller) loadMoreController.current = null;
          if (id === requestId.current) setLoadingMore(false);
        });
    },
    [
      source.id,
      source.name,
      query,
      nextCursor,
      hasMore,
      loadMoreError,
      loading,
      loadingMore,
      languageFilters,
      cacheKey,
    ],
  );

  // Watches how far along the row the reader has scrolled and pulls the next batch as
  // they approach the end, so paging forward never stalls on a fetch.
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    updateCrossSourceSearchScroll(cacheKey, el.scrollLeft);
    if (visibleItems.length === 0) return;
    // Measured over the cards actually rendered; the prefetch threshold below still counts
    // against everything fetched, hidden library titles included.
    const cardWidth = el.scrollWidth / visibleItems.length;
    // A collapsed or not-yet-laid-out row measures 0 wide, which makes cardWidth 0 and
    // the index below Infinity — enough to trip the prefetch and pull a page nobody can
    // see yet. Wait until it has real geometry.
    if (!Number.isFinite(cardWidth) || cardWidth <= 0) return;
    const lastVisibleIndex = Math.ceil((el.scrollLeft + el.clientWidth) / cardWidth);
    if (lastVisibleIndex >= visibleItems.length - PREFETCH_MARGIN) loadMore();
  };

  const nudge = (direction: 1 | -1) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollBy({ left: direction * el.clientWidth * 0.9, behavior: scrollBehavior });
  };

  return (
    <section className="mt-8">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <span
            className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-[10px] font-bold text-white"
            style={{ background: `color-mix(in oklch, ${source.accent} 60%, black)` }}
          >
            {source.name.slice(0, 2).toUpperCase()}
          </span>
          <h2 className="text-lg font-semibold text-foreground">{source.name}</h2>
          <span className="text-xs text-muted-foreground">
            {loading ? 'searching…' : `${items.length}${hasMore ? '+' : ''} results`}
          </span>
        </div>
        {items.length > 0 && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => nudge(-1)}
              aria-label={`Scroll ${source.name} results left`}
              className="grid h-8 w-8 place-items-center rounded-full border border-border/60 text-muted-foreground transition hover:text-foreground"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => nudge(1)}
              aria-label={`Scroll ${source.name} results right`}
              className="grid h-8 w-8 place-items-center rounded-full border border-border/60 text-muted-foreground transition hover:text-foreground"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>

      {capabilitiesError ? (
        <button
          type="button"
          onClick={() => void retryCapabilities()}
          className="mt-3 text-xs text-primary"
        >
          Source options unavailable · Retry
        </button>
      ) : capabilities && !capabilities.search ? (
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          This source does not support searching.
        </p>
      ) : failed ? (
        <div className="mt-3 flex items-center gap-3 text-xs text-muted-foreground">
          <p>{source.name} couldn&apos;t be reached for this search.</p>
          <button
            type="button"
            onClick={() => setRetryToken((value) => value + 1)}
            className="font-medium text-primary hover:opacity-80"
          >
            Try again
          </button>
        </div>
      ) : (
        <>
          {!loading && items.length === 0 && (
            <p role="status" className="mt-3 text-sm text-muted-foreground">
              No matches from {source.name}.
            </p>
          )}
          {!loading && hiddenCount > 0 && (
            <p role="status" className="mt-3 text-sm text-muted-foreground">
              {hiddenCount === 1 ? '1 title' : `${hiddenCount} titles`} already in your library{' '}
              {hiddenCount === 1 ? 'is' : 'are'} hidden.
            </p>
          )}
          <div
            ref={scrollRef}
            onScroll={onScroll}
            className="mt-4 flex gap-5 overflow-x-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {loading
              ? Array.from({ length: 6 }, (_, i) => (
                  <div key={i} className="w-36 shrink-0 animate-pulse">
                    <div className="aspect-2/3 w-full rounded-xl bg-muted" />
                    <div className="mt-2 h-3 w-3/4 rounded bg-muted" />
                  </div>
                ))
              : visibleItems.map((m) => (
                  <div key={`${m.source}-${m.id}`} className="w-36 shrink-0">
                    <SourceResultCard sourceId={source.id} item={m} kind={sourceKindOf(source)} />
                  </div>
                ))}
            {loadingMore && (
              <div className="w-36 shrink-0 animate-pulse">
                <div className="aspect-2/3 w-full rounded-xl bg-muted" />
              </div>
            )}
          </div>
          {loadMoreError && (
            <button
              type="button"
              onClick={() => loadMore(true)}
              className="mt-2 text-xs font-medium text-primary hover:underline"
            >
              Couldn&apos;t load more results · Retry
            </button>
          )}
        </>
      )}
    </section>
  );
}
