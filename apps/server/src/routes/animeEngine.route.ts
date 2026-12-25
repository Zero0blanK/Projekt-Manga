import express, { type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { suwayomiEngineRemoveQuerySchema } from '@projekt-manga/schemas';
import { requireAdmin } from '../middleware/admin.middleware.js';
import { validateBody, validateQuery } from '../middleware/validate.middleware.js';
import { HTTPSuccessResponse } from '../utils/responseHandlers.js';
import {
  DuplicateResourceError,
  ServiceUnavailableError,
  UpstreamError,
  ValidationError,
} from '../utils/customErrors.js';
import { EngineDownloadError } from '../services/suwayomi/engine/download.js';
import {
  animeEngineStatus,
  cancelAnimeEngineInstall,
  checkAnimeEngineUpdates,
  installAnimeEngine,
  installAnimeEngineSolver,
  removeAnimeEngine,
  setAnimeEngineSettings,
  startAnimeEngine,
  stopAnimeEngine,
  testAnimeEngineSolver,
  uninstallAnimeEngineSolver,
  updateAnimeEngine,
} from '../services/animeEngine/managed.js';

/**
 * The anime engine the app installs and runs (services/animeEngine/managed.ts). Installing
 * one downloads and runs code on the host, so every route needs the same admission as
 * installing an extension.
 */
const router = express.Router();
router.use(requireAdmin);

const solverPatchSchema = z
  .object({
    provider: z.enum(['off', 'flaresolverr', 'byparr']).optional(),
    flare_solverr_mode: z.enum(['managed', 'external']).optional(),
    flare_solverr_url: z.string().trim().max(512).optional(),
    byparr_url: z.string().trim().max(512).optional(),
    timeout_secs: z.number().int().min(15).max(300).optional(),
    as_response_fallback: z.boolean().optional(),
  })
  .strict();

const settingsSchema = z
  .object({
    start_with_server: z.boolean().optional(),
    auto_update: z.boolean().optional(),
    solver: solverPatchSchema.optional(),
  })
  .strict()
  .refine(
    (body) =>
      body.start_with_server !== undefined ||
      body.auto_update !== undefined ||
      body.solver !== undefined,
    {
      message: 'Nothing to change',
    },
  );

const solverTestSchema = z
  .object({
    provider: z.enum(['off', 'flaresolverr', 'byparr']).optional(),
    url: z.string().trim().max(512).optional(),
  })
  .strict();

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
    try {
      installAnimeEngine();
    } catch (error) {
      if (error instanceof EngineDownloadError) {
        throw new DuplicateResourceError(error.message);
      }
      throw error;
    }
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
  '/check-updates',
  handle(async (_req, res) => {
    try {
      await checkAnimeEngineUpdates();
    } catch (error) {
      if (error instanceof EngineDownloadError) {
        throw new ServiceUnavailableError(error.message);
      }
      throw error;
    }
    return sendStatus(res, 200, 'Checked for anime engine updates');
  }),
);

router.post(
  '/update',
  handle(async (_req, res) => {
    const status = await animeEngineStatus();
    if (status.external) {
      throw new DuplicateResourceError('An anime engine is configured by ANIME_ENGINE_URL');
    }
    try {
      updateAnimeEngine();
    } catch (error) {
      if (error instanceof EngineDownloadError) {
        throw new DuplicateResourceError(error.message);
      }
      if (error instanceof Error && /Check for updates first/.test(error.message)) {
        throw new ValidationError(error.message);
      }
      throw error;
    }
    return sendStatus(res, 202, 'Updating the anime engine');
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
    const body = req.validated as z.infer<typeof settingsSchema>;
    try {
      await setAnimeEngineSettings({
        startWithServer: body.start_with_server,
        autoUpdate: body.auto_update,
        solver: body.solver,
      });
    } catch (error) {
      if (error instanceof EngineDownloadError) {
        throw new DuplicateResourceError(error.message);
      }
      if (error instanceof Error) {
        throw new ValidationError(error.message);
      }
      throw error;
    }
    return sendStatus(res, 200, 'ProMa-Engines settings saved');
  }),
);

router.post(
  '/solver/install',
  handle(async (_req, res) => {
    try {
      installAnimeEngineSolver();
    } catch (error) {
      if (error instanceof EngineDownloadError) {
        throw new DuplicateResourceError(error.message);
      }
      throw error;
    }
    return sendStatus(res, 202, 'Downloading FlareSolverr');
  }),
);

router.post(
  '/solver',
  handle(async (_req, res) => {
    try {
      installAnimeEngineSolver();
    } catch (error) {
      if (error instanceof EngineDownloadError) {
        throw new DuplicateResourceError(error.message);
      }
      throw error;
    }
    return sendStatus(res, 202, 'Downloading FlareSolverr');
  }),
);

router.delete(
  '/solver',
  handle(async (_req, res) => {
    await uninstallAnimeEngineSolver();
    return sendStatus(res, 200, 'FlareSolverr removed');
  }),
);

router.post(
  '/solver/test',
  validateBody(solverTestSchema),
  handle(async (req, res) => {
    const body = req.validated as z.infer<typeof solverTestSchema>;
    try {
      const result = await testAnimeEngineSolver(body);
      return HTTPSuccessResponse(res, 200, 'Solver connection verified', result);
    } catch (error) {
      throw new UpstreamError(error instanceof Error ? error.message : String(error));
    }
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
