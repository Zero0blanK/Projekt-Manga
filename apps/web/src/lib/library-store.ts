'use client';
import { useLatest } from '@/lib/use-latest';
import { mergeSourceResults } from './source-results';
import { appendSourcePage, StalledSourcePageError } from './source-pagination';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getManga,
  getLibraryState as apiGetLibraryState,
  updateLibraryState as apiUpdateLibraryState,
  getSources,
  getSourceMangaPage,
  searchSourceMangaPage,
  getAllSourceCapabilities,
  getSourceCapabilities,
  getSourceFilters,
  setMangaInLibrary,
  ApiError,
  type LibraryState as ApiLibraryState,
  type ShelfStatus as ApiShelfStatus,
  type SourceSummary,
  type UpdateLibraryStatePayload,
} from '@projekt-manga/api-client';
import { toast } from '@/hooks/use-toast';
import type {
  ContentKind,
  Mangas,
  MangaFilter,
  FilterValue,
  SourceCapabilities,
} from '@projekt-manga/types';
import { sourceKindOf } from './content-kinds';
import { formatSourceLabel } from './source-label';
import { fromMangaListItem, type Manga } from './manga-data';
import type { ShelfStatus } from './app-store';
import { queryClient, queryKeys } from './query-client';
import { reportError } from './report-error';
import { staticDataQueries } from './startup-static-data';
import { isLibraryFilling, isShowingSavedLibrary, setLibraryFilling } from './offline-library';
import { FIRST_LIBRARY_PAGE } from './library-preload';

const EMPTY_MANGA: Manga[] = [];
const EMPTY_LIBRARY_STATE: ApiLibraryState[] = [];
const EMPTY_SOURCES: SourceSummary[] = [];

// Report empty values until after first effect so client hydration matches SSR HTML.
function useHydrated(): boolean {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return hydrated;
}

/** Fetches the library progressively on initial load so pages appear as they arrive. */
export async function fetchLibraryProgressively(
  client: ReturnType<typeof useQueryClient>,
  signal: AbortSignal,
): Promise<Manga[]> {
  const showing = client.getQueryData<Manga[]>(queryKeys.mangaLibrary);
  const progressive = showing === undefined || showing.length === 0 || isLibraryFilling();
  setLibraryFilling(progressive);
  try {
    const items = await getManga({}, signal, {
      firstPageSize: FIRST_LIBRARY_PAGE,
      onPage: progressive
        ? (soFar) => {
            if (signal.aborted || isShowingSavedLibrary()) return;
            client.setQueryData(queryKeys.mangaLibrary, soFar.map(fromMangaListItem));
          }
        : undefined,
    });
    setLibraryFilling(false);
    return items.map(fromMangaListItem);
  } catch (error) {
    const aborted =
      signal.aborted ||
      (error instanceof DOMException && error.name === 'AbortError') ||
      (error instanceof Error && error.name === 'AbortError');
    if (!aborted) setLibraryFilling(false);
    throw error;
  }
}

export function useMangaLibrary() {
  const hydrated = useHydrated();
  const client = useQueryClient();
  const { data, isPending, isFetching, error } = useQuery({
    queryKey: queryKeys.mangaLibrary,
    queryFn: ({ signal }) => fetchLibraryProgressively(client, signal),
  });

  return {
    manga: hydrated ? (data ?? EMPTY_MANGA) : EMPTY_MANGA,
    loading: !hydrated || isPending,
    filling: hydrated && !isPending && isFetching && isLibraryFilling() && !isShowingSavedLibrary(),
    fetching: isFetching,
    error,
    refresh: () => client.invalidateQueries({ queryKey: queryKeys.mangaLibrary }),
  };
}

export function useSources(kind?: ContentKind) {
  const hydrated = useHydrated();
  const { data, isPending, error, refetch } = useQuery({
    ...staticDataQueries.sources,
  });
  const all = hydrated ? (data ?? EMPTY_SOURCES) : EMPTY_SOURCES;
  const sources = useMemo(
    () => (kind ? all.filter((source) => sourceKindOf(source) === kind) : all),
    [all, kind],
  );

  return {
    sources,
    loading: !hydrated || isPending,
    error,
    refresh: () => refetch(),
  };
}

