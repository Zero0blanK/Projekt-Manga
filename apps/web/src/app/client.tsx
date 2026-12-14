'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { getAllMangaLinks, type HistoryEntry } from '@projekt-manga/api-client';
import { CONTENT_KIND_VALUES, isContentKind, type ContentKind } from '@projekt-manga/types';
import type { Manga } from '@/lib/manga-data';
import { KIND_META, kindOf } from '@/lib/content-kinds';
import { DEFAULT_CATEGORY_KIND, categoryMembersForKind } from '@/lib/category-names';
import { useMangaLibrary, useLibraryState } from '@/lib/library-store';
import { useAppState, useSetting } from '@/lib/app-store';
import { SHOW_RECENTLY_UPDATED } from '@/lib/library-layout';
import { SegmentedTabs, type SegmentedTabOption } from '@/components/media';
import { filtersForKind, shelfOf as resolveShelf } from '@/components/library/constants';
import { FilterPills } from '@/components/library/filter-pills';
import { ViewToggle } from '@/components/library/view-toggle';
import { SortMenu } from '@/components/library/sort-menu';
import { UpdateLibraryButton } from '@/components/library/update-library-button';
import { ContinueReadingHero } from '@/components/library/continue-reading-hero';
import { ReadingGoalProgress } from '@/components/library/reading-goal';
import { LibraryGrid } from '@/components/library/library-grid';
import { LibraryFilterMenu } from '@/components/library/library-filter-menu';
import {
  NO_LIBRARY_FILTERS,
  parseLibraryFilters,
  passesLibraryFilters,
} from '@/lib/library-filters';
import { useDownloadRows } from '@/components/downloads/row-data';
import { RecentlyUpdatedRail } from '@/components/library/recently-updated-rail';
import { EmptyState, PAGE_FRAME, PageHeader } from '@/components/page-shell';
import { LibraryMoreMenu } from '@/components/library/library-more-menu';
import { LoadError } from '@/components/load-error';
import { MangaGridSkeleton } from '@/components/skeletons';
import { creditLinkedReading, mostRecentlyReadLibraryManga } from '@/lib/recent-reading';
import { isStarted } from '@/lib/library-update';
import { LibrarySelectionBar, parseDensity } from '@/components/library/library-tools';
import { useProfilePreference } from '@/lib/profile-preferences';
import { useCurrentUser } from '@/lib/session-resource';
import { useHistory } from '@/lib/shared-queries';
import { useQuery } from '@tanstack/react-query';
import { queryClient, queryKeys } from '@/lib/query-client';

export const LIBRARY_KIND_STORAGE_KEY = 'library-kind';

/** Reads the last-used Library kind from localStorage, falling back to the default kind. */
export function readRememberedLibraryKind(): ContentKind {
  if (typeof window === 'undefined') return DEFAULT_CATEGORY_KIND;
  try {
    const stored = window.localStorage.getItem(LIBRARY_KIND_STORAGE_KEY);
    return isContentKind(stored) ? stored : DEFAULT_CATEGORY_KIND;
  } catch {
    return DEFAULT_CATEGORY_KIND;
  }
}

export function rememberLibraryKind(kind: ContentKind): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LIBRARY_KIND_STORAGE_KEY, kind);
  } catch {
    // Storage may be unavailable in private browsing.
  }
}

const progressOf = (m: Manga) => m.progress ?? 0;
const unreadOf = (m: Manga) => Math.max(0, m.chapters - Math.round((m.progress ?? 0) * m.chapters));

