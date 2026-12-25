import express, { type NextFunction, type Request, type Response } from 'express';
import {
  clearSavedTranslationsQuerySchema,
  localTranslationConfigBodySchema,
  localTranslationModelBodySchema,
  savePageTranslationBodySchema,
  savedTranslationVisibilityBodySchema,
  savedTranslationsQuerySchema,
  translateBodySchema,
  translatePageBodySchema,
  translateReadBodySchema,
  translateSettingsBodySchema,
  type ClearSavedTranslationsQuery,
  type LocalTranslationConfigBody,
  type SavePageTranslationBody,
  type SavedTranslationVisibilityBody,
  type SavedTranslationsQuery,
  type LocalTranslationModelBody,
  type TranslateBody,
  type TranslatePageBody,
  type TranslateReadBody,
  type TranslateSettingsBody,
} from '@projekt-manga/schemas';
import { validateBody, validateQuery } from '../middleware/validate.middleware.js';
import { requireAdmin } from '../middleware/admin.middleware.js';
import { HTTPSuccessResponse } from '../utils/responseHandlers.js';
import translateService, { checkReadRate } from '../services/translate.service.js';
import localTranslation, { decodeImages } from '../services/localTranslation.service.js';
import translationSettings from '../services/translationSetting.service.js';
import pageTranslations from '../repositories/pageTranslation.repository.js';

/**
 * Reader › Translate page: Japanese text read on the device, translated by the reader's own
 * service or else the host's. Rate limited per account, or per address for anonymous use.
 *
 * Settings › Reader › Page translation saves that service per identity. Changing the
 * anonymous library's gets the host admin check, as alert channels do: it sends text and a
 * key to an address of the saver's choosing. An account's own needs only that account.
 */
const router = express.Router();

const owner = (req: Request) => req.user?.id ?? null;
const anonymousNeedsAdmin = (req: Request, res: Response, next: NextFunction) =>
  req.user ? next() : requireAdmin(req, res, next);
const run =
  (work: (req: Request, res: Response) => Promise<unknown>) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      return HTTPSuccessResponse(res, 200, 'OK', await work(req, res));
    } catch (error) {
      return next(error);
    }
  };

router.get(
  '/status',
  run((req) => translateService.status(owner(req))),
);

router.get(
  '/settings',
  anonymousNeedsAdmin,
  run((req) => translationSettings.get(owner(req))),
);
router.put(
  '/settings',
  anonymousNeedsAdmin,
  validateBody(translateSettingsBodySchema),
  run((req) => translationSettings.save(req.validated as TranslateSettingsBody, owner(req))),
);
router.delete(
  '/settings',
  anonymousNeedsAdmin,
  run(async (req) => {
    await translationSettings.remove(owner(req));
    return null;
  }),
);

/** Local translation's models: whether they are here, and their download. */
router.get(
  '/local',
  run(() => localTranslation.status()),
);
router.post(
  '/local/download',
  requireAdmin,
  validateBody(localTranslationModelBodySchema),
  run((req) => localTranslation.download((req.validated as LocalTranslationModelBody).model)),
);
/** Picks the model and where it runs: the server's, shared by every reader, so only its admin. */
router.put(
  '/local/config',
  requireAdmin,
  validateBody(localTranslationConfigBodySchema),
  run((req) => localTranslation.configure(req.validated as LocalTranslationConfigBody)),
);
/** Deletes one model (`?model=`), or every model. Only the admin, as above. */
router.delete(
  '/local',
  requireAdmin,
  validateQuery(localTranslationModelBodySchema),
  run((req) => localTranslation.remove((req.validated as LocalTranslationModelBody).model)),
);

/**
 * Saved page translations, the reader's own (per account, or the anonymous library's), so a
 * page shows translated again without being read and translated again.
 */
router.get(
  '/saved',
  anonymousNeedsAdmin,
  validateQuery(savedTranslationsQuerySchema),
  run(async (req) => {
    const { scope, target } = req.validated as SavedTranslationsQuery;
    return { pages: await pageTranslations.list(owner(req), scope, target) };
  }),
);
router.get(
  '/saved/count',
  anonymousNeedsAdmin,
  run(async (req) => ({ count: await pageTranslations.count(owner(req)) })),
);
router.put(
  '/saved',
  anonymousNeedsAdmin,
  validateBody(savePageTranslationBodySchema),
  run(async (req) => {
    await pageTranslations.save(owner(req), req.validated as SavePageTranslationBody);
    return null;
  }),
);
router.patch(
  '/saved/visibility',
  anonymousNeedsAdmin,
  validateBody(savedTranslationVisibilityBodySchema),
  run(async (req) => ({
    saved: await pageTranslations.setShown(
      owner(req),
      req.validated as SavedTranslationVisibilityBody,
    ),
  })),
);
router.delete(
  '/saved',
  anonymousNeedsAdmin,
  validateQuery(clearSavedTranslationsQuerySchema),
  run(async (req) => ({
    removed: await pageTranslations.clear(owner(req), req.validated as ClearSavedTranslationsQuery),
  })),
);

/**
 * The text on one whole page: found by this server's text detector and read by manga-ocr,
 * with where each translation goes. Replaces finding the bubbles on the device.
 */
router.post(
  '/page',
  anonymousNeedsAdmin,
  validateBody(translatePageBodySchema),
  run(async (req, res) => {
    const identity = req.user?.id ?? `ip:${req.ip ?? 'unknown'}`;
    checkReadRate(identity);
    const { image } = req.validated as TranslatePageBody;
    const [page] = decodeImages([image]);
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) controller.abort();
    };
    res.once('close', onClose);
    try {
      return { regions: await localTranslation.readPage(page, controller.signal) };
    } finally {
      res.off('close', onClose);
    }
  }),
);

/** The Japanese in one page's speech bubbles, read by this server's manga-ocr. */
router.post(
  '/read',
  anonymousNeedsAdmin,
  validateBody(translateReadBodySchema),
  run(async (req, res) => {
    const identity = req.user?.id ?? `ip:${req.ip ?? 'unknown'}`;
    checkReadRate(identity);
    const { images } = req.validated as TranslateReadBody;
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) controller.abort();
    };
    res.once('close', onClose);
    try {
      return { texts: await localTranslation.read(decodeImages(images), controller.signal) };
    } finally {
      res.off('close', onClose);
    }
  }),
);

router.post(
  '/',
  anonymousNeedsAdmin,
  validateBody(translateBodySchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const identity = req.user?.id ?? `ip:${req.ip ?? 'unknown'}`;
      const result = await translateService.translate(
        req.validated as TranslateBody,
        identity,
        owner(req),
      );
      return HTTPSuccessResponse(res, 200, 'OK', result);
    } catch (error) {
      return next(error);
    }
  },
);

export default router;