function sourceDisplayLabel(sourceId: string): string {
  const cached = queryClient.getQueryData<SourceSummary[]>(queryKeys.sources);
  return formatSourceLabel(sourceId, cached);
}

export function reportSourceFailure(error: unknown, sourceLabel: string): void {
  reportError(error, `${sourceLabel} didn't load.`);
}

export type TaggedMangas = Mangas & { sourceName: string };

/** Browses one or more sources in parallel for `category` and merges tagged results. */
export function useSourceBrowse(
  sourceIds: string[],
  category: string,
  filters?: Record<string, FilterValue>,
) {
  const { sources } = useSources();

  const { data, isFetching, error } = useQuery({
    queryKey: queryKeys.sourceBrowse(sourceIds, category, filters ?? {}),
    enabled: sourceIds.length > 0,
    queryFn: async () => {
      const outcomes = await Promise.allSettled(
        sourceIds.map((id) =>
          getSourceMangaPage(id, { category, filters }).then((page) => page.items),
        ),
      );

      outcomes.forEach((outcome, index) => {
        if (outcome.status === 'rejected') {
          reportSourceFailure(outcome.reason, sourceDisplayLabel(sourceIds[index]));
        }
      });

      const fulfilled = outcomes.filter(
        (o): o is PromiseFulfilledResult<Mangas[]> => o.status === 'fulfilled',
      );
      if (fulfilled.length === 0 && outcomes.length > 0) {
        throw (outcomes[0] as PromiseRejectedResult).reason;
      }
      return fulfilled.flatMap((o) => o.value);
    },
  });

  // Tag after queryFn so cached rows don't go stale if sources load after the catalog.
  const items: TaggedMangas[] = useMemo(() => {
    return mergeSourceResults([], data ?? []).map((m) => ({
      ...m,
      sourceName: formatSourceLabel(m.source, sources),
    }));
  }, [data, sources]);

  return { items, loading: isFetching, error };
}

interface SourceBrowseCacheEntry {
  items: Mangas[];
  hasMore: boolean;
  nextCursor?: string;
  usedCursors: string[];
  cachedAt: number;
}

const SOURCE_BROWSE_CACHE_MAX = 30;
const SOURCE_BROWSE_CACHE_TTL_MS = 3 * 60_000;
const SOURCE_BROWSE_CACHE_SENTINEL = ['source-browse', '__paged_cache_epoch__'] as const;
const sourceBrowseCache = new Map<string, SourceBrowseCacheEntry>();

function ensureSourceBrowseCacheValid(): void {
  const state = queryClient.getQueryState(SOURCE_BROWSE_CACHE_SENTINEL);
  if (!state || state.data !== true || state.isInvalidated) {
    sourceBrowseCache.clear();
  }
}

function readSourceBrowseCache(key: string): SourceBrowseCacheEntry | null {
  ensureSourceBrowseCacheValid();
  const entry = sourceBrowseCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > SOURCE_BROWSE_CACHE_TTL_MS) {
    sourceBrowseCache.delete(key);
    return null;
  }
  // Refresh LRU recency.
  sourceBrowseCache.delete(key);
  sourceBrowseCache.set(key, entry);
  return entry;
}

function writeSourceBrowseCache(
  key: string,
  entry: Omit<SourceBrowseCacheEntry, 'cachedAt'>,
): void {
  ensureSourceBrowseCacheValid();
  queryClient.setQueryData(SOURCE_BROWSE_CACHE_SENTINEL, true);
  sourceBrowseCache.delete(key);
  sourceBrowseCache.set(key, { ...entry, cachedAt: Date.now() });
  while (sourceBrowseCache.size > SOURCE_BROWSE_CACHE_MAX) {
    const oldest = sourceBrowseCache.keys().next().value;
    if (oldest === undefined) break;
    sourceBrowseCache.delete(oldest);
  }
}

export function clearSourceBrowseCache(): void {
  sourceBrowseCache.clear();
}

