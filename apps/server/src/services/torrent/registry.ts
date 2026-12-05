import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  CreateTorrentIndexerParsed,
  UpdateTorrentIndexerBody,
  UpdateTorrentSettingsBody,
} from '@projekt-manga/schemas';
import {
  CONTENT_KIND_VALUES,
  type ContentKind,
  type Source,
  type SourceSummary,
  type TorrentIndexer,
  type TorrentIndexerFormat,
  type TorrentSettings,
  type TorrentStatus,
} from '@projekt-manga/types';
import { NotFoundError } from '../../utils/customErrors.js';
import { decryptToken, encryptToken } from '../../utils/tokenCrypto.js';
import { createTorrentSource, TORRENT_SOURCE_PREFIX } from './source.js';
import { pingTorrServer, type TorrServerConnection } from './torrserver.js';

export { TORRENT_SOURCE_PREFIX };

interface StoredTorrentSettings {
  torrserver_url: string;
  username: string | null;
  password_encrypted: string | null;
  allow_local_indexers: boolean;
}

interface StoredTorrentIndexer {
  id: string;
  name: string;
  url: string;
  format: TorrentIndexerFormat;
  kind: ContentKind;
  lang: string;
  isNSFW: boolean;
  enabled: boolean;
  api_key_encrypted: string | null;
  created_at: string;
}

const DEFAULT_SETTINGS: StoredTorrentSettings = {
  torrserver_url: '',
  username: null,
  password_encrypted: null,
  allow_local_indexers: false,
};

let overrideDir: string | null = null;
let cachedSettings: StoredTorrentSettings | undefined;
let cachedIndexers: StoredTorrentIndexer[] | undefined;
const sourceInstances = new Map<string, Source>();

function storageDir(): string {
  if (overrideDir) return overrideDir;
  if (process.env.NODE_ENV === 'test') {
    return path.join(os.tmpdir(), `projekt-manga-torrent-test-${process.pid}`);
  }
  const databaseUrl = process.env.DATABASE_URL?.trim() || 'file:./data/projektmanga.db';
  const rawPath = databaseUrl.startsWith('file:') ? databaseUrl.slice('file:'.length) : databaseUrl;
  return path.dirname(path.resolve(rawPath));
}

function settingsFile(): string {
  return path.join(storageDir(), 'torrent-settings.json');
}

function indexersFile(): string {
  return path.join(storageDir(), 'torrent-indexers.json');
}

function normalizeServerBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const parsed = new URL(trimmed);
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
}

function safeOrigin(raw: string): string {
  try {
    return new URL(raw).origin;
  } catch {
    return '';
  }
}

async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tempPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  await fsp.rename(tempPath, filePath);
}

function sanitizeSettings(raw: unknown): StoredTorrentSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_SETTINGS };
  }
  const value = raw as Record<string, unknown>;
  let torrserver_url = '';
  if (typeof value.torrserver_url === 'string' && value.torrserver_url.trim()) {
    try {
      const parsed = new URL(value.torrserver_url.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        torrserver_url = normalizeServerBaseUrl(parsed.href);
      }
    } catch {
      torrserver_url = '';
    }
  }
  const username =
    typeof value.username === 'string' && value.username.trim() && !/[:\r\n]/.test(value.username)
      ? value.username.trim()
      : null;
  const password_encrypted =
    typeof value.password_encrypted === 'string' && value.password_encrypted
      ? value.password_encrypted
      : null;
  return {
    torrserver_url,
    username,
    password_encrypted,
    allow_local_indexers: value.allow_local_indexers === true,
  };
}

function sanitizeIndexer(raw: unknown): StoredTorrentIndexer | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value.id)) return null;
  if (typeof value.name !== 'string' || !value.name.trim()) return null;
  if (typeof value.url !== 'string' || !/^https?:\/\//i.test(value.url.trim())) return null;
  const format: TorrentIndexerFormat = value.format === 'rss' ? 'rss' : 'torznab';
  const kind: ContentKind = (CONTENT_KIND_VALUES as readonly string[]).includes(String(value.kind))
    ? (value.kind as ContentKind)
    : 'anime';
  return {
    id: value.id,
    name: value.name.trim(),
    url: value.url.trim(),
    format,
    kind,
    lang: typeof value.lang === 'string' && value.lang.trim() ? value.lang.trim() : 'en',
    isNSFW: value.isNSFW === true,
    enabled: value.enabled !== false,
    api_key_encrypted:
      typeof value.api_key_encrypted === 'string' && value.api_key_encrypted
        ? value.api_key_encrypted
        : null,
    created_at:
      typeof value.created_at === 'string' && value.created_at
        ? value.created_at
        : new Date().toISOString(),
  };
}

