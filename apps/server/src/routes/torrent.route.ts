import express from 'express';
import {
  createTorrentIndexerBodySchema,
  resolveTorrentBodySchema,
  torrentStreamQuerySchema,
  updateTorrentIndexerBodySchema,
  updateTorrentSettingsBodySchema,
} from '@projekt-manga/schemas';
import {
  createIndexer,
  getSettings,
  getStatus,
  listIndexers,
  patchIndexer,
  patchSettings,
  removeIndexer,
  resolve,
  streamTorrentFile,
  testEngine,
} from '../controllers/torrent.controller.js';
import { requireAdmin } from '../middleware/admin.middleware.js';
import { validateBody, validateQuery } from '../middleware/validate.middleware.js';

const router = express.Router();

// Signed Range-seekable stream proxy for the configured TorrServer instance.
router.get('/stream/:hash/:index', validateQuery(torrentStreamQuerySchema), streamTorrentFile);
router.head('/stream/:hash/:index', validateQuery(torrentStreamQuerySchema), streamTorrentFile);

// Read-only status endpoint; resolving adds torrents to the host TorrServer instance.
router.get('/status', getStatus);
router.post('/resolve', requireAdmin, validateBody(resolveTorrentBodySchema), resolve);

// Host-level configuration & indexer management.
router.get('/settings', requireAdmin, getSettings);
router.patch(
  '/settings',
  requireAdmin,
  validateBody(updateTorrentSettingsBodySchema),
  patchSettings,
);
router.post('/test', requireAdmin, testEngine);

router.get('/indexers', requireAdmin, listIndexers);
router.post('/indexers', requireAdmin, validateBody(createTorrentIndexerBodySchema), createIndexer);
router.patch(
  '/indexers/:id',
  requireAdmin,
  validateBody(updateTorrentIndexerBodySchema),
  patchIndexer,
);
router.delete('/indexers/:id', requireAdmin, removeIndexer);

export default router;
