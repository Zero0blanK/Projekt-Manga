import historyRepository from '../repositories/history.repository.js';
import cacheService from './cache.service.js';
import { PrismaError, rethrowKnownOrWrap } from '../utils/customErrors.js';
import type { MangaHistory } from '@projekt-manga/types';

const getHistory = async (user_id?: string, page?: { limit?: number; offset?: number }) => {
  try {
    const history = await historyRepository.getHistory(user_id, page);
    return history;
  } catch (error) {
    rethrowKnownOrWrap(error, new PrismaError('Failed to retrieve manga history'));
  }
};

const addHistory = async (historyData: MangaHistory, user_id?: string) => {
  try {
    const newHistory = await historyRepository.addHistory(historyData, user_id);
    if (!newHistory.manga_id && newHistory.source && newHistory.manga_slug) {
      cacheService.warmHistoryThumbnail(newHistory.source, newHistory.manga_slug, {
        hintUrl: newHistory.thumbnail_url ?? historyData.thumbnail_url,
        hintSourceMangaId: newHistory.source_manga_id ?? historyData.source_manga_id,
      });
    }
    return newHistory;
  } catch (error) {
    rethrowKnownOrWrap(error, new PrismaError('Failed to add manga history'));
  }
};

const getHistoryByMangaSlug = async (manga_slug: string, user_id?: string, source?: string) => {
  try {
    const history = await historyRepository.getHistoryByMangaSlug(manga_slug, user_id, source);
    return history;
  } catch (error) {
    rethrowKnownOrWrap(error, new PrismaError('Failed to retrieve manga history by slug'));
  }
};

const deleteHistory = async (id: string, user_id?: string) => {
  try {
    if (user_id) {
      return await historyRepository.softDeleteHistory(id, user_id);
    }
    return await historyRepository.deleteHistory(id);
  } catch (error) {
    rethrowKnownOrWrap(error, new PrismaError('Failed to delete history entry'));
  }
};

const deleteHistoryBulk = async (ids: string[], user_id?: string): Promise<number> => {
  try {
    if (ids.length === 0) return 0;
    const result = user_id
      ? await historyRepository.softDeleteHistoryMany(ids, user_id)
      : await historyRepository.deleteHistoryMany(ids);
    return result.count;
  } catch (error) {
    rethrowKnownOrWrap(error, new PrismaError('Failed to delete history entries'));
  }
};

const historyService = {
  getHistory,
  addHistory,
  getHistoryByMangaSlug,
  deleteHistory,
  deleteHistoryBulk,
};

export default historyService;