function readStoredSettings(): StoredTorrentSettings {
  if (cachedSettings !== undefined) return cachedSettings;
  try {
    cachedSettings = sanitizeSettings(JSON.parse(fs.readFileSync(settingsFile(), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[Torrent] Ignoring unreadable torrent-settings.json');
    }
    cachedSettings = { ...DEFAULT_SETTINGS };
  }
  return cachedSettings;
}

function readStoredIndexers(): StoredTorrentIndexer[] {
  if (cachedIndexers !== undefined) return cachedIndexers;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(indexersFile(), 'utf8'));
    if (Array.isArray(parsed)) {
      cachedIndexers = parsed
        .map(sanitizeIndexer)
        .filter((entry): entry is StoredTorrentIndexer => entry !== null);
    } else {
      cachedIndexers = [];
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[Torrent] Ignoring unreadable torrent-indexers.json');
    }
    cachedIndexers = [];
  }
  return cachedIndexers;
}

function toPublicSettings(stored: StoredTorrentSettings): TorrentSettings {
  return {
    torrserver_url: stored.torrserver_url,
    has_auth: Boolean(stored.password_encrypted),
    username: stored.username,
    allow_local_indexers: stored.allow_local_indexers,
  };
}

function toPublicIndexer(stored: StoredTorrentIndexer): TorrentIndexer {
  return {
    id: stored.id,
    name: stored.name,
    url: stored.url,
    format: stored.format,
    kind: stored.kind,
    lang: stored.lang,
    isNSFW: stored.isNSFW,
    enabled: stored.enabled,
    has_api_key: stored.api_key_encrypted !== null,
    created_at: stored.created_at,
  };
}

function decryptOptionalSecret(encrypted: string | null): string | null {
  if (!encrypted) return null;
  try {
    return decryptToken(encrypted);
  } catch {
    return null;
  }
}

export function getTorrentSettings(): TorrentSettings {
  return toPublicSettings(readStoredSettings());
}

export async function updateTorrentSettings(
  body: UpdateTorrentSettingsBody,
): Promise<TorrentSettings> {
  const prev = readStoredSettings();
  const nextUrl =
    body.torrserver_url !== undefined
      ? normalizeServerBaseUrl(body.torrserver_url)
      : prev.torrserver_url;
  const nextUsername = body.username !== undefined ? body.username?.trim() || null : prev.username;

  let nextPasswordEncrypted = prev.password_encrypted;
  if (body.clear_password || !nextUsername || !nextUrl) {
    nextPasswordEncrypted = null;
  }
  // Never send an existing saved password to a different server URL.
  if (nextUrl !== prev.torrserver_url) {
    nextPasswordEncrypted = null;
  }
  if (body.password && nextUsername && nextUrl) {
    nextPasswordEncrypted = encryptToken(body.password);
  }

  const next: StoredTorrentSettings = {
    torrserver_url: nextUrl,
    username: nextUrl ? nextUsername : null,
    password_encrypted: nextPasswordEncrypted,
    allow_local_indexers:
      body.allow_local_indexers !== undefined
        ? body.allow_local_indexers
        : prev.allow_local_indexers,
  };

  await atomicWriteJson(settingsFile(), next);
  cachedSettings = next;
  return toPublicSettings(next);
}

/** Internal connection descriptor for server-side TorrServer requests, or null if unconfigured. */
export function readTorrServerConnection(): TorrServerConnection | null {
  const stored = readStoredSettings();
  if (!stored.torrserver_url) return null;
  const password = decryptOptionalSecret(stored.password_encrypted);
  const authorization =
    stored.username && password !== null
      ? `Basic ${Buffer.from(`${stored.username}:${password}`, 'utf8').toString('base64')}`
      : undefined;
  return {
    baseUrl: stored.torrserver_url,
    ...(authorization ? { authorization } : {}),
  };
}

export function listTorrentIndexers(): TorrentIndexer[] {
  return readStoredIndexers().map(toPublicIndexer);
}

export async function createTorrentIndexer(
  body: CreateTorrentIndexerParsed,
): Promise<TorrentIndexer> {
  const indexers = [...readStoredIndexers()];
  const created: StoredTorrentIndexer = {
    id: crypto.randomBytes(8).toString('hex'),
    name: body.name.trim(),
    url: body.url.trim(),
    format: body.format,
    kind: body.kind,
    lang: body.lang.trim(),
    isNSFW: body.isNSFW,
    enabled: body.enabled,
    api_key_encrypted: body.api_key ? encryptToken(body.api_key) : null,
    created_at: new Date().toISOString(),
  };
  indexers.push(created);
  await atomicWriteJson(indexersFile(), indexers);
  cachedIndexers = indexers;
  return toPublicIndexer(created);
}

