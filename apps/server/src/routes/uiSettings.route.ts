import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import express, { type Request, type Response, type NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { resolveSharedDataDir } from '../configs/env.js';
import { requireAdmin } from '../middleware/admin.middleware.js';
import { HTTPSuccessResponse, rateLimitBody } from '../utils/responseHandlers.js';
import { ValidationError } from '../utils/customErrors.js';

export type UiSettingValue = string | boolean | number;

export interface UiSettingsSnapshot {
  settings: Record<string, UiSettingValue>;
  view?: 'grid' | 'compact' | 'list';
  sort?: 'latest' | 'title' | 'rating' | 'progress' | 'lastRead';
  sortDir?: 'asc' | 'desc';
  updatedAt: number;
}

const VALID_VIEWS = new Set(['grid', 'compact', 'list']);
const VALID_SORTS = new Set(['latest', 'title', 'rating', 'progress', 'lastRead']);
const VALID_SORT_DIRS = new Set(['asc', 'desc']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SETTINGS_KEYS = 256;
const MAX_SETTING_STRING_LEN = 4096;

let writeQueue: Promise<void> = Promise.resolve();
function withWriteLock<T>(work: () => Promise<T>): Promise<T> {
  const prev = writeQueue;
  let release!: () => void;
  writeQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  return prev.then(work).finally(release);
}

const anonymousNeedsAdmin = (req: Request, res: Response, next: NextFunction) =>
  req.user ? next() : requireAdmin(req, res, next);

function uiSettingsFile(): string {
  return path.join(resolveSharedDataDir(), 'ui-settings.json');
}

export function sanitizeUiSettingsPayload(raw: unknown): UiSettingsSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const settings: Record<string, UiSettingValue> = Object.create(null) as Record<
    string,
    UiSettingValue
  >;
  let keyCount = 0;
  if (obj.settings && typeof obj.settings === 'object' && !Array.isArray(obj.settings)) {
    for (const [key, value] of Object.entries(obj.settings as Record<string, unknown>)) {
      if (keyCount >= MAX_SETTINGS_KEYS) break;
      if (key.length > 256 || FORBIDDEN_KEYS.has(key)) continue;
      if (typeof value === 'string') {
        if (value.length <= MAX_SETTING_STRING_LEN) {
          settings[key] = value;
          keyCount += 1;
        }
      } else if (
        typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value))
      ) {
        settings[key] = value;
        keyCount += 1;
      }
    }
  }
  const now = Date.now();
  const maxUpdatedAt = now + 5 * 60 * 1000;
  const out: UiSettingsSnapshot = {
    settings: { ...settings },
    updatedAt:
      typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
        ? Math.min(Math.trunc(obj.updatedAt), maxUpdatedAt)
        : now,
  };
  if (typeof obj.view === 'string' && VALID_VIEWS.has(obj.view)) {
    out.view = obj.view as UiSettingsSnapshot['view'];
  }
  if (typeof obj.sort === 'string' && VALID_SORTS.has(obj.sort)) {
    out.sort = obj.sort as UiSettingsSnapshot['sort'];
  }
  if (typeof obj.sortDir === 'string' && VALID_SORT_DIRS.has(obj.sortDir)) {
    out.sortDir = obj.sortDir as UiSettingsSnapshot['sortDir'];
  }
  return out;
}

const router = express.Router();

const uiSettingsRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitBody('Too many UI settings requests — please try again shortly.'),
});

router.use(uiSettingsRateLimit);

router.get('/', anonymousNeedsAdmin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const file = uiSettingsFile();
    let parsed: UiSettingsSnapshot | null = null;
    try {
      const raw = await fsp.readFile(file, 'utf8');
      parsed = sanitizeUiSettingsPayload(JSON.parse(raw));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[ui-settings] Ignoring unreadable ui-settings.json');
      }
    }
    return HTTPSuccessResponse(res, 200, 'OK', parsed);
  } catch (error) {
    return next(error);
  }
});

router.put('/', requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clean = sanitizeUiSettingsPayload(req.body);
    if (!clean) {
      throw new ValidationError('Invalid UI settings payload');
    }
    const file = uiSettingsFile();
    const conflict = await withWriteLock(async (): Promise<UiSettingsSnapshot | null> => {
      try {
        const raw = await fsp.readFile(file, 'utf8');
        const existing = sanitizeUiSettingsPayload(JSON.parse(raw));
        if (existing && existing.updatedAt > clean.updatedAt) {
          return existing;
        }
      } catch {
        // Missing or unreadable file: proceed with write.
      }
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
      try {
        await fsp.writeFile(temp, JSON.stringify(clean, null, 2), 'utf8');
        try {
          await fsp.rename(temp, file);
        } catch {
          // Windows fallback if another process holds a transient handle during rename.
          await fsp.copyFile(temp, file);
          await fsp.rm(temp, { force: true }).catch(() => undefined);
        }
      } catch (error) {
        await fsp.rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
      return null;
    });
    if (conflict) {
      return res.status(409).json({
        success: false,
        message: 'UI settings conflict: newer settings already saved',
        code: 'CONFLICT',
        data: conflict,
      });
    }
    return HTTPSuccessResponse(res, 200, 'OK', clean);
  } catch (error) {
    return next(error);
  }
});

export default router;