/** The unified library at `/`, showing one media kind at a time via `?kind=`. */
export function LibraryPageClient({ kind: initialKind }: { kind?: ContentKind } = {}) {
  const router = useRouter();
  const [kind, setKind] = useState<ContentKind>(initialKind ?? DEFAULT_CATEGORY_KIND);
  const [explicitUrlKind, setExplicitUrlKind] = useState<ContentKind | null>(initialKind ?? null);
  const meta = KIND_META[kind];
  const showRecentlyUpdated = useSetting(SHOW_RECENTLY_UPDATED, false) === true;
  // Settings › Appearance › Library page.
  const showStats = useSetting('showLibraryStats', true) !== false;
  const continueSetting = useSetting('showContinueReading', true) !== false;
  const showContinueReading = meta.continueHero && continueSetting;
  const [filter, setFilter] = useState<string>('all');
  const { user, loading: sessionLoading } = useCurrentUser();
  const owner = user?.id ?? 'anonymous';
  const [selected, setSelected] = useState<string[]>([]);
  const [actionsRequest, setActionsRequest] = useState(0);
  const [density] = useProfilePreference('library-density', parseDensity, 'comfortable');

  // Read `?kind=` from location rather than `useSearchParams()` so `/` can render without a
  // Suspense boundary and stays hydration-safe; also sync on browser Back/Forward.
  const syncKindFromLocation = useCallback(() => {
    if (typeof window === 'undefined') return;
    const urlKind = new URLSearchParams(window.location.search).get('kind');
    if (isContentKind(urlKind)) {
      setKind(urlKind);
      setExplicitUrlKind(urlKind);
      rememberLibraryKind(urlKind);
    } else if (initialKind) {
      setKind(initialKind);
      setExplicitUrlKind(initialKind);
    } else {
      setExplicitUrlKind(null);
      setKind(readRememberedLibraryKind());
    }
  }, [initialKind]);

  useEffect(() => {
    syncKindFromLocation();
    window.addEventListener('popstate', syncKindFromLocation);
    return () => window.removeEventListener('popstate', syncKindFromLocation);
  }, [syncKindFromLocation]);

  // Linked sources: reading on one counts as reading its library entry. A failed link
  // lookup just leaves history as it is, and failed history only costs the featured card.
  const { data: rawHistory, isError: historyFailed } = useHistory();
  const { data: linkGroups } = useQuery(
    {
      queryKey: [...queryKeys.mangaLinks, owner],
      queryFn: ({ signal }) => getAllMangaLinks(signal).catch(() => []),
      enabled: !sessionLoading,
    },
    queryClient,
  );
  const history = useMemo(() => {
    if (sessionLoading) return null;
    if (historyFailed) return [];
    if (!rawHistory) return null;
    // Links only move credit from a linked title to its library entry, so the card shows
    // from history straight away and follows the links once they arrive. Waiting for them
    // hid Continue reading for as long as the server was slow to answer them (during a
    // library update, say), on desktop too, where history itself is local.
    return creditLinkedReading(rawHistory, linkGroups ?? []);
  }, [sessionLoading, historyFailed, rawHistory, linkGroups]);
  const historyRows = history;

  const sort = useAppState((s) => s.sort);
  const sortDir = useAppState((s) => s.sortDir);
  const view = useAppState((s) => s.view);
  const categoryMembers = useAppState((s) => categoryMembersForKind(s, kind));
  const { manga: wholeLibrary, loading, filling, error: libraryError, refresh } = useMangaLibrary();

  const countByKind = useMemo(() => {
    const counts = Object.fromEntries(CONTENT_KIND_VALUES.map((k) => [k, 0])) as Record<
      ContentKind,
      number
    >;
    for (const item of wholeLibrary) {
      const itemKind = kindOf(item);
      counts[itemKind] = (counts[itemKind] ?? 0) + 1;
    }
    return counts;
  }, [wholeLibrary]);

  const nonEmptyKinds = useMemo(
    () => CONTENT_KIND_VALUES.filter((k) => countByKind[k] > 0),
    [countByKind],
  );

  // If only one kind has titles and no other kind was explicitly requested in the URL,
  // avoid stranding the user on an empty remembered kind when the switch is hidden.
  useEffect(() => {
    if (loading || explicitUrlKind !== null) return;
    if (nonEmptyKinds.length === 1 && countByKind[kind] === 0) {
      setKind(nonEmptyKinds[0]);
      setFilter('all');
      setSelected([]);
    }
  }, [loading, explicitUrlKind, nonEmptyKinds, countByKind, kind]);

  const showKindSwitch =
    nonEmptyKinds.length > 1 ||
    (explicitUrlKind !== null && !nonEmptyKinds.includes(explicitUrlKind));

  const kindOptions: SegmentedTabOption<ContentKind>[] = useMemo(
    () =>
      CONTENT_KIND_VALUES.map((value) => ({
        value,
        label: KIND_META[value].label,
        icon: KIND_META[value].icon,
        count: countByKind[value],
      })),
    [countByKind],
  );

  const changeKind = (next: ContentKind) => {
    if (next === kind) return;
    setKind(next);
    setExplicitUrlKind(next);
    setFilter('all');
    setSelected([]);
    rememberLibraryKind(next);
    if (typeof window !== 'undefined') {
      const search = new URLSearchParams(window.location.search);
      search.set('kind', next);
      const nextUrl = `${window.location.pathname}?${search.toString()}`;
      if (typeof router.replace === 'function') {
        router.replace(nextUrl, { scroll: false });
      } else {
        window.history.replaceState(null, '', nextUrl);
      }
    }
  };

  const mangaLibrary = useMemo(
    () => wholeLibrary.filter((m) => kindOf(m) === kind),
    [wholeLibrary, kind],
  );
  const { shelf, bookmarks } = useLibraryState();

  const kindBookmarkCount = useMemo(() => {
    const ids = new Set(mangaLibrary.map((m) => m.id));
    return bookmarks.filter((id) => ids.has(id)).length;
  }, [bookmarks, mangaLibrary]);

  const shelfOf = (m: Manga) => resolveShelf(m, shelf);

  const reading = mangaLibrary.filter((m) => shelfOf(m) === 'reading');

  const kindFilters = useMemo(() => filtersForKind(kind), [kind]);
  const isShelfFilter = filter === 'all' || kindFilters.some((f) => f.value === filter);

  // When each title was last opened, for the "Last Read" sort. Titles never read sort last.
  const lastReadAt = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of history ?? []) {
      if (!entry.manga_id) continue;
      const parsed = Date.parse(entry.last_read);
      const at = Number.isFinite(parsed) ? parsed : Date.parse(entry.read_at);
      if (Number.isFinite(at) && at > (map.get(entry.manga_id) ?? -Infinity))
        map.set(entry.manga_id, at);
    }
    return map;
  }, [history]);

  // Opened and not finished, from history: a part-watched episode counts, unlike progress alone.
  const inProgressCount = mangaLibrary.filter((m) => isStarted(m, lastReadAt.has(m.id))).length;

  // Quick filters that combine with the shelf/category pills.
  const [onlyUnread, setOnlyUnread] = useState(false);
  const [onlyDownloaded, setOnlyDownloaded] = useState(false);
  const [libraryFilters, setLibraryFilters] = useProfilePreference(
    'library-filters',
    parseLibraryFilters,
    NO_LIBRARY_FILTERS,
  );
  const { completed: completedDownloads } = useDownloadRows();
  const downloadedIds = useMemo(
    () => new Set(completedDownloads.map((row) => row.mangaId)),
    [completedDownloads],
  );
  const visible = useMemo(() => {
    const list = mangaLibrary.filter((m) => {
      if (onlyUnread && unreadOf(m) === 0) return false;
      if (meta.supportsChapterDownloads && onlyDownloaded && !downloadedIds.has(m.id)) return false;
      if (!passesLibraryFilters(m, libraryFilters)) return false;
      if (isShelfFilter) return filter === 'all' || resolveShelf(m, shelf) === filter;
      return (categoryMembers[filter] ?? []).includes(m.id);
    });
    const sorted = [...list];
    const compare = (a: Manga, b: Manga) => {
      if (sort === 'title') return a.title.localeCompare(b.title);
      if (sort === 'rating') return (b.rating ?? 0) - (a.rating ?? 0);
      if (sort === 'progress') return progressOf(b) - progressOf(a);
      if (sort === 'lastRead')
        return (lastReadAt.get(b.id) ?? -Infinity) - (lastReadAt.get(a.id) ?? -Infinity);
      return +new Date(b.updatedAt) - +new Date(a.updatedAt);
    };
    const flip = sortDir === 'asc' ? -1 : 1;
    sorted.sort((a, b) => flip * compare(a, b));
    return sorted;
  }, [
    mangaLibrary,
    filter,
    isShelfFilter,
    sort,
    sortDir,
    shelf,
    categoryMembers,
    lastReadAt,
    onlyUnread,
    onlyDownloaded,
    meta.supportsChapterDownloads,
    libraryFilters,
    downloadedIds,
  ]);

  const featured =
    history === null
      ? null
      : (mostRecentlyReadLibraryManga(history, mangaLibrary) ?? reading[0] ?? mangaLibrary[0]);
  const recentRead =
    featured && history
      ? history.reduce<HistoryEntry | null>((latest, entry) => {
          if (
            entry.manga_id !== featured.id &&
            (entry.source !== featured.source || entry.manga_slug !== featured.slug)
          )
            return latest;
          const parsed = Date.parse(entry.last_read);
          const timestamp = Number.isFinite(parsed) ? parsed : Date.parse(entry.read_at);
          const previous = latest ? Date.parse(latest.last_read) : -Infinity;
          const latestTimestamp = Number.isFinite(previous)
            ? previous
            : latest
              ? Date.parse(latest.read_at)
              : -Infinity;
          return Number.isFinite(timestamp) && timestamp > latestTimestamp ? entry : latest;
        }, null)
      : null;

  const unitsLower = meta.units.toLowerCase();

  return (
    <div className="flex min-w-0">
      <div className={`${PAGE_FRAME} flex-1`}>
        {showKindSwitch && (
          <div className="mb-4">
            <SegmentedTabs
              label="Media kind"
              options={kindOptions}
              value={kind}
              onChange={changeKind}
            />
          </div>
        )}
        {/* The shelves and categories lead the page; the title and the list's controls
            (sort, filters, view, update, more) share the row below, controls on the right. */}
        <FilterPills filter={filter} onChange={setFilter} kind={kind} />
        <div className="mt-6 sm:mt-8">
          <PageHeader
            title={meta.libraryTitle}
            description={
              // Counts of 0 while the library is still arriving (slow on a slow connection)
              // read as an empty library.
              loading && mangaLibrary.length === 0 ? (
                <p role="status">Loading your library…</p>
              ) : !showStats ? undefined : filling ? (
                <p role="status">
                  <span className="text-foreground">{mangaLibrary.length}</span> titles so far ·
                  loading the rest…
                </p>
              ) : (
                <p>
                  <span className="text-foreground">{mangaLibrary.length}</span>{' '}
                  {mangaLibrary.length === 1 ? 'title' : 'titles'} ·{' '}
                  <span className="text-foreground">{inProgressCount}</span> in progress ·{' '}
                  <Link
                    href="/bookmarks"
                    className="text-foreground underline decoration-border underline-offset-4 hover:text-primary"
                  >
                    {kindBookmarkCount} bookmarked
                  </Link>
                </p>
              )
            }
            actions={
              // Only the list's own controls; places elsewhere (bookmarks, upcoming, migrate,
              // local comics) are in the More menu.
              <div className="-mx-4 flex max-w-[calc(100%+2rem)] items-center gap-2 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:max-w-full sm:flex-wrap sm:overflow-visible sm:px-0 [&::-webkit-scrollbar]:hidden [&>*]:shrink-0">
                <SortMenu kind={kind} />
                {mangaLibrary.length > 0 && (
                  <LibraryFilterMenu
                    library={mangaLibrary}
                    filters={libraryFilters}
                    onChange={setLibraryFilters}
                    quick={[
                      {
                        label: meta.unreadLabel,
                        description: `Show only titles with ${meta.unreadLabel.toLowerCase()} ${unitsLower}`,
                        on: onlyUnread,
                        set: setOnlyUnread,
                      },
                      ...(meta.supportsChapterDownloads
                        ? [
                            {
                              label: 'Downloaded',
                              description: `Show only titles with downloaded ${unitsLower}`,
                              on: onlyDownloaded,
                              set: setOnlyDownloaded,
                            },
                          ]
                        : []),
                    ]}
                  />
                )}
                <ViewToggle />
                {/* With nothing in the library there is nothing to update; finding a first title
                is the one useful next step. A kind whose Discover isn't in the navigation
                keeps the way there in view regardless. */}
                {(mangaLibrary.length === 0 || !meta.discoverInNav) && (
                  <Link
                    href={meta.discoverHref}
                    className="rounded-full bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground"
                  >
                    {meta.findLabel}
                  </Link>
                )}
                {mangaLibrary.length > 0 && <UpdateLibraryButton kind={kind} />}
                {meta.hasReadingGoal && historyRows && (
                  <ReadingGoalProgress history={historyRows} compact />
                )}
                <LibraryMoreMenu library={mangaLibrary} kind={kind} />
              </div>
            }
          />
        </div>

        {showContinueReading &&
          (featured ? (
            <ContinueReadingHero manga={featured} recentRead={recentRead ?? undefined} />
          ) : loading || (mangaLibrary.length > 0 && historyRows === undefined) ? (
            <div
              aria-hidden
              className="mt-8 h-48 animate-pulse rounded-2xl border border-border/40 bg-surface/40 sm:h-52"
            />
          ) : null)}

        <LibrarySelectionBar
          manga={mangaLibrary}
          visible={visible}
          selected={selected}
          setSelected={setSelected}
          refresh={refresh}
          actionsRequest={actionsRequest}
          kind={kind}
        />

        <div className="mt-10">
          <div className="mb-4 flex items-baseline justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-[0.14em] text-muted-foreground">
              {kindFilters.find((f) => f.value === filter)?.label ?? filter} Titles
            </h2>
            <span className="text-xs text-muted-foreground">
              {loading ? 'Loading…' : `Showing ${visible.length}`}
            </span>
          </div>

          {loading && mangaLibrary.length === 0 ? (
            <MangaGridSkeleton />
          ) : libraryError && mangaLibrary.length === 0 ? (
            <LoadError error={libraryError} onRetry={refresh}>
              Your library didn&apos;t load.
            </LoadError>
          ) : !loading && mangaLibrary.length === 0 ? (
            <EmptyState>
              Your library is empty — add a title from{' '}
              <Link href={meta.discoverHref} className="text-primary hover:opacity-80">
                {meta.discoverLabel}
              </Link>{' '}
              to get started.
            </EmptyState>
          ) : (
            <LibraryGrid
              manga={visible}
              view={view}
              onShowAll={() => setFilter('all')}
              selected={selected}
              onSelect={(id) => {
                if (!selected.length) setActionsRequest((value) => value + 1);
                setSelected((ids) =>
                  ids.includes(id) ? ids.filter((v) => v !== id) : [...ids, id],
                );
              }}
              onContextOpen={() => setSelected([])}
              density={density}
              kind={kind}
              resetKey={[
                kind,
                filter,
                sort,
                sortDir,
                view,
                onlyUnread,
                onlyDownloaded,
                JSON.stringify(libraryFilters),
              ].join('|')}
            />
          )}
        </div>
      </div>

      {/* Settings › Library › Show Recently Updated; off unless turned on. */}
      {showRecentlyUpdated && <RecentlyUpdatedRail kind={kind} />}
    </div>
  );
}
