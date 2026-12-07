import crypto from 'node:crypto';
import axios, { type AxiosRequestConfig, type AxiosResponse } from 'axios';
import type { Readable } from 'node:stream';
import type { SourceErrorCode } from '@projekt-manga/types';

export interface TorrServerConnection {
  /** Base URL without trailing slash (e.g. `http://127.0.0.1:8090`). */
  baseUrl: string;
  /** Ready HTTP Authorization header value when Basic Auth is configured. */
  authorization?: string;
}

export interface TorrServerFileStat {
  index: number;
  path: string;
  length: number;
}

export interface TorrServerTorrentStat {
  hash: string;
  title: string;
  files: TorrServerFileStat[];
}

export class TorrServerError extends Error {
  readonly code: SourceErrorCode;
  constructor(code: SourceErrorCode, message: string) {
    super(message);
    this.name = 'TorrServerError';
    this.code = code;
  }
}

const STREAM_TOKEN_KEY = crypto.randomBytes(32);
export const TORRENT_STREAM_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;
const RANGE_HEADER_RE = /^bytes=\d*-\d*(,\s*\d*-\d*)*$/;
const VIDEO_EXT_RE = /\.(?:mp4|mkv|webm|m4v|avi|mov|ts|m2ts|flv|ogv|m3u8)$/i;

export interface TorrentStreamTokenPayload {
  hash: string;
  index: number;
  fileName: string;
  expiresAt: number;
}

const signToken = (payload: string) =>
  crypto.createHmac('sha256', STREAM_TOKEN_KEY).update(payload).digest('base64url');

/** Signs a short-lived token authorizing `/api/torrents/stream/:hash/:index` playback. */
export function createTorrentStreamToken(
  input: Omit<TorrentStreamTokenPayload, 'expiresAt'>,
  now = Date.now(),
): string {
  const payload = Buffer.from(
    JSON.stringify({
      hash: input.hash.toLowerCase(),
      index: input.index,
      fileName: input.fileName || 'video.mp4',
      expiresAt: now + TORRENT_STREAM_TOKEN_TTL_MS,
    }),
  ).toString('base64url');
  return `${payload}.${signToken(payload)}`;
}

/** Verifies a stream token created by this process, returning null if altered or expired. */
export function readTorrentStreamToken(
  token: string,
  now = Date.now(),
): TorrentStreamTokenPayload | null {
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const expected = Buffer.from(signToken(payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    ) as TorrentStreamTokenPayload;
    if (
      typeof parsed.hash !== 'string' ||
      !/^[a-f0-9]{40}$/.test(parsed.hash) ||
      typeof parsed.index !== 'number' ||
      !Number.isInteger(parsed.index) ||
      parsed.index < 0 ||
      typeof parsed.fileName !== 'string' ||
      typeof parsed.expiresAt !== 'number'
    ) {
      return null;
    }
    return parsed.expiresAt > now ? parsed : null;
  } catch {
    return null;
  }
}

export function isVideoFilePath(filePath: string): boolean {
  return VIDEO_EXT_RE.test(filePath.trim());
}

/** Builds a TorrServer sequential HTTP stream URL (`/stream/<name>?link=<hash>&index=<n>&play`). */
export function buildTorrServerStreamUrl(
  baseUrl: string,
  hash: string,
  fileIndex: number,
  fileName = 'video.mp4',
): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const safeName = encodeURIComponent(fileName.split(/[\\/]/).pop() || 'video.mp4');
  return `${cleanBase}/stream/${safeName}?link=${encodeURIComponent(hash.toLowerCase())}&index=${fileIndex}&play`;
}

/** Builds an authenticated, server-proxied stream path for browser `<video>` playback. */
export function buildTorrentProxyStreamPath(
  hash: string,
  fileIndex: number,
  fileName = 'video.mp4',
): string {
  const cleanHash = hash.toLowerCase();
  const cleanName = fileName.split(/[\\/]/).pop() || 'video.mp4';
  const token = createTorrentStreamToken({
    hash: cleanHash,
    index: fileIndex,
    fileName: cleanName,
  });
  return `/api/torrents/stream/${encodeURIComponent(cleanHash)}/${fileIndex}?t=${token}`;
}

function authHeaders(connection: TorrServerConnection): Record<string, string> {
  return connection.authorization ? { Authorization: connection.authorization } : {};
}

function classifyAxiosError(error: unknown, fallback: string): TorrServerError {
  if (error instanceof TorrServerError) return error;
  if (axios.isAxiosError(error)) {
    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
      return new TorrServerError('TIMEOUT', 'TorrServer timed out before answering');
    }
    if (!error.response) {
      return new TorrServerError('NETWORK_ERROR', fallback);
    }
    if (error.response.status === 401 || error.response.status === 403) {
      return new TorrServerError('BLOCKED', 'TorrServer rejected the configured credentials');
    }
    if (error.response.status === 404) {
      return new TorrServerError('NOT_FOUND', 'Torrent was not found on TorrServer');
    }
    return new TorrServerError(
      'UPSTREAM_ERROR',
      `TorrServer answered with status ${error.response.status}`,
    );
  }
  return new TorrServerError('UPSTREAM_ERROR', fallback);
}