export async function updateTorrentIndexer(
  id: string,
  body: UpdateTorrentIndexerBody,
): Promise<TorrentIndexer> {
  const indexers = [...readStoredIndexers()];
  const idx = indexers.findIndex((entry) => entry.id === id);
  if (idx === -1) {
    throw new NotFoundError('Torrent indexer not found');
  }
  const prev = indexers[idx];
  const nextUrl = body.url !== undefined ? body.url.trim() : prev.url;

  let nextApiKeyEncrypted = prev.api_key_encrypted;
  if (body.clear_api_key) {
    nextApiKeyEncrypted = null;
  } else if (body.url !== undefined && safeOrigin(nextUrl) !== safeOrigin(prev.url)) {
    // Do not reuse a saved API key across a different indexer origin.
    nextApiKeyEncrypted = null;
  }
  if (body.api_key) {
    nextApiKeyEncrypted = encryptToken(body.api_key);
  }

  const updated: StoredTorrentIndexer = {
    ...prev,
    name: body.name !== undefined ? body.name.trim() : prev.name,
    url: nextUrl,
    format: body.format ?? prev.format,
    kind: body.kind ?? prev.kind,
    lang: body.lang !== undefined ? body.lang.trim() : prev.lang,
    isNSFW: body.isNSFW ?? prev.isNSFW,
    enabled: body.enabled ?? prev.enabled,
    api_key_encrypted: nextApiKeyEncrypted,
  };

  indexers[idx] = updated;
  await atomicWriteJson(indexersFile(), indexers);
  cachedIndexers = indexers;
  sourceInstances.delete(`${TORRENT_SOURCE_PREFIX}${id}`);
  return toPublicIndexer(updated);
}

export async function deleteTorrentIndexer(id: string): Promise<void> {
  const indexers = readStoredIndexers();
  const next = indexers.filter((entry) => entry.id !== id);
  if (next.length === indexers.length) {
    throw new NotFoundError('Torrent indexer not found');
  }
  await atomicWriteJson(indexersFile(), next);
  cachedIndexers = next;
  sourceInstances.delete(`${TORRENT_SOURCE_PREFIX}${id}`);
}

export async function getTorrentStatus(): Promise<TorrentStatus> {
  const indexers = readStoredIndexers();
  const indexer_count = indexers.length;
  const enabled_indexer_count = indexers.filter((entry) => entry.enabled).length;
  const connection = readTorrServerConnection();

  if (!connection) {
    return {
      engine: 'unconfigured',
      connected: false,
      version: null,
      error: null,
      indexer_count,
      enabled_indexer_count,
    };
  }

  try {
    const { version } = await pingTorrServer(connection);
    return {
      engine: 'torrserver',
      connected: true,
      version,
      error: null,
      indexer_count,
      enabled_indexer_count,
    };
  } catch (error) {
    return {
      engine: 'torrserver',
      connected: false,
      version: null,
      error: error instanceof Error ? error.message : 'Could not reach TorrServer',
      indexer_count,
      enabled_indexer_count,
    };
  }
}

export const isTorrentSourceId = (id: string): boolean => id.startsWith(TORRENT_SOURCE_PREFIX);

export async function getTorrentSourceSummaries(): Promise<SourceSummary[]> {
  return readStoredIndexers()
    .filter((indexer) => indexer.enabled)
    .map((indexer) => ({
      id: `${TORRENT_SOURCE_PREFIX}${indexer.id}`,
      name: indexer.name,
      lang: indexer.lang,
      base_url: safeOrigin(indexer.url),
      isNSFW: indexer.isNSFW,
      provider: 'torrent' as const,
      kind: indexer.kind,
    }));
}

export async function getTorrentSource(sourceId: string): Promise<Source | undefined> {
  if (!isTorrentSourceId(sourceId)) return undefined;
  const rawId = sourceId.slice(TORRENT_SOURCE_PREFIX.length);
  const indexer = readStoredIndexers().find((entry) => entry.id === rawId && entry.enabled);
  if (!indexer) {
    sourceInstances.delete(sourceId);
    return undefined;
  }
  const existing = sourceInstances.get(sourceId);
  if (existing) return existing;

  const source = createTorrentSource(
    {
      id: indexer.id,
      name: indexer.name,
      url: indexer.url,
      format: indexer.format,
      kind: indexer.kind,
      lang: indexer.lang,
      isNSFW: indexer.isNSFW,
      apiKey: decryptOptionalSecret(indexer.api_key_encrypted),
    },
    {
      getTorrServerConnection: readTorrServerConnection,
      getAllowLocalIndexers: () => readStoredSettings().allow_local_indexers,
    },
  );
  sourceInstances.set(sourceId, source);
  return source;
}

/** Test seam: redirects torrent JSON stores to a dedicated directory and drops caches. */
export function setTorrentStorageDirForTests(dir: string | null): void {
  overrideDir = dir;
  cachedSettings = undefined;
  cachedIndexers = undefined;
  sourceInstances.clear();
}

/** Test seam: drops in-memory caches without touching disk. */
export function resetTorrentRegistryForTests(): void {
  cachedSettings = undefined;
  cachedIndexers = undefined;
  sourceInstances.clear();
}
