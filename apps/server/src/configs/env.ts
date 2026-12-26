import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { dohUrlSchema, sourceUserAgentSchema } from '@projekt-manga/schemas';
import { parseTrustedExtensionSigningKeys } from '../utils/extensionSignature.js';

export const DEFAULT_CLIENT_URL = 'http://localhost:3000';

const blankAsUnset = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const envSchema = z.object({
  DATABASE_URL: z.string().min(1).optional(),
  PROJEKT_MANGA_DATA_DIR: z.preprocess(blankAsUnset, z.string().min(1).optional()),
  SERVER_PORT: z.coerce.number().int().positive().default(4000),
  SERVER_HOST: z.string().min(1).optional(),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  CLIENT_URL: z.string().url().default(DEFAULT_CLIENT_URL),
  TRUST_PROXY: z.string().min(1).optional(),
  ADMIN_TOKEN: z.string().min(16).optional(),
  BACKUP_DIR: z.string().min(1).optional(),
  BACKUP_INTERVAL_HOURS: z.coerce.number().int().min(0).optional(),
  BACKUP_KEEP: z.coerce.number().int().min(1).optional(),
  EXTENSION_REPOSITORY_TRUST_KEYS: z.string().default('{}'),
  SOURCE_USER_AGENT: z.preprocess(blankAsUnset, sourceUserAgentSchema.optional()),
  SOURCE_DOH_URL: z.preprocess(blankAsUnset, dohUrlSchema.optional()),
  ALERTS_ALLOW_PRIVATE_HOSTS: z.preprocess(blankAsUnset, z.enum(['true', 'false']).optional()),
  TRANSLATE_PROVIDER: z.preprocess(blankAsUnset, z.enum(['libretranslate', 'deepl']).optional()),
  TRANSLATE_URL: z.preprocess(blankAsUnset, z.string().url().optional()),
  TRANSLATE_API_KEY: z.preprocess(blankAsUnset, z.string().min(1).optional()),
  TRANSLATE_ALLOW_PRIVATE_HOSTS: z.preprocess(blankAsUnset, z.enum(['true', 'false']).optional()),
  REGISTRATION: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toLowerCase() || undefined : v),
    z.enum(['open', 'closed']).optional(),
  ),
  TOKEN_ENCRYPTION_KEY: z.preprocess(
    blankAsUnset,
    z
      .string()
      .refine(
        (value) => /^[0-9a-f]{64}$/i.test(value) || Buffer.from(value, 'base64').length === 32,
        {
          message: 'must decode to exactly 32 bytes (base64 or 64-character hex)',
        },
      )
      .optional(),
  ),
  ALLOW_ANONYMOUS_REMOTE: z.preprocess(blankAsUnset, z.enum(['true', 'false']).optional()),
  ENABLE_API_DOCS: z.preprocess(blankAsUnset, z.enum(['true', 'false']).optional()),
  COOKIE_SECURE: z.preprocess(blankAsUnset, z.enum(['true', 'false']).optional()),
});

export interface DatabaseConfig {
  url: string;
  file: string;
}

export type Env = z.infer<typeof envSchema>;

export const DEFAULT_DATABASE_URL = 'file:./data/projektmanga.db';

/**
 * Resolves the OS-standard Desktop app data directory (`%APPDATA%\@projekt-manga\desktop` on
 * Windows, `~/Library/Application Support/@projekt-manga/desktop` on macOS,
 * `$XDG_CONFIG_HOME/@projekt-manga/desktop` or `~/.config/@projekt-manga/desktop` on Linux).
 */
export function resolveOsDesktopDataDir(
  envLike: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    const appData = envLike.APPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, '@projekt-manga', 'desktop');
  }
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', '@projekt-manga', 'desktop');
  }
  const configHome = envLike.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
  return path.join(configHome, '@projekt-manga', 'desktop');
}

/**
 * Resolves the shared data directory for database, extensions, thumbnails, engines, backups,
 * and shared UI settings:
 * 1. Explicit `PROJEKT_MANGA_DATA_DIR` override.
 * 2. Directory containing explicit `DATABASE_URL` (`file:...`).
 * 3. Outside tests, if local `./data/projektmanga.db` does not exist yet and the OS Desktop
 *    data directory already exists, share the Desktop directory so standalone Web + installed
 *    Desktop use the same library and settings by default.
 * 4. Fallback to `<cwd>/data`.
 */
export function resolveSharedDataDir(
  envLike: {
    DATABASE_URL?: string;
    PROJEKT_MANGA_DATA_DIR?: string;
    NODE_ENV?: string;
  } = process.env,
): string {
  const explicitDir = envLike.PROJEKT_MANGA_DATA_DIR?.trim();
  if (explicitDir) {
    return path.resolve(explicitDir);
  }
  const databaseUrl = envLike.DATABASE_URL?.trim();
  if (databaseUrl && databaseUrl.startsWith('file:')) {
    return path.dirname(path.resolve(databaseUrl.slice('file:'.length)));
  }
  const localDir = path.resolve(process.cwd(), 'data');
  if (envLike.NODE_ENV !== 'test' && !fs.existsSync(path.join(localDir, 'projektmanga.db'))) {
    const desktopDir = resolveOsDesktopDataDir();
    if (fs.existsSync(desktopDir)) {
      return desktopDir;
    }
  }
  return localDir;
}