/** Checks that TorrServer is reachable via `GET /echo` and returns its version string. */
export async function pingTorrServer(
  connection: TorrServerConnection,
): Promise<{ version: string }> {
  try {
    const response = await axios.get<string>(`${connection.baseUrl}/echo`, {
      timeout: 8000,
      headers: {
        Accept: 'text/plain, */*',
        ...authHeaders(connection),
      },
      responseType: 'text',
      proxy: false,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    if (response.status === 401 || response.status === 403) {
      throw new TorrServerError('BLOCKED', 'TorrServer rejected the configured credentials');
    }
    if (response.status < 200 || response.status >= 300) {
      throw new TorrServerError(
        'UPSTREAM_ERROR',
        `TorrServer answered with status ${response.status}`,
      );
    }
    const version =
      typeof response.data === 'string' && response.data.trim()
        ? response.data.trim().slice(0, 80)
        : 'TorrServer';
    return { version };
  } catch (error) {
    throw classifyAxiosError(
      error,
      'Could not reach TorrServer. Check that TorrServer is running.',
    );
  }
}

interface RawTorrServerFileStat {
  id?: unknown;
  path?: unknown;
  length?: unknown;
}

interface RawTorrServerResponse {
  hash?: unknown;
  title?: unknown;
  name?: unknown;
  file_stats?: unknown;
}

function parseTorrServerStat(
  data: unknown,
  fallbackHash?: string,
  fallbackTitle?: string,
): TorrServerTorrentStat {
  const body = (data && typeof data === 'object' ? data : {}) as RawTorrServerResponse;
  const hash =
    typeof body.hash === 'string' && /^[a-fA-F0-9]{40}$/.test(body.hash.trim())
      ? body.hash.trim().toLowerCase()
      : (fallbackHash?.toLowerCase() ?? '');
  if (!hash) {
    throw new TorrServerError('UPSTREAM_ERROR', 'TorrServer did not return a valid torrent hash');
  }
  const title =
    (typeof body.title === 'string' && body.title.trim()) ||
    (typeof body.name === 'string' && body.name.trim()) ||
    fallbackTitle ||
    hash;

  const rawFiles = Array.isArray(body.file_stats)
    ? (body.file_stats as RawTorrServerFileStat[])
    : [];
  const files: TorrServerFileStat[] = rawFiles
    .map((entry, idx) => {
      const id =
        typeof entry.id === 'number' && Number.isInteger(entry.id) && entry.id >= 0
          ? entry.id
          : idx + 1;
      const filePath =
        typeof entry.path === 'string' && entry.path.trim() ? entry.path.trim() : `file-${id}`;
      const length = typeof entry.length === 'number' && entry.length >= 0 ? entry.length : 0;
      return { index: id, path: filePath, length };
    })
    .filter((file) => Boolean(file.path));

  return { hash, title, files };
}

/**
 * Adds a magnet URI or `.torrent` URL to TorrServer and waits briefly for file metadata
 * if the initial response has no `file_stats` yet.
 */
export async function addTorrentToTorrServer(
  connection: TorrServerConnection,
  link: string,
  title?: string,
): Promise<TorrServerTorrentStat> {
  try {
    const addRes = await axios.post<unknown>(
      `${connection.baseUrl}/torrents`,
      {
        action: 'add',
        link,
        ...(title ? { title } : {}),
        save_to_db: false,
      },
      {
        timeout: 20_000,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...authHeaders(connection),
        },
        proxy: false,
        maxRedirects: 0,
        validateStatus: () => true,
      },
    );

    if (addRes.status === 401 || addRes.status === 403) {
      throw new TorrServerError('BLOCKED', 'TorrServer rejected the configured credentials');
    }
    if (addRes.status < 200 || addRes.status >= 300) {
      throw new TorrServerError(
        'UPSTREAM_ERROR',
        `TorrServer could not add torrent (status ${addRes.status})`,
      );
    }

    let stat = parseTorrServerStat(addRes.data, undefined, title);
    if (stat.files.length > 0) return stat;

    // Metadata for magnet links may take a moment to resolve over DHT/trackers.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const getRes = await axios.post<unknown>(
        `${connection.baseUrl}/torrents`,
        { action: 'get', hash: stat.hash },
        {
          timeout: 10_000,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            ...authHeaders(connection),
          },
          proxy: false,
          maxRedirects: 0,
          validateStatus: () => true,
        },
      );
      if (getRes.status >= 200 && getRes.status < 300 && getRes.data) {
        stat = parseTorrServerStat(getRes.data, stat.hash, stat.title);
        if (stat.files.length > 0) return stat;
      }
    }

    return stat;
  } catch (error) {
    throw classifyAxiosError(error, 'Could not reach TorrServer while resolving torrent');
  }
}

/**
 * Opens a Range-capable stream directly against the admin-configured TorrServer instance.
 * Never allows arbitrary hosts: always builds the URL from `connection.baseUrl`.
 */
export async function openTorrServerStream(
  connection: TorrServerConnection,
  options: {
    hash: string;
    index: number;
    fileName?: string;
    range?: string;
    method: 'GET' | 'HEAD';
    signal: AbortSignal;
  },
): Promise<AxiosResponse<Readable>> {
  const url = buildTorrServerStreamUrl(
    connection.baseUrl,
    options.hash,
    options.index,
    options.fileName,
  );
  const headers: Record<string, string> = {
    Accept: '*/*',
    ...authHeaders(connection),
  };
  if (options.range && RANGE_HEADER_RE.test(options.range)) {
    headers.Range = options.range;
  }

  const config: AxiosRequestConfig = {
    timeout: 30_000,
    signal: options.signal,
    headers,
    proxy: false,
    maxRedirects: 0,
    validateStatus: () => true,
  };

  if (options.method === 'HEAD') {
    const headRes = await axios.head<Readable>(url, config);
    if (headRes.status !== 405 && headRes.status !== 501) {
      return headRes;
    }
  }

  return axios.get<Readable>(url, { ...config, responseType: 'stream' });
}
