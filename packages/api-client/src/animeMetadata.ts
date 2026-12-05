import type { AnimeMetadata, ContentKind, TitleRelations } from '@projekt-manga/types';
import { request } from './client.js';

export type {
  AnimeMetadata,
  TitleMetadata,
  TitleCharacter,
  TitleRelation,
  TitleRelations,
} from '@projekt-manga/types';

/**
 * AniList data for a title. With `mangaId` (a library title) the server uses the entry
 * this reader picked, then their AniList/MAL tracker link, before searching by title.
 * `anilistId` asks for one entry directly, to preview a pick before saving it.
 */
export const getTitleMetadata = (
  {
    title,
    kind,
    mangaId,
    anilistId,
  }: { title: string; kind: ContentKind; mangaId?: string; anilistId?: number },
  signal?: AbortSignal,
) =>
  request<AnimeMetadata | null>('/source/anime-metadata', {
    query: {
      title,
      kind,
      ...(mangaId ? { manga_id: mangaId } : {}),
      ...(anilistId !== undefined ? { anilist_id: anilistId } : {}),
    },
    signal,
    timeoutMs: 8_000,
  });

/** Every AniList entry a title search finds, for picking the right one by hand. */
export const searchTitleMetadata = (title: string, kind: ContentKind, signal?: AbortSignal) =>
  request<AnimeMetadata[]>('/source/title-metadata/search', {
    query: { title, kind },
    signal,
    timeoutMs: 8_000,
  });

/** Seasons, related entries and recommendations of one AniList entry. */
export const getTitleRelations = (anilistId: number, signal?: AbortSignal) =>
  request<TitleRelations | null>('/source/title-metadata/relations', {
    query: { anilist_id: anilistId },
    signal,
    timeoutMs: 8_000,
  });