/** Cursor-paginated single-source browse hook with optional initial snapshot restoration. */
export function useSourceBrowsePaged(
  sourceId: string | null,
  category: string,
  filters: Record<string, FilterValue>,
  pageSize = 20,
  initial?: { items: Mangas[]; hasMore: boolean; nextCursor?: string } | null,
  searchQuery = '',
) {
  const [items, setItems] = useState<Mangas[]>(initial?.items ?? []);
  const [itemsQueryIdentity, setItemsQueryIdentity] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(initial?.hasMore ?? false);
  const [nextCursor, setNextCursor] = useState<string | undefined>(initial?.nextCursor);
  const usedCursors = useRef(new Set<string>());
  const currentItems = useRef<Mangas[]>([]);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [loadMoreStalled, setLoadMoreStalled] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const filtersKey = JSON.stringify(filters ?? {});
  const query = searchQuery.trim();
  const queryIdentity = JSON.stringify([sourceId, category, filtersKey, query]);
  const requestId = useRef(0);
  const loadMoreController = useRef<AbortController | null>(null);
  const pendingRestore = useRef(initial ?? null);
  const hasLoadedOnce = useRef(false);
  const [retryToken, setRetryToken] = useState(0);

  // Adopt sessionStorage-restored results after mount (before the fetch effect below runs).
  useEffect(() => {
    if (initial && !hasLoadedOnce.current) pendingRestore.current = initial;
  }, [initial]);

  const filtersRef = useLatest(filters);
  useEffect(() => {
    const filters = filtersRef.current;
    if (!sourceId) {
      // Bump requestId so an aborting request cannot overwrite the cleared state.
      requestId.current += 1;
      setItems([]);
      setItemsQueryIdentity(null);
      setHasMore(false);
      setLoading(false);
      setLoadingMore(false);
      setError(null);
      return;
    }
    let bypassCache = false;
    if (pendingRestore.current) {
      const restored = pendingRestore.current;
      pendingRestore.current = null;
      if (restored.items.length > 0 && (!restored.hasMore || restored.nextCursor)) {
        hasLoadedOnce.current = true;
        currentItems.current = mergeSourceResults([], restored.items);
        setItems(currentItems.current);
        usedCursors.current = new Set();
        setItemsQueryIdentity(queryIdentity);
        setHasMore(restored.hasMore);
        setNextCursor(restored.nextCursor);
        setLoadMoreError(false);
        setLoadMoreStalled(false);
        writeSourceBrowseCache(queryIdentity, {
          items: currentItems.current,
          hasMore: restored.hasMore,
          nextCursor: restored.nextCursor,
          usedCursors: [],
        });
        return;
      }
      // An invalid/legacy snapshot (e.g. pageable without a cursor) must refetch cleanly.
      bypassCache = true;
    }
    if (!bypassCache) {
      const cached = readSourceBrowseCache(queryIdentity);
      if (cached) {
        hasLoadedOnce.current = true;
        requestId.current += 1;
        currentItems.current = cached.items;
        setItems(cached.items);
        usedCursors.current = new Set(cached.usedCursors);
        setItemsQueryIdentity(queryIdentity);
        setHasMore(cached.hasMore);
        setNextCursor(cached.nextCursor);
        setLoading(false);
        setLoadingMore(false);
        setLoadMoreError(false);
        setLoadMoreStalled(false);
        setError(null);
        return;
      }
    }
    hasLoadedOnce.current = true;
    const id = ++requestId.current;
    const controller = new AbortController();
    setLoading(true);
    setItems([]);
    setItemsQueryIdentity(null);
    setHasMore(false);
    setNextCursor(undefined);
    usedCursors.current = new Set();
    currentItems.current = [];
    setLoadMoreError(false);
    setLoadMoreStalled(false);
    setError(null);
    (query
      ? searchSourceMangaPage(sourceId, { query, filters, limit: pageSize }, controller.signal)
      : getSourceMangaPage(sourceId, { category, filters, limit: pageSize }, controller.signal)
    )
      .then((result) => {
        if (id !== requestId.current || controller.signal.aborted) return;
        currentItems.current = appendSourcePage([], result, usedCursors.current);
        setItems(currentItems.current);
        setItemsQueryIdentity(queryIdentity);
        setHasMore(result.hasMore);
        setNextCursor(result.nextCursor);
        writeSourceBrowseCache(queryIdentity, {
          items: currentItems.current,
          hasMore: result.hasMore,
          nextCursor: result.nextCursor,
          usedCursors: [...usedCursors.current],
        });
      })
      .catch((err) => {
        if (id !== requestId.current || controller.signal.aborted) return;
        setHasMore(false);
        setError(err);
        if (!(err instanceof StalledSourcePageError)) {
          reportSourceFailure(err, sourceDisplayLabel(sourceId));
        }
      })
      .finally(() => {
        if (id === requestId.current) setLoading(false);
      });
    return () => controller.abort();
  }, [sourceId, category, filtersKey, filtersRef, pageSize, retryToken, query, queryIdentity]);

  useEffect(
    () => () => {
      loadMoreController.current?.abort();
      loadMoreController.current = null;
    },
    [sourceId, category, filtersKey, query],
  );

  const loadMore = useCallback(
    (force = false) => {
      if (
        !sourceId ||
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
      (query
        ? searchSourceMangaPage(
            sourceId,
            { query, filters, limit: pageSize, cursor: nextCursor },
            controller.signal,
          )
        : getSourceMangaPage(
            sourceId,
            { category, filters, limit: pageSize, cursor: nextCursor },
            controller.signal,
          )
      )
        .then((result) => {
          if (id !== requestId.current || controller.signal.aborted) return;
          const cursors = new Set(usedCursors.current);
          if (nextCursor) cursors.add(nextCursor);
          const merged = appendSourcePage(currentItems.current, result, cursors);
          usedCursors.current = cursors;
          currentItems.current = merged;
          setItems(merged);
          setHasMore(result.hasMore);
          setNextCursor(result.nextCursor);
          setLoadMoreError(false);
          setLoadMoreStalled(false);
          writeSourceBrowseCache(queryIdentity, {
            items: merged,
            hasMore: result.hasMore,
            nextCursor: result.nextCursor,
            usedCursors: [...cursors],
          });
        })
        .catch((err) => {
          if (id !== requestId.current || controller.signal.aborted) return;
          const stalled = err instanceof StalledSourcePageError;
          setLoadMoreError(true);
          setLoadMoreStalled(stalled);
          if (!stalled) {
            reportSourceFailure(err, sourceDisplayLabel(sourceId));
          }
        })
        .finally(() => {
          if (loadMoreController.current === controller) loadMoreController.current = null;
          if (id === requestId.current) setLoadingMore(false);
        });
    },
    [
      sourceId,
      category,
      filters,
      query,
      queryIdentity,
      nextCursor,
      hasMore,
      loadMoreError,
      loading,
      loadingMore,
      pageSize,
    ],
  );

  const retry = useCallback(() => {
    sourceBrowseCache.delete(queryIdentity);
    hasLoadedOnce.current = false;
    pendingRestore.current = null;
    setError(null);
    setRetryToken((n) => n + 1);
  }, [queryIdentity]);

  return {
    items,
    itemsQueryIdentity,
    loading,
    loadingMore,
    hasMore,
    nextCursor,
    loadMoreError,
    loadMoreStalled,
    retryLoadMore: () => loadMore(true),
    loadMore,
    error,
    retry,
  };
}

const EMPTY_FILTERS: MangaFilter[] = [];

// Coalesce same-tick capability lookups across source cards into one batch request.
const capabilityRequests = new Map<string, Array<(result: Promise<SourceCapabilities>) => void>>();

function requestCapabilities(sourceId: string, signal: AbortSignal): Promise<SourceCapabilities> {
  return new Promise((resolve) => {
    const waiting = capabilityRequests.get(sourceId);
    if (waiting) waiting.push(resolve);
    else capabilityRequests.set(sourceId, [resolve]);
    if (capabilityRequests.size > 1 || (waiting?.length ?? 0) > 0) return;
    setTimeout(() => {
      const batch = new Map(capabilityRequests);
      capabilityRequests.clear();
      if (batch.size === 1) {
        const waiters = batch.values().next().value!;
        // Share a single network call; only bind to a caller's AbortSignal when there is one caller.
        const single = getSourceCapabilities(sourceId, waiters.length === 1 ? signal : undefined);
        for (const done of waiters) done(single);
        return;
      }
      const all = getAllSourceCapabilities().catch(
        () => ({}) as Record<string, SourceCapabilities>,
      );
      for (const [id, waiters] of batch) {
        const one = all.then((known) => known[id] ?? getSourceCapabilities(id));
        for (const done of waiters) done(one);
      }
    }, 0);
  });
}

export function useSourceCapabilities(sourceId: string | null) {
  const { data, isPending, error, refetch } = useQuery({
    queryKey: queryKeys.sourceCapabilities(sourceId),
    enabled: sourceId !== null,
    staleTime: 5 * 60_000,
    queryFn: ({ signal }) => requestCapabilities(sourceId!, signal),
    retry: 1,
  });
  return { capabilities: data, loading: sourceId !== null && isPending, error, retry: refetch };
}

export function useSourceFilters(sourceId: string | null) {
  const { data, isFetching, error, refetch } = useQuery({
    queryKey: queryKeys.sourceFilters(sourceId),
    enabled: sourceId !== null,
    staleTime: 5 * 60_000,
    queryFn: () => getSourceFilters(sourceId!),
    retry: 1,
  });

  return { filters: data ?? EMPTY_FILTERS, loading: isFetching, error, retry: refetch };
}

const SHELF_TO_API: Record<ShelfStatus, ApiShelfStatus> = {
  reading: 'READING',
  completed: 'COMPLETED',
  'on-hold': 'ON_HOLD',
  plan: 'PLAN',
  dropped: 'DROPPED',
};

export const SHELF_FROM_API: Record<ApiShelfStatus, ShelfStatus> = {
  READING: 'reading',
  COMPLETED: 'completed',
  ON_HOLD: 'on-hold',
  PLAN: 'plan',
  DROPPED: 'dropped',
};

export function useLibraryState() {
  const hydrated = useHydrated();
  const query = useQuery({
    queryKey: queryKeys.libraryState,
    // Wrap so TanStack's context object isn't passed as the AbortSignal parameter.
    queryFn: ({ signal }) => apiGetLibraryState(signal),
  });
  const data = hydrated ? (query.data ?? EMPTY_LIBRARY_STATE) : EMPTY_LIBRARY_STATE;
  const loading = !hydrated || query.isPending;
  const error = query.error;

  const { bookmarks, shelf, score, readNotifications } = useMemo(() => {
    const nextBookmarks: string[] = [];
    const nextShelf: Record<string, ShelfStatus> = {};
    const nextScore: Record<string, number> = {};
    const nextReadNotifications: string[] = [];
    for (const s of data) {
      if (s.is_bookmarked) nextBookmarks.push(s.manga_id);
      if (s.shelf_status) nextShelf[s.manga_id] = SHELF_FROM_API[s.shelf_status];
      if (s.score != null) nextScore[s.manga_id] = s.score;
      if (s.notification_read) nextReadNotifications.push(s.manga_id);
    }
    return {
      bookmarks: nextBookmarks,
      shelf: nextShelf,
      score: nextScore,
      readNotifications: nextReadNotifications,
    };
  }, [data]);

  const refresh = useCallback(() => query.refetch(), [query]);

  return {
    bookmarks,
    shelf,
    score,
    readNotifications,
    loading,
    error,
    refresh,
  };
}

function currentLibraryState(): ApiLibraryState[] {
  return queryClient.getQueryData<ApiLibraryState[]>(queryKeys.libraryState) ?? EMPTY_LIBRARY_STATE;
}

function setLibraryState(next: ApiLibraryState[]) {
  queryClient.setQueryData(queryKeys.libraryState, next);
}

function patchLocal(mangaId: string, patch: Partial<ApiLibraryState>) {
  const current = currentLibraryState();
  const idx = current.findIndex((s) => s.manga_id === mangaId);
  const now = new Date().toISOString();
  if (idx === -1) {
    setLibraryState([
      ...current,
      {
        manga_id: mangaId,
        is_bookmarked: false,
        shelf_status: null,
        notification_read: false,
        created_at: now,
        updated_at: now,
        ...patch,
      },
    ]);
  } else {
    const next = [...current];
    next[idx] = { ...next[idx], ...patch, updated_at: now };
    setLibraryState(next);
  }
}

function snapshotLocal(mangaId: string): ApiLibraryState | null {
  return currentLibraryState().find((s) => s.manga_id === mangaId) ?? null;
}

function restoreLocal(mangaId: string, previous: ApiLibraryState | null) {
  const current = currentLibraryState();
  const idx = current.findIndex((s) => s.manga_id === mangaId);

  if (previous === null) {
    if (idx !== -1) setLibraryState(current.filter((s) => s.manga_id !== mangaId));
    return;
  }
  if (idx === -1) {
    setLibraryState([...current, previous]);
    return;
  }
  const next = [...current];
  next[idx] = previous;
  setLibraryState(next);
}

async function optimisticUpdate(mangaId: string, patch: UpdateLibraryStatePayload) {
  const owner = queryClient.getQueryData<{ id: string } | null>(queryKeys.session)?.id ?? null;
  const previous = snapshotLocal(mangaId);
  patchLocal(mangaId, patch);
  try {
    await apiUpdateLibraryState(mangaId, patch);
  } catch (error) {
    if ((queryClient.getQueryData<{ id: string } | null>(queryKeys.session)?.id ?? null) === owner)
      restoreLocal(mangaId, previous);
    throw error;
  }
}

export const libraryActions = {
  async setBookmark(mangaId: string, bookmarked: boolean) {
    await optimisticUpdate(mangaId, { is_bookmarked: bookmarked });
  },
  async toggleBookmark(mangaId: string) {
    const current = currentLibraryState().find((s) => s.manga_id === mangaId);
    const next = !(current?.is_bookmarked ?? false);
    await optimisticUpdate(mangaId, { is_bookmarked: next });
  },
  async setShelf(mangaId: string, status: ShelfStatus) {
    await optimisticUpdate(mangaId, { shelf_status: SHELF_TO_API[status] });
  },
  async removeShelf(mangaId: string) {
    await optimisticUpdate(mangaId, { shelf_status: null });
  },
  async setScore(mangaId: string, score: number) {
    await optimisticUpdate(mangaId, { score });
  },
  async markNotificationRead(mangaId: string) {
    await optimisticUpdate(mangaId, { notification_read: true });
  },
  async markNotificationUnread(mangaId: string) {
    await optimisticUpdate(mangaId, { notification_read: false });
  },
  async markAllNotificationsRead(mangaIds: string[]) {
    const results = await Promise.allSettled(
      mangaIds.map((id) => libraryActions.markNotificationRead(id)),
    );
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed > 0) {
      throw new Error(`${failed} of ${mangaIds.length} titles could not be marked read`);
    }
  },
};

