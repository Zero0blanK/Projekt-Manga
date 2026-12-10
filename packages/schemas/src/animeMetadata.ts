import { z } from 'zod';
import { CONTENT_KIND_VALUES } from '@projekt-manga/types';

const kind = z.enum(CONTENT_KIND_VALUES).default('anime');

/**
 * AniList data for one title. `title` is the fallback search; `manga_id` lets the server
 * use the match this reader picked or their AniList/MAL tracker link first, and
 * `anilist_id` asks for one entry directly (0 means "don't use AniList").
 */
export const animeMetadataQuerySchema = z.object({
  title: z.string().trim().min(1).max(1000),
  kind,
  manga_id: z.string().trim().min(1).max(512).optional(),
  anilist_id: z.coerce.number().int().min(0).max(2_147_483_647).optional(),
});

export type AnimeMetadataQuery = z.infer<typeof animeMetadataQuerySchema>;

/** The AniList entries a title search finds, for picking the right one by hand. */
export const titleMetadataSearchQuerySchema = z.object({
  title: z.string().trim().min(1).max(1000),
  kind,
});

export type TitleMetadataSearchQuery = z.infer<typeof titleMetadataSearchQuerySchema>;

/** Seasons, related entries and recommendations of one AniList entry. */
export const titleRelationsQuerySchema = z.object({
  anilist_id: z.coerce.number().int().min(1).max(2_147_483_647),
});

export type TitleRelationsQuery = z.infer<typeof titleRelationsQuerySchema>;
