import express from 'express';
import chapterController from '../controllers/chapter.controller.js';
import { validateBody } from '../middleware/validate.middleware.js';
import { requireWriteIdentity } from '../middleware/admin.middleware.js';
import {
  chapterMetaSchema,
  chaptersBulkBodySchema,
  addChapterAsHistoryBodySchema,
  episodePositionBodySchema,
} from '@projekt-manga/schemas';

const router = express.Router();

// Writes name a chapter by the source's key within the title (`manga_slug` + `source`),
// since a client may be writing a chapter no stored list has yet. Reads take a row id.

router.post(
  '/:manga_slug/:source_chapter_key/mark-read',
  requireWriteIdentity,
  validateBody(chapterMetaSchema),
  chapterController.markChapterAsRead,
);
router.post(
  '/:manga_slug/:source_chapter_key/mark-unread',
  requireWriteIdentity,
  validateBody(chapterMetaSchema),
  chapterController.markChapterAsUnread,
);
router.post(
  '/:manga_slug/:source_chapter_key/:last_page_read/mark-by-page',
  requireWriteIdentity,
  validateBody(chapterMetaSchema),
  chapterController.markChapterByLastPage,
);
router.post(
  '/:manga_slug/:source_chapter_key/position',
  requireWriteIdentity,
  validateBody(episodePositionBodySchema),
  chapterController.setEpisodePosition,
);
router.post(
  '/:manga_slug/bulk-mark-read',
  requireWriteIdentity,
  validateBody(chaptersBulkBodySchema),
  chapterController.markPreviousChaptersAsRead,
);
router.post(
  '/:manga_slug/bulk-mark-unread',
  requireWriteIdentity,
  validateBody(chaptersBulkBodySchema),
  chapterController.markPreviousChaptersAsUnread,
);
router.post(
  '/add-history',
  requireWriteIdentity,
  validateBody(addChapterAsHistoryBodySchema),
  chapterController.addChapterAsHistory,
);
router.get('/:chapter_id/progress', chapterController.getChapterProgressById);
router.get('/recent', chapterController.getChapterFetchDate);
router.get('/status/:chapter_id', chapterController.getChapterReadStatusById);
router.get('/:manga_slug', chapterController.getChapter);

export default router;
