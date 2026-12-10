'use client';

import { useQuery } from '@tanstack/react-query';
import {
  getTitleMetadata,
  getTitleRelations,
  type AnimeMetadata,
  type TitleRelations,
} from '@projekt-manga/api-client';
import type { ContentKind } from '@projekt-manga/types';
import { queryClient, queryKeys } from '@/lib/query-client';

const STALE_TIME_MS = 30 * 60_000;
const GC_TIME_MS = 60 * 60_000;

/**
 * AniList data for a manga or anime title via the server, which uses the entry this reader
 * picked (or their tracker link) for a library title before searching by name. Cached
 * aggressively and never retried, so a miss or an AniList outage never slows a page down.
 */
export function useTitleMetadata(
  {
    title,
    kind,
    mangaId,
  }: { title: string | null | undefined; kind: ContentKind; mangaId?: string },
  enabled = true,
) {
  const trimmed = (title?.trim() ?? '').slice(0, 1000);
  return useQuery<AnimeMetadata | null>(
    {
      queryKey: queryKeys.titleMetadata(kind, trimmed, mangaId),
      queryFn: ({ signal }) => getTitleMetadata({ title: trimmed, kind, mangaId }, signal),
      enabled: enabled && trimmed.length > 0,
      staleTime: STALE_TIME_MS,
      gcTime: GC_TIME_MS,
      retry: false,
    },
    queryClient,
  );
}

/** Seasons, related entries and recommendations of an AniList entry, once it is known. */
export function useTitleRelations(anilistId: number | null | undefined) {
  return useQuery<TitleRelations | null>(
    {
      queryKey: queryKeys.titleRelations(anilistId ?? 0),
      queryFn: ({ signal }) => getTitleRelations(anilistId ?? 0, signal),
      enabled: !!anilistId,
      staleTime: STALE_TIME_MS,
      gcTime: GC_TIME_MS,
      retry: false,
    },
    queryClient,
  );
}
