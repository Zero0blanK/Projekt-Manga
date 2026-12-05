import type { Request, Response } from 'express';
import type {
  AnimeMetadataQuery,
  TitleMetadataSearchQuery,
  TitleRelationsQuery,
} from '@projekt-manga/schemas';
import { HTTPSuccessResponse } from '../utils/responseHandlers.js';
import {
  getTitleMetadata,
  getTitleRelations,
  searchTitleMetadata,
  type TitleMetadataLookup,
} from '../services/animeMetadata.service.js';
import mangaOverrideRepository from '../repositories/mangaOverride.repository.js';
import trackerLinkRepository from '../repositories/trackerLink.repository.js';

const positiveId = (value: string | null | undefined) => {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
};

/**
 * Which AniList entry a library title is, for this identity: the one they picked in the
 * edit dialog, else their AniList or MyAnimeList tracker link, else none (search by title).
 */
export const resolveEntry = async (
  manga_id: string,
  user_id: string | null,
): Promise<Pick<TitleMetadataLookup, 'anilistId' | 'malId'>> => {
  const override = await mangaOverrideRepository.find(manga_id, user_id);
  if (override?.anilist_id != null) return { anilistId: override.anilist_id };
  if (!user_id) return {};
  const links = await trackerLinkRepository.getForUserAndManga(user_id, manga_id);
  const anilist = positiveId(links.find((link) => link.tracker === 'ANILIST')?.tracker_media_id);
  if (anilist) return { anilistId: anilist };
  const mal = positiveId(links.find((link) => link.tracker === 'MYANIMELIST')?.tracker_media_id);
  return mal ? { malId: mal } : {};
};

export const getAnimeMetadata = async (req: Request, res: Response) => {
  const { title, kind, manga_id, anilist_id } = req.validated as AnimeMetadataQuery;
  const entry =
    anilist_id !== undefined
      ? { anilistId: anilist_id }
      : manga_id
        ? await resolveEntry(manga_id, req.user?.id ?? null)
        : {};
  const metadata = await getTitleMetadata({ title, kind, ...entry });
  return HTTPSuccessResponse(
    res,
    200,
    metadata ? 'Title metadata fetched successfully' : 'No title metadata found',
    metadata,
  );
};

export const searchMetadata = async (req: Request, res: Response) => {
  const { title, kind } = req.validated as TitleMetadataSearchQuery;
  const results = await searchTitleMetadata(title, kind);
  return HTTPSuccessResponse(res, 200, 'AniList search results', results);
};

export const getRelations = async (req: Request, res: Response) => {
  const { anilist_id } = req.validated as TitleRelationsQuery;
  const relations = await getTitleRelations(anilist_id);
  return HTTPSuccessResponse(
    res,
    200,
    relations ? 'Title relations fetched successfully' : 'No title relations found',
    relations,
  );
};

export default {
  getAnimeMetadata,
  searchMetadata,
  getRelations,
};
