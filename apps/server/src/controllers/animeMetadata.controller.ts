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
  resolveEntry,
  searchTitleMetadata,
} from '../services/animeMetadata.service.js';

export { resolveEntry };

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
