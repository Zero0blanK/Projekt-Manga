import express from 'express';
import historyController from '../controllers/history.controller.js';
import { validateBody, validateQuery } from '../middleware/validate.middleware.js';
import { requireWriteIdentity } from '../middleware/admin.middleware.js';
import {
  addHistoryBodySchema,
  bulkDeleteHistoryBodySchema,
  listPageQuerySchema,
} from '@projekt-manga/schemas';

const router = express.Router();

router.get('/', validateQuery(listPageQuerySchema), historyController.getHistory);
router.post(
  '/add',
  requireWriteIdentity,
  validateBody(addHistoryBodySchema),
  historyController.addHistory,
);
router.post(
  '/delete-many',
  requireWriteIdentity,
  validateBody(bulkDeleteHistoryBodySchema),
  historyController.deleteHistoryBulk,
);
router.delete('/delete/:id', requireWriteIdentity, historyController.deleteHistory);
router.get('/:manga_slug', historyController.getHistoryByMangaSlug);

export default router;
