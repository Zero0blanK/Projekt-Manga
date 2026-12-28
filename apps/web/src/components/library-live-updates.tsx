'use client';

import { useEffect } from 'react';
import { subscribeToLibraryChanges } from '@projekt-manga/api-client';
import { invalidateSavedReadingProgress, queryClient, queryKeys } from '@/lib/query-client';
import { useCurrentUser } from '@/lib/session-resource';

/** Query keys that describe sources and extensions, not library data. */
const NOT_LIBRARY = new Set([
  'sources',
  'extensions',
  'installed-extensions',
  'extension-repositories',
  'source-browse',
  'source-filters',
  'source-capabilities',
  'source-health',
  'source-network',
  'source-session',
  'suwayomi',
  'anime-engine',
  'anime-metadata',
  'torrent',
  'translate',
  'session',
]);

/**
 * Keeps this window's library in step with every other app on the same library: a chapter
 * read in the desktop app shows as read in an open browser tab, and the other way round,
 * without a reload. Reconnects when the reader signs in or out, since that changes whose
 * library is being watched.
 */
export function LibraryLiveUpdates() {
  const { user } = useCurrentUser();
  const userId = user?.id ?? null;
  useEffect(() => {
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
    return subscribeToLibraryChanges(
      (scope) => {
        if (scope === 'progress') {
          // Reading and watching write progress frequently: avoid refetching active
          // chapter/episode lists while inside the reader or video player (which would
          // churn state mid-playback), marking them stale so they refresh on return.
          const inViewer =
            typeof window !== 'undefined' &&
            (window.location.pathname.startsWith('/watch/') ||
              window.location.pathname.startsWith('/reader/'));
          invalidateSavedReadingProgress();
          if (inViewer) {
            void queryClient.invalidateQueries({
              queryKey: ['manga-chapters'],
              refetchType: 'none',
            });
          }
          void queryClient.invalidateQueries({
            refetchType: 'active',
            predicate: (query) => {
              const key = String(query.queryKey[0]);
              return (
                !NOT_LIBRARY.has(key) &&
                key !== queryKeys.mangaLibrary[0] &&
                key !== queryKeys.categories[0] &&
                !(inViewer && key === 'manga-chapters')
              );
            },
          });
          return;
        }
        void queryClient.invalidateQueries({
          predicate: (query) => !NOT_LIBRARY.has(String(query.queryKey[0])),
        });
      },
      // Engine status (Settings › Extensions › Engines & background update notifications).
      () => {
        void queryClient.invalidateQueries({ queryKey: ['suwayomi', 'engine'] });
        void queryClient.invalidateQueries({ queryKey: queryKeys.animeEngine });
      },
    );
  }, [userId]);
  return null;
}
