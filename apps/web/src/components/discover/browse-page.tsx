'use client';

import { useLatest } from '@/lib/use-latest';
import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { isContentKind, type ContentKind, type FilterValue } from '@projekt-manga/types';
import { sourceKindOf } from '@/lib/content-kinds';
import {
  useMangaLibrary,
  useSources,
  useSourceBrowsePaged,
  useSourceFilters,
  useSourceCapabilities,
} from '@/lib/library-store';
import { toDisplaySource, type DisplaySource, type Manga } from '@/lib/manga-data';
import { SourceResultCard } from '@/components/discover/popular-section';
import { useVisibleSourceResults } from '@/lib/library-titles';
import { readBrowseSnapshot, saveBrowseSnapshot, type BrowseSnapshot } from '@/lib/browse-state';
import { ApiError } from '@projekt-manga/api-client';
import { FilterPanel } from '@/components/discover/filter-panel';
import { SourceChallengeNotice } from '@/components/discover/source-challenge-notice';
import { isChallengeRequired } from '@/lib/source-browser';
import { countActiveFilters, genreFilterValues, type FilterValues } from '@/lib/filter-values';
import { Search, Filter, X, Download } from 'lucide-react';
import { MangaGrid } from '@/components/manga-grid';
import { EmptyState, ErrorState, PosterGridSkeleton } from '@/components/media';
import { LoadError } from '@/components/load-error';
import {
  UninstalledSourceDialog,
  useUninstalledSourceLookup,
} from '@/components/discover/uninstalled-source-dialog';
import { formatSourceLabel } from '@/lib/source-label';
import { useInstalledExtensions } from '@/lib/extensions-store';
import { installedExtensionFor } from '@projekt-manga/types';
import { useContentPrivacy, isAdultSource } from './content-privacy';
import { sourceLanguageValues, useSourceDisplayLanguage } from '@/lib/source-display-language';
import { BackLink, PAGE_FRAME, PageHeader } from '@/components/page-shell';
import { resetPageScroll } from '@/lib/scroll-to-top';

const SORT_FILTER_KEY = 'sortBy';