/** Runs a fire-and-forget library action and shows a destructive toast on failure. */
export function applyLibraryAction(
  action: Promise<unknown>,
  failureMessage: string,
): Promise<boolean> {
  return action.then(
    () => true,
    () => {
      toast({ variant: 'destructive', description: failureMessage });
      return false;
    },
  );
}

/** Adds or removes a title from the library with optimistic cache removal; pass `refresh: false` in bulk calls. */
export async function setTitleInLibrary(
  mangaId: string,
  inLibrary: boolean,
  { refresh = true }: { refresh?: boolean } = {},
): Promise<void> {
  let removed: Manga | undefined;
  if (!inLibrary) {
    // Cancel in-flight refetches so stale results don't re-add the removed title.
    await queryClient.cancelQueries({ queryKey: queryKeys.mangaLibrary });
    queryClient.setQueryData<Manga[]>(queryKeys.mangaLibrary, (current) => {
      removed = current?.find((manga) => manga.id === mangaId);
      return current?.filter((manga) => manga.id !== mangaId);
    });
  }
  try {
    await setMangaInLibrary(mangaId, inLibrary);
  } catch (error) {
    if (removed) {
      const restore = removed;
      queryClient.setQueryData<Manga[]>(queryKeys.mangaLibrary, (current) =>
        current && !current.some((manga) => manga.id === restore.id)
          ? [...current, restore]
          : current,
      );
    }
    throw error;
  } finally {
    if (refresh) void refreshLibrary();
  }
}

export function refreshLibrary(): Promise<void> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.mangaLibrary }),
    queryClient.invalidateQueries({ queryKey: queryKeys.libraryState }),
  ]).then(() => undefined);
}