/**
 * Resolves Express `trust proxy` setting; defaults to `loopback` so direct clients
 * cannot spoof `X-Forwarded-For` to bypass per-IP auth rate limits.
 */
export function resolveTrustProxy(raw: string | undefined): boolean | number | string {
  const value = raw?.trim();
  if (!value) return 'loopback';
  if (value === 'false') return false;
  if (value === 'true') return true;

  const hops = Number(value);
  if (Number.isInteger(hops) && hops >= 0) return hops;

  return value;
}

/** Resolves and validates the SQLite `DATABASE_URL`. */
export function resolveDatabaseConfig(env: Env): DatabaseConfig {
  const explicitDb = env.DATABASE_URL?.trim();
  let raw = explicitDb;
  if (!raw) {
    if (env.PROJEKT_MANGA_DATA_DIR?.trim()) {
      raw = `file:${path.join(path.resolve(env.PROJEKT_MANGA_DATA_DIR.trim()), 'projektmanga.db')}`;
    } else if (env.NODE_ENV !== 'test') {
      const localDb = path.resolve(process.cwd(), 'data', 'projektmanga.db');
      const desktopDir = resolveOsDesktopDataDir();
      raw =
        !fs.existsSync(localDb) && fs.existsSync(desktopDir)
          ? `file:${path.join(desktopDir, 'projektmanga.db')}`
          : DEFAULT_DATABASE_URL;
    } else {
      raw = DEFAULT_DATABASE_URL;
    }
  }

  if (/^(mysql|mariadb|postgres|postgresql):/i.test(raw)) {
    throw new Error(
      `DATABASE_URL points at a ${raw.split(':')[0]} server, but this app now uses SQLite. ` +
        `Set DATABASE_URL to a file URL (e.g. ${DEFAULT_DATABASE_URL}) and import your old ` +
        'data with apps/server/scripts/import-sqlite-snapshot.mjs.',
    );
  }

  if (!raw.startsWith('file:')) {
    throw new Error(
      `DATABASE_URL must be a SQLite file URL starting with "file:" (got "${raw}"). ` +
        `Example: ${DEFAULT_DATABASE_URL}`,
    );
  }

  return { url: raw, file: raw.slice('file:'.length) };
}

let cached: Env | null = null;

/** Parses and caches `process.env` on demand so test imports of `app.ts` need no `.env`. */
export function loadEnv(): Env {
  if (cached) {
    return cached;
  }
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  cached = parsed.data;
  return cached;
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '127.0.0.1' ||
    host === '::1' ||
    /^127\.\d+\.\d+\.\d+$/.test(host)
  );
}

// Warn rather than fail closed: the desktop installer intentionally omits CLIENT_URL and
// proxies requests locally without sending an Origin header.
function warnAboutSuspectProductionConfig(env: Env): void {
  if (env.NODE_ENV !== 'production') return;

  if (env.CLIENT_URL === DEFAULT_CLIENT_URL && !process.env.CLIENT_URL) {
    console.warn(
      `[config] NODE_ENV=production but CLIENT_URL is unset, so CORS will accept only ${DEFAULT_CLIENT_URL}. ` +
        'A browser on any other origin will be refused, and the SameSite=Lax session cookie will be dropped — ' +
        'login will appear to succeed and then do nothing. Set CLIENT_URL to the exact origin the web app is ' +
        'served from. (Expected and harmless in the desktop installer, which reaches the API through its own proxy.)',
    );
    return;
  }

  if (env.COOKIE_SECURE === 'false') return;
  try {
    const parsed = new URL(env.CLIENT_URL);
    if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
      console.warn(
        `[config] NODE_ENV=production with plain-HTTP CLIENT_URL (${env.CLIENT_URL}), so browsers on non-localhost HTTP ` +
          'origins will drop the Secure session cookie and sign-in will silently fail. Serve over HTTPS, or set ' +
          'COOKIE_SECURE=false only on a trusted private LAN.',
      );
    }
  } catch {
    // CLIENT_URL is already schema-validated as a URL above.
  }
}

/** Validates all startup environment configuration, database URL, and extension trust keys. */
export function assertValidEnv(): void {
  const env = loadEnv();
  resolveDatabaseConfig(env);
  parseTrustedExtensionSigningKeys(env.EXTENSION_REPOSITORY_TRUST_KEYS);
  warnAboutSuspectProductionConfig(env);
}

/** Resets the cached environment object (intended for tests). */
export function resetEnvCacheForTests(): void {
  cached = null;
}
