import express from 'express';
import rateLimit from 'express-rate-limit';
import { rateLimitBody } from '../utils/responseHandlers.js';
import sourceController from '../controllers/source.controller.js';
import animeMetadataController from '../controllers/animeMetadata.controller.js';
import { validateQuery, validateBody } from '../middleware/validate.middleware.js';
import { requireAdmin, requireWriteIdentity } from '../middleware/admin.middleware.js';
import {
  sourceMangaQuerySchema,
  sourceSearchQuerySchema,
  sourceChapterPagesQuerySchema,
  imageProxyQuerySchema,
  fetchMangaUpdatesBodySchema,
  sourceCatalogueQuerySchema,
  sourceSearchPageQuerySchema,
  sourceBrowserSessionBodySchema,
  sourceUrlKeysBodySchema,
  sourceEpisodeStreamsQuerySchema,
  mediaProxyQuerySchema,
  animeMetadataQuerySchema,
  titleMetadataSearchQuerySchema,
  titleRelationsQuerySchema,
} from '@projekt-manga/schemas';
import { proxyMedia } from '../controllers/mediaProxy.controller.js';

const router = express.Router();

const hasImageUrl = (url: unknown) => typeof url === 'string' && url.trim().length > 0;

// Bad/missing requests should not consume the shared budget used by Next's cover loader.
const malformedImageProxyRateLimit = rateLimit({
  windowMs: 30 * 1000,
  limit: 60,
  skip: (req) => hasImageUrl(req.query.url),
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitBody('Too many image requests — please try again shortly.'),
});

// Next's optimizer reaches this route from one server IP for many covers and users.
// Keep a relay ceiling while allowing browsing bursts and bounded image retries.
export const IMAGE_PROXY_REQUEST_LIMIT = 600;
const imageProxyRateLimit = rateLimit({
  windowMs: 30 * 1000,
  limit: IMAGE_PROXY_REQUEST_LIMIT,
  skip: (req) => !hasImageUrl(req.query.url),
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitBody('Too many image requests — please try again shortly.'),
});

router.get(
  '/image-proxy',
  malformedImageProxyRateLimit,
  imageProxyRateLimit,
  validateQuery(imageProxyQuerySchema),
  sourceController.proxyImage,
);

// A player fetches one playlist and then a segment every few seconds, sometimes ahead in
// parallel, so this needs far more headroom than the image proxy. Only server-signed
// tickets are fetched (mediaProxy.service.ts), so the limit guards load, not abuse.
export const MEDIA_PROXY_REQUEST_LIMIT = 3000;
const mediaProxyRateLimit = rateLimit({
  windowMs: 30 * 1000,
  limit: MEDIA_PROXY_REQUEST_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitBody('Too many video requests — please try again shortly.'),
});

router.head('/media-proxy', mediaProxyRateLimit, validateQuery(mediaProxyQuerySchema), proxyMedia);
router.get('/media-proxy', mediaProxyRateLimit, validateQuery(mediaProxyQuerySchema), proxyMedia);

router.get('/sources', sourceController.getSources);
router.get('/health', sourceController.getSourceHealth);
router.get('/capabilities', sourceController.getAllCapabilities);
router.get(
  '/anime-metadata',
  validateQuery(animeMetadataQuerySchema),
  animeMetadataController.getAnimeMetadata,
);
// Each call is one AniList search, made on a reader's click in the edit dialog.
router.get(
  '/title-metadata/search',
  rateLimit({
    windowMs: 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: rateLimitBody('Too many AniList searches — please try again shortly.'),
  }),
  validateQuery(titleMetadataSearchQuerySchema),
  animeMetadataController.searchMetadata,
);
// One AniList call per uncached entry, made when a watch page opens; cached for a day.
router.get(
  '/title-metadata/relations',
  rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: rateLimitBody('Too many AniList lookups — please try again shortly.'),
  }),
  validateQuery(titleRelationsQuerySchema),
  animeMetadataController.getRelations,
);
/**
 * Deliberately not behind requireAuth: an account is optional, so anonymous visitors must
 * be able to update their library. Each sweep scrapes an upstream source per library
 * title, so it needs a ceiling or it gets this app's IP blocked. The service also refuses
 * concurrent sweeps (see checkAllLibraryUpdates); this limits repeated polling of that.
 * The route is registered before `/:source_id/...` so "library" is never read as a source id.
 */
const librarySweepRateLimit = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitBody('Library updates were checked very recently — please wait a few minutes.'),
});

router.post(
  '/library/check-updates',
  requireWriteIdentity,
  librarySweepRateLimit,
  sourceController.checkLibraryUpdates,
);
router.get('/library/check-updates', sourceController.getLibraryUpdateStatus);
router.get('/:source_id/capabilities', sourceController.getCapabilities);
router.get(
  '/:source_id/catalogue',
  validateQuery(sourceCatalogueQuerySchema),
  sourceController.getCataloguePage,
);
router.get(
  '/:source_id/search-page',
  validateQuery(sourceSearchPageQuerySchema),
  sourceController.searchMangaPage,
);
router.get('/:source_id/manga', validateQuery(sourceMangaQuerySchema), sourceController.getManga);
router.get(
  '/:source_id/search',
  validateQuery(sourceSearchQuerySchema),
  sourceController.searchManga,
);
router.get('/:source_id/manga/:manga_id', sourceController.getMangaDetails);
router.get('/:source_id/manga/:manga_id/thumbnail', sourceController.getMangaThumbnail);
router.get(
  '/:source_id/chapter/:chapter_id/pages',
  validateQuery(sourceChapterPagesQuerySchema),
  sourceController.getChapterPages,
);
router.get(
  '/:source_id/episode/:episode_id/streams',
  validateQuery(sourceEpisodeStreamsQuerySchema),
  sourceController.getEpisodeStreams,
);
router.get('/:source_id/filters', sourceController.getFilters);
router.post(
  '/:source_id/manga/:manga_slug/updates',
  validateBody(fetchMangaUpdatesBodySchema),
  sourceController.fetchMangaUpdates,
);

/** Pure parsing inside the sandbox, but each call can carry thousands of URLs. */
const urlKeysRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitBody('Too many key requests — please try again shortly.'),
});
router.post(
  '/:source_id/keys-from-urls',
  requireWriteIdentity,
  urlKeysRateLimit,
  validateBody(sourceUrlKeysBodySchema),
  sourceController.keysFromUrls,
);

/**
 * Browser sessions (cookies a real browser earned for a source) are host-level secrets,
 * so admin-only like the other host-level routes. The desktop app posts from loopback.
 * Only useful when the server runs on the same machine as that browser: Cloudflare ties
 * its clearance to the IP that passed the challenge.
 */
router.get('/:source_id/browser-session', requireAdmin, sourceController.getBrowserSession);
router.put(
  '/:source_id/browser-session',
  requireAdmin,
  validateBody(sourceBrowserSessionBodySchema),
  sourceController.saveBrowserSession,
);
router.delete('/:source_id/browser-session', requireAdmin, sourceController.clearBrowserSession);

export default router;
