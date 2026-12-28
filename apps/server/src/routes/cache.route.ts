import express from 'express';
import cacheController from '../controllers/cache.controller.js';
import { validateBody } from '../middleware/validate.middleware.js';
import { requireAccountOrHost } from '../middleware/admin.middleware.js';
import { thumbnailRateLimit } from '../middleware/fileRateLimit.middleware.js';
import { triggerSyncBodySchema } from '@projekt-manga/schemas';

const router = express.Router();

router.post(
  '/sync/:manga_id',
  requireAccountOrHost,
  thumbnailRateLimit,
  validateBody(triggerSyncBodySchema),
  cacheController.triggerSync,
);
router.get('/status/:manga_id', cacheController.getStatus);
router.get(
  '/history-thumbnail/:source_id/:manga_slug',
  thumbnailRateLimit,
  cacheController.getHistoryThumbnail,
);
router.get(
  '/legacy-thumbnail/:source_id/:manga_id',
  thumbnailRateLimit,
  cacheController.getLegacyThumbnail,
);
router.get('/thumbnail/:manga_id', thumbnailRateLimit, cacheController.getThumbnail);

export default router;
