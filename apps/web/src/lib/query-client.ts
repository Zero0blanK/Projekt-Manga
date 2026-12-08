'use client';

import { QueryClient } from '@tanstack/react-query';
import { ApiError } from '@projekt-manga/api-client';
import { clearAllBrowseSnapshots } from './browse-state';

/** Shared module-scope QueryClient (single-user client-side app; plain actions read/invalidate it). */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      gcTime: 15 * 60_000,
      refetchOnWindowFocus: false,
      retry: shouldRetry,
    },
  },
});

const clearListeners = new Set<() => void>();

/** Registers a listener invoked whenever `queryClient.clear()` runs. */
export function onQueryClientClear(listener: () => void): () => void {
  clearListeners.add(listener);
  return () => {
    clearListeners.delete(listener);
  };
}

const baseQueryClientClear = queryClient.clear.bind(queryClient);
queryClient.clear = () => {
  baseQueryClientClear();
  for (const listener of clearListeners) {
    listener();
  }
};

/** Retries once for transient/5xx/408/429 failures, never for aborted or 4xx requests. */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (failureCount >= 1) return false;
  if (!(error instanceof ApiError)) return true;
  if (error.kind === 'aborted') return false;
  if (error.kind !== 'http') return true;
  return error.status >= 500 || error.status === 408 || error.status === 429;
}

export const queryKeys = {
  categories: ['categories'] as const,
  history: ['history'] as const,
  mangaLinks: ['manga-links'] as const,
  downloads: ['downloads'] as const,
  mangaLibrary: ['manga-library'] as const,
  mangaChapters: (mangaId: string) => ['manga-chapters', mangaId] as const,
  libraryState: ['library-state'] as const,
  sources: ['sources'] as const,
  sourceHealth: ['source-health'] as const,
  session: ['session'] as const,
  extensionRepositories: ['extension-repositories'] as const,
  installedExtensions: ['installed-extensions'] as const,
  animeExtensions: ['extensions', 'anime'] as const,
  animeEngine: ['anime-engine'] as const,
  titleMetadataAll: ['anime-metadata'] as const,
  titleRelations: (anilistId: number) => ['title-relations', anilistId] as const,
  trackerEntries: (userId: string, mangaId: string) =>
    ['tracker-entries', userId, mangaId] as const,
  titleMetadata: (kind: string, title: string, mangaId?: string) =>
    ['anime-metadata', kind, mangaId ?? '', title.trim().toLowerCase()] as const,
  sourceBrowse: (sourceIds: string[], category: string, filters: unknown) =>
    ['source-browse', sourceIds.join(','), category, filters] as const,
  sourceCapabilities: (sourceId: string | null) => ['source-capabilities', sourceId] as const,
  sourceFilters: (sourceId: string | null) => ['source-filters', sourceId] as const,
};

/** Invalidates library/history queries without refetching while the reader is active. */
export function invalidateSavedReadingProgress(): void {
  const libraryVisible =
    typeof window !== 'undefined' &&
    (window.location.pathname === '/' || window.location.pathname === '/bookmarks');
  void queryClient.invalidateQueries({
    queryKey: queryKeys.mangaLibrary,
    refetchType: libraryVisible ? 'active' : 'none',
  });
  void queryClient.invalidateQueries({ queryKey: queryKeys.history, refetchType: 'none' });
}

const SOURCE_DEPENDENT_KEY_PREFIXES = [
  queryKeys.sources,
  queryKeys.installedExtensions,
  queryKeys.extensionRepositories,
  queryKeys.animeExtensions,
  ['source-browse'],
  ['source-filters'],
  ['source-capabilities'],
] as const;

/** Clears browse snapshots and marks all source-dependent queries stale. */
export function invalidateSourceDependentQueries(): Promise<void> {
  clearAllBrowseSnapshots();
  return Promise.all(
    SOURCE_DEPENDENT_KEY_PREFIXES.map((queryKey) =>
      queryClient.invalidateQueries({ queryKey: [...queryKey] }),
    ),
  ).then(() => undefined);
}
