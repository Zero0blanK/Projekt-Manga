import express, { type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { suwayomiEngineRemoveQuerySchema } from '@projekt-manga/schemas';
import { requireAdmin } from '../middleware/admin.middleware.js';
import { validateBody, validateQuery } from '../middleware/validate.middleware.js';
import { HTTPSuccessResponse } from '../utils/responseHandlers.js';
import { DuplicateResourceError, UpstreamError } from '../utils/customErrors.js';
import {
  animeEngineStatus,
  cancelAnimeEngineInstall,
  installAnimeEngine,
  removeAnimeEngine,
  setAnimeEngineStartWithServer,
  startAnimeEngine,
  stopAnimeEngine,
} from '../services/animeEngine/managed.js';

/**
 * The anime engine the app installs and runs (services/animeEngine/managed.ts). Installing
 * one downloads and runs code on the host, so every route needs the same admission as
 * installing an extension.
 */
const router = express.Router();
router.use(requireAdmin);

const settingsSchema = z.object({ start_with_server: z.boolean() }).strict();

type Handler = (req: Request, res: Response) => Promise<unknown>;
const handle =
  (handler: Handler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    handler(req, res).catch(next);
  };

const sendStatus = async (res: Response, status: number, message: string) =>
  HTTPSuccessResponse(res, status, message, await animeEngineStatus());

router.get(
  '/',
  handle((_req, res) => sendStatus(res, 200, 'Anime engine')),
);

router.post(
  '/install',
  handle(async (_req, res) => {
    const status = await animeEngineStatus();
    if (status.external) {
      throw new DuplicateResourceError('An anime engine is configured by ANIME_ENGINE_URL');
    }
    if (!status.supported) {
      throw new DuplicateResourceError('The anime engine is not available on this platform');
    }
    installAnimeEngine();
    return sendStatus(res, 202, 'Downloading the anime engine');
  }),
);

router.post(
  '/cancel',
  handle(async (_req, res) => {
    cancelAnimeEngineInstall();
    return sendStatus(res, 200, 'Download cancelled');
  }),
);

router.post(
  '/start',
  handle(async (_req, res) => {
    try {
      await startAnimeEngine();
    } catch (error) {
      throw new UpstreamError(error instanceof Error ? error.message : String(error));
    }
    return sendStatus(res, 200, 'Anime engine started');
  }),
);

router.post(
  '/stop',
  handle(async (_req, res) => {
    await stopAnimeEngine();
    return sendStatus(res, 200, 'Anime engine stopped');
  }),
);

router.put(
  '/settings',
  validateBody(settingsSchema),
  handle(async (req, res) => {
    const { start_with_server } = req.validated as z.infer<typeof settingsSchema>;
    await setAnimeEngineStartWithServer(start_with_server);
    return sendStatus(res, 200, 'Anime engine settings saved');
  }),
);

router.delete(
  '/',
  validateQuery(suwayomiEngineRemoveQuerySchema),
  handle(async (req, res) => {
    const { keep_data } = req.validated as { keep_data?: 'true' | 'false' };
    await removeAnimeEngine({ keepData: keep_data === 'true' });
    return sendStatus(res, 200, 'Anime engine removed');
  }),
);

export default router;