/** Shared paginated browse view for Discover Popular and Latest source pages. */
export function DiscoverBrowsePage({
  browseKey,
  category,
  emptyIcon: EmptyIcon,
  defaultTitle,
  showRankBadges = false,
}: {
  browseKey: string;
  category: string;
  emptyIcon: ComponentType<{ className?: string }>;
  defaultTitle: string;
  showRankBadges?: boolean;
}) {
  const searchParams = useSearchParams();
  const rawKind = searchParams.get('kind');
  const requestedKind: ContentKind | undefined = isContentKind(rawKind) ? rawKind : undefined;
  const {
    sources,
    loading: sourcesLoading,
    error: sourcesError,
    refresh: refreshSources,
  } = useSources(requestedKind);
  const { installed } = useInstalledExtensions();
  const { manga: library } = useMangaLibrary();
  const [privacy] = useContentPrivacy();
  const displaySources = useMemo<DisplaySource[]>(
    () =>
      sources
        .map(toDisplaySource)
        .filter(
          (source) =>
            !privacy.hideAdult ||
            !isAdultSource(
              installedExtensionFor(installed, source.id)?.content_rating,
              source.isNSFW,
            ),
        ),
    [sources, installed, privacy.hideAdult],
  );
  const libraryIndex = useMemo(() => {
    const map = new Map<string, Manga>();
    for (const entry of library) {
      if (entry.inLibrary) {
        map.set(`${entry.source}\0${entry.slug}`, entry);
      }
    }
    return map;
  }, [library]);
  const requestedSource = searchParams.get('source');
  const requestedGenre = searchParams.get('genre')?.trim() || null;
  const [pendingGenre, setPendingGenre] = useState<string | null>(requestedGenre);
  const router = useRouter();

  // Read sessionStorage after mount so initial client render matches SSR HTML.
  const [usableRestore, setUsableRestore] = useState<BrowseSnapshot | null>(null);
  const [restoreChecked, setRestoreChecked] = useState(false);

  const [sourceId, setSourceId] = useState<string | null>(requestedSource);
  const [queryDraft, setQueryDraft] = useState('');
  const [query, setQuery] = useState('');
  const [showFilters, setShowFilters] = useState(false);
  const [filterValues, setFilterValues] = useState<FilterValues>({});
  const [sortValue, setSortValue] = useState<string>('');
  const lastSourceId = useRef<string | null>(sourceId);

  const restoreFor = useLatest({ category, requestedSource, requestedGenre });
  useEffect(() => {
    const { category, requestedSource, requestedGenre } = restoreFor.current;
    const snapshot = readBrowseSnapshot(browseKey, category, requestedSource);
    if (
      snapshot &&
      !requestedGenre &&
      (!requestedSource || snapshot.sourceId === requestedSource)
    ) {
      setUsableRestore(snapshot);
      lastSourceId.current = snapshot.sourceId;
      if (snapshot.sourceId) setSourceId(snapshot.sourceId);
      setFilterValues(snapshot.filterValues);
      setSortValue(snapshot.sortValue);
      setQuery(snapshot.query);
      setQueryDraft(snapshot.query);
    }
    setRestoreChecked(true);
  }, [browseKey, restoreFor]);

  useEffect(() => {
    if (restoreChecked && requestedSource) setSourceId(requestedSource);
  }, [requestedSource, restoreChecked]);

  const displaySourceIds = displaySources.map((s) => s.id).join(',');
  const isRequestedSourceMissing =
    !sourcesLoading &&
    Boolean(requestedSource) &&
    !displaySources.some((s) => s.id === requestedSource);
  const [missingDialogDismissedFor, setMissingDialogDismissedFor] = useState<string | null>(null);
  const missingDialogOpen =
    isRequestedSourceMissing &&
    Boolean(requestedSource) &&
    missingDialogDismissedFor !== requestedSource;
  const { match: missingSourceMatch } = useUninstalledSourceLookup(
    requestedSource,
    requestedKind ?? 'manga',
    isRequestedSourceMissing,
  );

  const fallbackFor = useLatest({ displaySources, sourceId, requestedSource });
  useEffect(() => {
    if (!restoreChecked) return;
    const { displaySources, sourceId, requestedSource } = fallbackFor.current;
    if (displaySources.length === 0) return;
    if (sourceId && displaySources.some((s) => s.id === sourceId)) return;
    if (requestedSource && !displaySources.some((s) => s.id === requestedSource)) return;
    setSourceId(displaySources[0].id);
  }, [displaySourceIds, fallbackFor, requestedSource, restoreChecked]);

  const browseInstalledSources = () => {
    const next = new URLSearchParams(searchParams.toString());
    next.delete('source');
    const qs = next.toString();
    router.replace(qs ? `/discover/${browseKey}?${qs}` : `/discover/${browseKey}`);
  };

  const active = displaySources.find((s) => s.id === sourceId);
  const resolvedKind: ContentKind = requestedKind ?? (active ? sourceKindOf(active) : 'manga');
  const discoverHref = `/discover?kind=${encodeURIComponent(resolvedKind)}`;
  const {
    capabilities,
    loading: capabilitiesLoading,
    error: capabilitiesError,
    retry: retryCapabilities,
  } = useSourceCapabilities(active?.id ?? null);
  const supportsBrowse = capabilities && (category !== 'latest' || capabilities.latest);
  const [displayLanguage] = useSourceDisplayLanguage(active?.id ?? null);
  const {
    filters: availableFilters,
    error: filtersError,
    loading: filtersLoading,
    retry: retryFilters,
  } = useSourceFilters(capabilities?.filters ? (active?.id ?? null) : null);

  // Reset filters only on an actual user source switch (never during initial snapshot restore).
  useEffect(() => {
    if (!restoreChecked) return;
    const current = active?.id ?? null;
    if (current === null) return;
    if (lastSourceId.current === null) {
      lastSourceId.current = current;
      return;
    }
    if (lastSourceId.current === current) return;
    lastSourceId.current = current;
    setFilterValues({});
    setSortValue('');
    setShowFilters(false);
  }, [active?.id, restoreChecked]);

  const filtersSettled =
    capabilities !== null &&
    capabilities !== undefined &&
    (!capabilities.filters || !filtersLoading);
  useEffect(() => {
    if (!pendingGenre || !active || !filtersSettled) return;
    const selection = genreFilterValues(availableFilters, pendingGenre);
    if (selection) {
      setFilterValues(selection);
    } else if (capabilities?.search) {
      setQuery(pendingGenre);
      setQueryDraft(pendingGenre);
    }
    setPendingGenre(null);
    const search = new URLSearchParams(searchParams.toString());
    search.delete('genre');
    const rest = search.toString();
    router.replace(rest ? `?${rest}` : '?', { scroll: false });
  }, [pendingGenre, active, filtersSettled, availableFilters, capabilities, router, searchParams]);

  const sortField = availableFilters.find((f) => f.value === SORT_FILTER_KEY);
  const sortOptions = (sortField?.options ?? []).filter((o) => o.value);
  const filterFields = availableFilters.filter((f) => f.value !== SORT_FILTER_KEY);

  const language = capabilities?.languageFilter
    ? sourceLanguageValues(availableFilters, displayLanguage).language
    : undefined;
  const effectiveFilters = useMemo<Record<string, FilterValue>>(() => {
    const merged: Record<string, FilterValue> = {
      ...(language ? { language } : {}),
      ...filterValues,
    };
    if (sortValue) merged[SORT_FILTER_KEY] = sortValue;
    else delete merged[SORT_FILTER_KEY];
    return merged;
  }, [filterValues, sortValue, language]);

  const restorable =
    usableRestore &&
    active?.id === usableRestore.sourceId &&
    displayLanguage === (usableRestore.displayLanguage ?? 'all') &&
    sortValue === usableRestore.sortValue &&
    query === usableRestore.query &&
    JSON.stringify(filterValues) === JSON.stringify(usableRestore.filterValues)
      ? usableRestore
      : null;

  // Keep identity stable so useSourceBrowsePaged doesn't re-run its restore effect per render.
  const restoreInitial = useMemo(
    () =>
      restorable
        ? {
            items: restorable.items,
            hasMore: restorable.hasMore,
            nextCursor: restorable.nextCursor,
          }
        : null,
    [restorable],
  );

  const languageReady = !capabilities?.languageFilter || !filtersLoading;
  const {
    items,
    itemsQueryIdentity,
    loading,
    loadingMore,
    hasMore,
    nextCursor,
    loadMoreError,
    loadMoreStalled,
    retryLoadMore,
    loadMore,
    error,
    retry,
  } = useSourceBrowsePaged(
    restoreChecked &&
      !pendingGenre &&
      capabilities &&
      languageReady &&
      (query ? capabilities.search : category !== 'latest' || capabilities.latest)
      ? (active?.id ?? null)
      : null,
    category,
    effectiveFilters,
    20,
    restoreInitial,
    query,
  );
  const { visible: visibleItems, hidden: hiddenCount } = useVisibleSourceResults(items);

  // Track continuously while on this route; Next resets scrollY to 0 before unmount cleanup.
  const lastScrollY = useRef(0);
  useEffect(() => {
    const ownPath = window.location.pathname;
    const onScroll = () => {
      if (window.location.pathname !== ownPath) return;
      lastScrollY.current = window.scrollY;
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // Two rAF frames let grid row heights settle before scrolling; cancel immediately if the
  // user starts scrolling so restoration never pulls the page back mid-scroll.
  const restoredScroll = useRef(false);
  useEffect(() => {
    if (!restorable || restoredScroll.current || items.length === 0) return;
    const target = restorable.scrollY;
    if (target <= 0) {
      restoredScroll.current = true;
      return;
    }
    let cancelled = false;
    let firstFrame = 0;
    let secondFrame = 0;
    const cancel = () => {
      cancelled = true;
      restoredScroll.current = true;
      if (firstFrame) cancelAnimationFrame(firstFrame);
      if (secondFrame) cancelAnimationFrame(secondFrame);
      window.removeEventListener('wheel', cancel, true);
      window.removeEventListener('touchstart', cancel, true);
      window.removeEventListener('pointerdown', cancel, true);
    };
    window.addEventListener('wheel', cancel, { capture: true, passive: true, once: true });
    window.addEventListener('touchstart', cancel, { capture: true, passive: true, once: true });
    window.addEventListener('pointerdown', cancel, { capture: true, passive: true, once: true });
    firstFrame = requestAnimationFrame(() => {
      if (cancelled) return;
      resetPageScroll(target);
      secondFrame = requestAnimationFrame(() => {
        if (cancelled) return;
        if (Math.abs(window.scrollY - target) > 1) {
          resetPageScroll(target);
        }
        cancel();
      });
    });
    return cancel;
  }, [items.length, restorable]);

  const writeSnapshot = useRef<() => void>(() => {});
  writeSnapshot.current = () => {
    const currentIdentity = JSON.stringify([
      active?.id ?? null,
      category,
      JSON.stringify(effectiveFilters),
      query.trim(),
    ]);
    if (!restoreChecked || items.length === 0 || itemsQueryIdentity !== currentIdentity) return;
    saveBrowseSnapshot(browseKey, {
      displayLanguage,
      sourceId: active?.id ?? null,
      category,
      query,
      sortValue,
      filterValues,
      items,
      hasMore,
      nextCursor,
      scrollY: lastScrollY.current,
    });
  };
  useEffect(() => {
    const save = () => writeSnapshot.current();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') save();
    };
    window.addEventListener('pagehide', save);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', save);
      document.removeEventListener('visibilitychange', onVisibility);
      save();
    };
  }, []);

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasMore || loading || loadingMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) loadMore();
      },
      { rootMargin: '600px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loading, loadingMore, loadMore]);

  const activeFilterCount = countActiveFilters(filterValues);
  const activeSortLabel = sortOptions.find((o) => o.value === sortValue)?.label;

  return (
    <div className={PAGE_FRAME}>
      <PageHeader
        back={<BackLink href={discoverHref}>Back to Discover</BackLink>}
        title={query ? `Results for “${query}”` : (activeSortLabel ?? defaultTitle)}
        description={
          <>
            {loading
              ? 'Loading…'
              : `${items.length}${hasMore && !loadMoreStalled ? '+' : ''} titles`}
            {active ? ` on ${active.name}` : ''}
          </>
        }
        actions={
          <>
            {capabilities?.search && (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  setQuery(queryDraft.trim());
                }}
                className="flex items-center gap-2 rounded-full border border-border/60 bg-surface/40 px-3 py-1.5 text-xs text-muted-foreground focus-within:border-primary/50"
              >
                <Search className="h-3.5 w-3.5" />
                <input
                  value={queryDraft}
                  onChange={(e) => setQueryDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && (queryDraft || query)) {
                      e.preventDefault();
                      setQueryDraft('');
                      setQuery('');
                    }
                  }}
                  aria-label="Search all titles on this source"
                  placeholder="Search this source…"
                  className="w-44 bg-transparent text-foreground outline-none placeholder:text-muted-foreground pointer-coarse:min-h-6"
                />
                {(queryDraft || query) && (
                  <button
                    type="button"
                    onClick={() => {
                      setQueryDraft('');
                      setQuery('');
                    }}
                    aria-label="Clear search"
                    className="relative after:absolute after:-inset-x-1 after:-inset-y-3 after:content-[''] hover:text-foreground"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
                <button
                  type="submit"
                  className="relative after:absolute after:-inset-x-1 after:-inset-y-3 after:content-[''] font-medium text-primary hover:opacity-80"
                >
                  Search
                </button>
              </form>
            )}
            {filterFields.length > 0 && (
              <button
                type="button"
                onClick={() => setShowFilters((v) => !v)}
                aria-expanded={showFilters}
                className={`flex h-9 items-center gap-1.5 rounded-full border px-3 text-xs transition ${
                  showFilters || activeFilterCount
                    ? 'border-primary/50 bg-primary/10 text-primary'
                    : 'border-border/60 bg-surface/40 text-muted-foreground hover:text-foreground'
                }`}
              >
                <Filter className="h-3.5 w-3.5" /> Filters
                {activeFilterCount > 0 && (
                  <span className="rounded-full bg-primary px-1.5 text-[10px] font-semibold text-primary-foreground">
                    {activeFilterCount}
                  </span>
                )}
              </button>
            )}
            {filtersError && (
              <button
                type="button"
                onClick={() => void retryFilters()}
                className="text-xs text-destructive hover:underline"
              >
                Filters unavailable · Retry
              </button>
            )}
          </>
        }
      />

      {sortOptions.length > 0 && (
        <div className="mt-5 flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSortValue('')}
            className={`rounded-full px-3 py-1.5 text-xs transition ${
              sortValue === ''
                ? 'bg-surface text-foreground ring-1 ring-primary/50'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Default
          </button>
          {sortOptions.map((o) => (
            <button
              type="button"
              key={o.value}
              onClick={() => setSortValue(o.value)}
              className={`rounded-full px-3 py-1.5 text-xs transition ${
                sortValue === o.value
                  ? 'bg-surface text-foreground ring-1 ring-primary/50'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}

      {showFilters && filterFields.length > 0 && (
        <FilterPanel
          fields={filterFields}
          values={filterValues}
          onApply={(next) => {
            setFilterValues(next);
            setShowFilters(false);
          }}
        />
      )}

      <section className="mt-8">
        {capabilitiesError && (
          <button
            type="button"
            onClick={() => void retryCapabilities()}
            className="text-xs text-destructive hover:underline"
          >
            Source options unavailable · Retry
          </button>
        )}
        {capabilities && !query && category === 'latest' && !capabilities.latest && (
          <p role="status" className="text-sm text-muted-foreground">
            This source does not support latest listings. Browse its popular titles instead.
          </p>
        )}
        {hiddenCount > 0 && (
          <p role="status" className="mb-4 text-xs text-muted-foreground">
            {hiddenCount === 1 ? '1 title' : `${hiddenCount} titles`} already in your library{' '}
            {hiddenCount === 1 ? 'is' : 'are'} hidden.
          </p>
        )}
        {isRequestedSourceMissing && requestedSource ? (
          <div className="mt-6 rounded-2xl border border-border/60 bg-card/60 p-8 text-center">
            <h2 className="text-base font-semibold text-foreground">
              {missingSourceMatch
                ? `${missingSourceMatch.sourceName} is not installed`
                : formatSourceLabel(requestedSource, sources).includes('not installed')
                  ? formatSourceLabel(requestedSource, sources)
                  : `${formatSourceLabel(requestedSource, sources)} is not installed`}
            </h2>
            <p className="mx-auto mt-2 max-w-md text-xs leading-relaxed text-muted-foreground">
              {missingSourceMatch
                ? `This source belongs to ${missingSourceMatch.extensionName} in ${missingSourceMatch.repositoryLabel}. Install the extension to browse its catalog here.`
                : 'This source is not installed on your device. Open install options to see where it belongs, or browse your installed sources instead.'}
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={() => setMissingDialogDismissedFor(null)}
                className="inline-flex items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground transition hover:bg-primary/90"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                {missingSourceMatch
                  ? `Install ${missingSourceMatch.extensionName}`
                  : 'Install options'}
              </button>
              {displaySources.length > 0 && (
                <button
                  type="button"
                  onClick={browseInstalledSources}
                  className="rounded-full border border-border/60 bg-background/60 px-4 py-2 text-xs font-medium text-foreground transition hover:bg-accent"
                >
                  Browse installed sources
                </button>
              )}
            </div>
            <UninstalledSourceDialog
              open={missingDialogOpen}
              onOpenChange={(open) => setMissingDialogDismissedFor(open ? null : requestedSource)}
              sourceId={requestedSource}
              kind={resolvedKind}
              onInstalled={() => {
                setMissingDialogDismissedFor(null);
                void refreshSources();
              }}
              onBrowseOther={displaySources.length > 0 ? browseInstalledSources : undefined}
            />
          </div>
        ) : (
          <>
            {!sourcesLoading && displaySources.length === 0 && (
              <div className="mt-6">
                {sourcesError !== null && sources.length === 0 ? (
                  <LoadError error={sourcesError} onRetry={refreshSources}>
                    Your sources didn&apos;t load.
                  </LoadError>
                ) : (
                  <div className="rounded-2xl border border-dashed border-border p-10 text-center">
                    <p className="text-sm text-muted-foreground">
                      {sources.length
                        ? 'Your installed sources are hidden by your content preferences.'
                        : 'Install a source to start browsing.'}
                    </p>
                    <Link
                      href={discoverHref}
                      className="mt-4 inline-block text-sm text-primary pointer-coarse:min-h-11"
                    >
                      {sources.length ? 'Back to Discover' : 'Browse sources'}
                    </Link>
                  </div>
                )}
              </div>
            )}
            {(loading || capabilitiesLoading) && items.length === 0 ? (
              <PosterGridSkeleton respectGridSize />
            ) : (
              // Mount all restored cards upfront so scroll restoration can reach the saved offset.
              <MangaGrid revealAtLeast={restorable ? restorable.items.length : 0}>
                {visibleItems.map((m, i) => {
                  const libraryEntry =
                    (m.slug ? libraryIndex.get(`${m.source}\0${m.slug}`) : undefined) ??
                    libraryIndex.get(`${m.source}\0${m.id}`) ??
                    null;
                  return (
                    <SourceResultCard
                      key={`${m.source}-${m.id}`}
                      sourceId={m.source}
                      item={m}
                      kind={resolvedKind}
                      libraryEntry={libraryEntry}
                      priority={i < 6}
                      rank={
                        showRankBadges && i < 3 && !query && !sortValue && activeFilterCount === 0
                          ? i + 1
                          : undefined
                      }
                    />
                  );
                })}
              </MangaGrid>
            )}
          </>
        )}

        {!loading && error !== null && items.length === 0 && (
          <ErrorState
            className="mt-12"
            title="Couldn't reach this source"
            message={
              error instanceof ApiError ? error.message : "Couldn't load titles from this source."
            }
            onRetry={retry}
          >
            {isChallengeRequired(error) && active && (
              <SourceChallengeNotice
                sourceId={active.id}
                sourceName={active.name}
                onPassed={retry}
              />
            )}
          </ErrorState>
        )}

        {!loading &&
          !capabilitiesLoading &&
          !capabilitiesError &&
          supportsBrowse &&
          error === null &&
          items.length === 0 && (
            <EmptyState
              className="mt-12"
              icon={EmptyIcon}
              description={
                query
                  ? `No titles found for “${query}” on this source.`
                  : 'No titles match these filters.'
              }
            />
          )}

        <div ref={sentinelRef} className="h-1" />

        {hasMore && !loadMoreStalled && (
          <div className="mt-10 flex justify-center">
            <button
              type="button"
              onClick={() => (loadMoreError ? retryLoadMore() : loadMore())}
              disabled={loadingMore}
              className="rounded-full border border-border/60 bg-surface/40 px-5 py-2 text-xs font-medium text-foreground transition hover:border-primary/50 hover:text-primary disabled:opacity-60"
            >
              {loadingMore
                ? 'Loading…'
                : loadMoreError
                  ? "Couldn't load more · Retry"
                  : 'Load more'}
            </button>
          </div>
        )}

        {(!hasMore || loadMoreStalled) && items.length > 0 && (
          <p className="mt-10 text-center text-xs text-muted-foreground">
            End of results — {items.length} titles.
          </p>
        )}
      </section>
    </div>
  );
}
