import axios from 'axios';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { EpisodeStream, EpisodeStreams } from '@projekt-manga/types';
import {
  assertPublicHttpUrl,
  isDisallowedRedirectHost,
  guardedHttpAgent,
  guardedHttpsAgent,
} from '../utils/ssrfGuard.js';
import { getServerUserAgent } from '../utils/userAgent.js';
import { mapConcurrent } from '../utils/mapConcurrent.js';
import { forwardedHeaders, isPlaylist, toWebVtt } from './mediaProxy.service.js';
import { imageSessionHeaders } from './sourceBrowserSession.service.js';
import {
  openTorrServerStream,
  readTorrServerConnection,
  readTorrentStreamToken,
} from './torrent/index.js';
import { UpstreamError, ValidationError } from '../utils/customErrors.js';

const execFileAsync = promisify(execFile);

const LEADING_BOM = /^\uFEFF/;
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;
const MAX_SUBTITLE_BYTES = 4 * 1024 * 1024;
const MAX_KEY_BYTES = 1024;
const MAX_SEGMENT_BYTES = 100 * 1024 * 1024;
const MAX_DIRECT_EPISODE_BYTES = 8 * 1024 * 1024 * 1024;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_RETRIES = 3;

const SAFE_MEDIA_FILENAME_RE =
  /^(?:episode\.mp4|playlist\.m3u8|seg_\d{5}\.(?:ts|m4s|mp4)|init\.(?:mp4|m4s)|sub_\d+\.vtt)$/;
const SAFE_SUBTITLE_FILENAME_RE = /^sub_\d+\.vtt$/;

export interface HlsMasterVariant {
  url: string;
  bandwidth: number;
  resolution?: string;
  codecs?: string;
  audioGroup?: string;
}

export interface HlsByteRange {
  length: number;
  offset?: number;
}

export interface HlsKeyInfo {
  method: string;
  uri?: string;
  iv?: string;
}

export interface HlsMediaSegment {
  index: number;
  sequence: number;
  url: string;
  duration: number;
  key?: HlsKeyInfo;
  byteRange?: HlsByteRange;
  discontinuity?: boolean;
}

export interface HlsMediaPlaylist {
  mediaSequence: number;
  targetDuration: number;
  initSegmentUrl: string | null;
  initSegmentByteRange?: HlsByteRange;
  isFmp4: boolean;
  segments: HlsMediaSegment[];
  endList: boolean;
}

export interface EpisodeMediaSubtitle {
  file: string;
  lang: string;
  format: 'vtt';
}

export interface EpisodeMediaManifest {
  version: 1;
  kind: 'mp4' | 'hls';
  mediaFile: string;
  remuxed: boolean;
  quality?: string;
  segmentCount?: number;
  subtitles: EpisodeMediaSubtitle[];
}

export interface DownloadEpisodeMediaOptions {
  sourceId: string;
  streams: EpisodeStreams;
  chapterDir: string;
  signal: AbortSignal;
  onProgress?: (current: number, total: number, succeeded: number) => void | Promise<void>;
  checkStorageQuota?: (additionalBytes: number) => Promise<void>;
  ffmpegPath?: string;
  concurrency?: number;
  maxRetries?: number;
}

export interface DownloadEpisodeMediaResult {
  manifest: EpisodeMediaManifest;
  totalUnits: number;
  downloadedUnits: number;
}

function parseHlsAttributes(input: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = input.length;

  while (i < len) {
    while (i < len && (input[i] === ' ' || input[i] === '\t' || input[i] === ',')) i++;
    if (i >= len) break;

    const eq = input.indexOf('=', i);
    if (eq === -1) break;

    const key = input.slice(i, eq).trim().toUpperCase();
    i = eq + 1;
    if (i >= len) break;

    let value: string;
    if (input[i] === '"') {
      i++;
      const start = i;
      while (i < len && input[i] !== '"') i++;
      value = input.slice(start, i);
      if (i < len && input[i] === '"') i++;
    } else {
      const start = i;
      while (i < len && input[i] !== ',') i++;
      value = input.slice(start, i).trim();
    }

    if (key) attrs[key] = value;
  }

  return attrs;
}

function resolveHttpUrl(uri: string, baseUrl: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed) return null;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    return resolved.href;
  } catch {
    return null;
  }
}

function parseByteRange(raw: string): HlsByteRange | undefined {
  const match = /^(\d+)(?:@(\d+))?$/.exec(raw.trim());
  if (!match) return undefined;
  const length = Number.parseInt(match[1], 10);
  if (!Number.isFinite(length) || length <= 0) return undefined;
  const offset = match[2] !== undefined ? Number.parseInt(match[2], 10) : undefined;
  return offset !== undefined && Number.isFinite(offset) ? { length, offset } : { length };
}

/** Parses `#EXT-X-STREAM-INF` variants sorted highest bandwidth first (empty for media playlists). */
export function parseHlsMasterPlaylist(text: string, baseUrl: string): HlsMasterVariant[] {
  const lines = text.replace(LEADING_BOM, '').split(/\r?\n/);
  const variants: HlsMasterVariant[] = [];
  let pendingAttrs: Record<string, string> | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pendingAttrs = parseHlsAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      continue;
    }

    if (line.startsWith('#')) continue;

    if (pendingAttrs) {
      const url = resolveHttpUrl(line, baseUrl);
      if (url) {
        const bw = Number.parseInt(
          pendingAttrs['BANDWIDTH'] ?? pendingAttrs['AVERAGE-BANDWIDTH'] ?? '0',
          10,
        );
        variants.push({
          url,
          bandwidth: Number.isFinite(bw) ? bw : 0,
          ...(pendingAttrs['RESOLUTION'] ? { resolution: pendingAttrs['RESOLUTION'] } : {}),
          ...(pendingAttrs['CODECS'] ? { codecs: pendingAttrs['CODECS'] } : {}),
          ...(pendingAttrs['AUDIO'] ? { audioGroup: pendingAttrs['AUDIO'] } : {}),
        });
      }
      pendingAttrs = null;
    }
  }

  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  return variants;
}

/** Parses an HLS media playlist's segments, `#EXT-X-MAP` init segment, and `#EXT-X-KEY` metadata. */
export function parseHlsMediaPlaylist(text: string, baseUrl: string): HlsMediaPlaylist {
  const lines = text.replace(LEADING_BOM, '').split(/\r?\n/);
  let mediaSequence = 0;
  let targetDuration = 0;
  let initSegmentUrl: string | null = null;
  let initSegmentByteRange: HlsByteRange | undefined;
  let currentKey: HlsKeyInfo | undefined;
  let pendingDuration = 0;
  let pendingByteRange: HlsByteRange | undefined;
  let pendingDiscontinuity = false;
  let endList = false;

  const lastByteRangeEndByUrl = new Map<string, number>();
  const segments: HlsMediaSegment[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const parsed = Number.parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim(), 10);
      if (Number.isFinite(parsed) && parsed >= 0) mediaSequence = parsed;
      continue;
    }

    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const parsed = Number.parseFloat(line.slice('#EXT-X-TARGETDURATION:'.length).trim());
      if (Number.isFinite(parsed) && parsed > 0) targetDuration = parsed;
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs['URI']) {
        const resolved = resolveHttpUrl(attrs['URI'], baseUrl);
        if (resolved) {
          initSegmentUrl = resolved;
          initSegmentByteRange = attrs['BYTERANGE']
            ? parseByteRange(attrs['BYTERANGE'])
            : undefined;
        }
      }
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs['METHOD'] ?? 'NONE').toUpperCase();
      if (method === 'NONE') {
        currentKey = undefined;
      } else {
        const keyUri = attrs['URI']
          ? (resolveHttpUrl(attrs['URI'], baseUrl) ?? undefined)
          : undefined;
        currentKey = {
          method,
          ...(keyUri ? { uri: keyUri } : {}),
          ...(attrs['IV'] ? { iv: attrs['IV'] } : {}),
        };
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const rawDur = line.slice('#EXTINF:'.length).split(',')[0]?.trim() ?? '0';
      const parsed = Number.parseFloat(rawDur);
      pendingDuration = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length));
      continue;
    }

    if (line === '#EXT-X-DISCONTINUITY') {
      pendingDiscontinuity = true;
      continue;
    }

    if (line === '#EXT-X-ENDLIST') {
      endList = true;
      continue;
    }

    if (line.startsWith('#')) continue;

    const url = resolveHttpUrl(line, baseUrl);
    if (!url) {
      pendingDuration = 0;
      pendingByteRange = undefined;
      pendingDiscontinuity = false;
      continue;
    }

    let resolvedRange = pendingByteRange;
    if (resolvedRange) {
      const offset = resolvedRange.offset ?? lastByteRangeEndByUrl.get(url) ?? 0;
      resolvedRange = { length: resolvedRange.length, offset };
      lastByteRangeEndByUrl.set(url, offset + resolvedRange.length);
    }

    const index = segments.length;
    segments.push({
      index,
      sequence: mediaSequence + index,
      url,
      duration: pendingDuration,
      ...(currentKey ? { key: { ...currentKey } } : {}),
      ...(resolvedRange ? { byteRange: resolvedRange } : {}),
      ...(pendingDiscontinuity ? { discontinuity: true } : {}),
    });

    pendingDuration = 0;
    pendingByteRange = undefined;
    pendingDiscontinuity = false;
  }

  const firstPath = segments[0] ? new URL(segments[0].url).pathname.toLowerCase() : '';
  const isFmp4 =
    initSegmentUrl !== null ||
    firstPath.endsWith('.m4s') ||
    firstPath.endsWith('.mp4') ||
    firstPath.endsWith('.cmfv');

  return {
    mediaSequence,
    targetDuration,
    initSegmentUrl,
    ...(initSegmentByteRange ? { initSegmentByteRange } : {}),
    isFmp4,
    segments,
    endList,
  };
}

/** Derives the 16-byte AES-128-CBC IV per RFC 8216 §5.2 from explicit hex or media sequence. */
export function deriveAes128Iv(explicitIvHex: string | undefined, mediaSequence: number): Buffer {
  if (explicitIvHex && explicitIvHex.trim()) {
    const cleaned = explicitIvHex.trim().replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]{1,32}$/.test(cleaned)) {
      throw new ValidationError(`Invalid AES-128 IV: ${explicitIvHex}`);
    }
    return Buffer.from(cleaned.padStart(32, '0'), 'hex');
  }

  const iv = Buffer.alloc(16);
  const seq = BigInt(Math.max(0, Math.floor(mediaSequence)));
  iv.writeBigUInt64BE(seq, 8);
  return iv;
}

const ffmpegCache = new Map<string, string | null>();

async function probeFfmpegBinary(candidate: string): Promise<boolean> {
  try {
    await execFileAsync(candidate, ['-version'], {
      timeout: 5_000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/** Detects an available `ffmpeg` executable from `overridePath`, `FFMPEG_PATH`, or `PATH`. */
export async function detectFfmpeg(overridePath?: string): Promise<string | null> {
  if (overridePath !== undefined) {
    const trimmed = overridePath.trim();
    if (!trimmed) return null;
    return (await probeFfmpegBinary(trimmed)) ? trimmed : null;
  }

  const envPath = process.env.FFMPEG_PATH?.trim();
  const candidates = envPath ? [envPath, 'ffmpeg'] : ['ffmpeg'];
  const cacheKey = candidates.join('\0');

  if (process.env.NODE_ENV !== 'test' && ffmpegCache.has(cacheKey)) {
    return ffmpegCache.get(cacheKey) ?? null;
  }

  for (const candidate of candidates) {
    if (await probeFfmpegBinary(candidate)) {
      if (process.env.NODE_ENV !== 'test') ffmpegCache.set(cacheKey, candidate);
      return candidate;
    }
  }

  if (process.env.NODE_ENV !== 'test') ffmpegCache.set(cacheKey, null);
  return null;
}

/** Rewrites an HLS playlist to point to local decrypted segment files with `#EXT-X-ENDLIST`. */
export function rewriteLocalMediaPlaylist(
  segmentFiles: readonly string[],
  originalPlaylist: string,
  initFile?: string | null,
): string {
  const sourceLines = originalPlaylist.replace(LEADING_BOM, '').split(/\r?\n/);
  const output: string[] = [];
  let hasHeader = false;
  let segIndex = 0;

  for (const rawLine of sourceLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (trimmed === '#EXTM3U') {
      if (!hasHeader) {
        output.push('#EXTM3U');
        hasHeader = true;
      }
      continue;
    }

    if (trimmed.startsWith('#EXT-X-KEY:') || trimmed.startsWith('#EXT-X-BYTERANGE:')) {
      continue;
    }

    if (trimmed.startsWith('#EXT-X-MAP:')) {
      if (initFile) {
        output.push(`#EXT-X-MAP:URI="${initFile}"`);
      }
      continue;
    }

    if (trimmed === '#EXT-X-ENDLIST') {
      continue;
    }

    if (trimmed.startsWith('#')) {
      output.push(trimmed);
      continue;
    }

    if (segIndex < segmentFiles.length) {
      output.push(segmentFiles[segIndex++]);
    }
  }

  if (!hasHeader) {
    output.unshift('#EXTM3U');
  }

  // Fallback when originalPlaylist did not contain segment lines to rewrite.
  if (segIndex === 0 && segmentFiles.length > 0) {
    output.length = 0;
    output.push(
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:10',
      '#EXT-X-MEDIA-SEQUENCE:0',
    );
    if (initFile) output.push(`#EXT-X-MAP:URI="${initFile}"`);
    for (const file of segmentFiles) {
      output.push('#EXTINF:6.000,', file);
    }
  }

  output.push('#EXT-X-ENDLIST');

  return `${output.join('\n')}\n`;
}

/** Returns true only for safe filenames produced by offline episode downloads. */
export function isSafeMediaFilename(name: string): boolean {
  return typeof name === 'string' && SAFE_MEDIA_FILENAME_RE.test(name);
}

/** Reads and validates `media.json` and verifies the referenced media file exists and is non-empty. */
export async function readEpisodeMediaManifest(
  chapterDir: string,
): Promise<EpisodeMediaManifest | null> {
  try {
    const manifestPath = path.join(chapterDir, 'media.json');
    const raw = await fsp.readFile(manifestPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;

    const record = parsed as Record<string, unknown>;
    const kind = record.kind;
    const mediaFile = record.mediaFile;
    const remuxed = record.remuxed;
    if ((kind !== 'mp4' && kind !== 'hls') || typeof mediaFile !== 'string') return null;
    if (!isSafeMediaFilename(mediaFile) || typeof remuxed !== 'boolean') return null;

    const mediaPath = path.join(chapterDir, mediaFile);
    const stat = await fsp.lstat(mediaPath);
    if (!stat.isFile() || stat.size <= 0) return null;

    const rawSubs = Array.isArray(record.subtitles) ? record.subtitles : [];
    const subtitles: EpisodeMediaSubtitle[] = [];
    for (const entry of rawSubs) {
      if (!entry || typeof entry !== 'object') continue;
      const sub = entry as Record<string, unknown>;
      if (
        typeof sub.file === 'string' &&
        SAFE_SUBTITLE_FILENAME_RE.test(sub.file) &&
        typeof sub.lang === 'string'
      ) {
        const subStat = await fsp.lstat(path.join(chapterDir, sub.file)).catch(() => null);
        if (subStat?.isFile() && subStat.size > 0) {
          subtitles.push({ file: sub.file, lang: sub.lang, format: 'vtt' });
        }
      }
    }

    return {
      version: 1,
      kind,
      mediaFile,
      remuxed,
      ...(typeof record.quality === 'string' && record.quality ? { quality: record.quality } : {}),
      ...(typeof record.segmentCount === 'number' && Number.isInteger(record.segmentCount)
        ? { segmentCount: record.segmentCount }
        : {}),
      subtitles,
    };
  } catch {
    return null;
  }
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (error instanceof Error) {
    return (
      error.name === 'AbortError' ||
      error.name === 'CanceledError' ||
      error.message === 'Cancelled' ||
      error.message === 'Download cancelled'
    );
  }
  return false;
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error('Cancelled');
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Cancelled'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function buildSafeHeaders(
  sourceId: string,
  url: string,
  streamHeaders?: Record<string, string>,
  extraHeaders?: Record<string, string>,
): Promise<Record<string, string>> {
  const parsed = await assertPublicHttpUrl(url);
  return {
    'User-Agent': getServerUserAgent(),
    Accept: '*/*',
    ...forwardedHeaders(streamHeaders),
    ...(await imageSessionHeaders(sourceId, parsed)),
    ...(extraHeaders ?? {}),
  };
}

async function fetchGuardedBuffer(
  sourceId: string,
  url: string,
  options: {
    signal: AbortSignal;
    streamHeaders?: Record<string, string>;
    extraHeaders?: Record<string, string>;
    maxBytes: number;
    timeoutMs?: number;
  },
): Promise<{ buffer: Buffer; finalUrl: string; contentType: string }> {
  const headers = await buildSafeHeaders(
    sourceId,
    url,
    options.streamHeaders,
    options.extraHeaders,
  );
  const response = await axios.get<Readable>(url, {
    responseType: 'stream',
    signal: options.signal,
    timeout: options.timeoutMs ?? 30_000,
    headers,
    proxy: false,
    httpAgent: guardedHttpAgent,
    httpsAgent: guardedHttpsAgent,
    beforeRedirect: (redirectOptions) => {
      if (isDisallowedRedirectHost(String(redirectOptions.hostname))) {
        throw new Error('Redirect target is disallowed');
      }
    },
  });

  const stream = response.data;
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    for await (const chunk of stream) {
      if (options.signal.aborted) {
        stream.destroy();
        throw new Error('Cancelled');
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.length;
      if (total > options.maxBytes) {
        stream.destroy();
        throw new ValidationError(
          `Media resource exceeded maximum allowed size (${options.maxBytes} bytes)`,
        );
      }
      chunks.push(buf);
    }
  } catch (error) {
    if (!stream.destroyed) stream.destroy();
    throw error;
  }

  const finalUrl =
    (response.request as { res?: { responseUrl?: string } } | undefined)?.res?.responseUrl ?? url;
  const rawContentType = response.headers['content-type'];
  const contentType = typeof rawContentType === 'string' ? rawContentType.toLowerCase() : '';

  return { buffer: Buffer.concat(chunks, total), finalUrl, contentType };
}

function qualityScore(quality?: string): number {
  if (!quality) return 0;
  const q = quality.toLowerCase();
  if (q.includes('2160') || q.includes('4k')) return 2160;
  const match = /(\d{3,4})p/.exec(q);
  if (match) return Number.parseInt(match[1], 10);
  return 0;
}

function orderStreamsByQuality(streams: readonly EpisodeStream[]): EpisodeStream[] {
  return streams
    .map((stream, index) => ({ stream, index, score: qualityScore(stream.quality) }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index))
    .map((entry) => entry.stream);
}

async function cleanDirectoryMediaFiles(chapterDir: string): Promise<void> {
  const entries = await fsp.readdir(chapterDir, { withFileTypes: true }).catch(() => []);
  await Promise.all(
    entries
      .filter(
        (entry) =>
          entry.isFile() &&
          (isSafeMediaFilename(entry.name) ||
            entry.name === 'media.json' ||
            entry.name === 'concat.txt' ||
            entry.name.endsWith('.part')),
      )
      .map((entry) => fsp.rm(path.join(chapterDir, entry.name), { force: true }).catch(() => {})),
  );
}

async function writeFileAtomic(filePath: string, data: Buffer | string): Promise<void> {
  const partPath = `${filePath}.part`;
  try {
    await fsp.writeFile(partPath, data);
    await fsp.rename(partPath, filePath);
  } finally {
    await fsp.rm(partPath, { force: true }).catch(() => {});
  }
}

function decryptAes128(data: Buffer, key: Buffer, iv: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function parseHlsAudioRenditions(text: string, baseUrl: string): Map<string, string> {
  const map = new Map<string, string>();
  const lines = text.replace(LEADING_BOM, '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('#EXT-X-MEDIA:')) continue;
    const attrs = parseHlsAttributes(line.slice('#EXT-X-MEDIA:'.length));
    if ((attrs['TYPE'] ?? '').toUpperCase() !== 'AUDIO') continue;
    const groupId = attrs['GROUP-ID'];
    const uri = attrs['URI'];
    if (!groupId || !uri) continue;
    const resolved = resolveHttpUrl(uri, baseUrl);
    if (!resolved) continue;
    const isDefault = (attrs['DEFAULT'] ?? '').toUpperCase() === 'YES';
    if (!map.has(groupId) || isDefault) {
      map.set(groupId, resolved);
    }
  }
  return map;
}

const REMUX_TIMEOUT_MS = 5 * 60_000;

async function concatFiles(
  inputPaths: readonly string[],
  outputPath: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new Error('Cancelled');
  const partPath = `${outputPath}.part`;
  const writer = fs.createWriteStream(partPath);
  let writeError: Error | null = null;
  const onWriteError = (err: Error) => {
    writeError = err;
  };
  writer.on('error', onWriteError);
  try {
    for (const inputPath of inputPaths) {
      if (signal?.aborted) throw new Error('Cancelled');
      if (writeError) throw writeError;
      await new Promise<void>((resolve, reject) => {
        const reader = fs.createReadStream(inputPath);
        const fail = (err: Error) => {
          writer.off('error', fail);
          signal?.removeEventListener('abort', onAbort);
          reader.destroy();
          reject(err);
        };
        const onAbort = () => fail(new Error('Cancelled'));
        signal?.addEventListener('abort', onAbort, { once: true });
        writer.once('error', fail);
        reader.on('error', fail);
        reader.on('end', () => {
          writer.off('error', fail);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        });
        reader.pipe(writer, { end: false });
      });
    }
    if (signal?.aborted) throw new Error('Cancelled');
    if (writeError) throw writeError;
    await new Promise<void>((resolve, reject) => {
      writer.once('error', reject);
      writer.end(() => resolve());
    });
    const stat = await fsp.stat(partPath);
    if (stat.size <= 0) throw new UpstreamError('Concatenated episode media was empty');
    await fsp.rename(partPath, outputPath);
  } catch (error) {
    await new Promise<void>((resolve) => {
      if (writer.closed || writer.destroyed) {
        resolve();
        return;
      }
      writer.once('close', () => resolve());
      writer.destroy();
    });
    await fsp.rm(partPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function remuxWithFfmpeg(
  ffmpeg: string,
  chapterDir: string,
  segmentFiles: readonly string[],
  initFile: string | null,
  isFmp4: boolean,
  signal: AbortSignal,
  audioInput?: { path: string; isConcatList: boolean } | null,
): Promise<boolean> {
  const outMp4 = path.join(chapterDir, 'episode.mp4');
  const partMp4 = path.join(chapterDir, 'episode.mp4.part');
  const concatListPath = path.join(chapterDir, 'concat.txt');
  const rawFmp4Path = path.join(chapterDir, 'concat_fmp4.mp4.part');

  try {
    const args: string[] = ['-y'];
    if (isFmp4 && initFile) {
      const inputs = [
        path.join(chapterDir, initFile),
        ...segmentFiles.map((f) => path.join(chapterDir, f)),
      ];
      await concatFiles(inputs, rawFmp4Path, signal);
      args.push('-i', rawFmp4Path);
    } else {
      const listContent = segmentFiles
        .map((file) => `file '${file.replace(/'/g, "'\\''")}'`)
        .join('\n');
      await fsp.writeFile(concatListPath, `${listContent}\n`, 'utf8');
      args.push('-f', 'concat', '-safe', '0', '-i', concatListPath);
    }

    if (audioInput) {
      if (audioInput.isConcatList) {
        args.push('-f', 'concat', '-safe', '0', '-i', audioInput.path);
      } else {
        args.push('-i', audioInput.path);
      }
      args.push('-map', '0:v:0', '-map', '1:a:0');
    }

    args.push('-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', partMp4);
    await execFileAsync(ffmpeg, args, {
      cwd: chapterDir,
      signal,
      timeout: REMUX_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });

    const stat = await fsp.stat(partPathOrPart(partMp4));
    if (stat.size <= 0) return false;
    await fsp.rename(partMp4, outMp4);
    return true;
  } catch (error) {
    if (isAbortError(error, signal)) throw new Error('Cancelled', { cause: error });
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(
      `[episodeDownload] ffmpeg remux failed in ${path.basename(chapterDir)}: ${detail}`,
    );
    return false;
  } finally {
    await Promise.all([
      fsp.rm(partMp4, { force: true }).catch(() => {}),
      fsp.rm(concatListPath, { force: true }).catch(() => {}),
      fsp.rm(rawFmp4Path, { force: true }).catch(() => {}),
    ]);
  }
}

function partPathOrPart(p: string): string {
  return p;
}

async function downloadHlsStream(
  sourceId: string,
  stream: EpisodeStream,
  chapterDir: string,
  options: {
    signal: AbortSignal;
    onProgress?: DownloadEpisodeMediaOptions['onProgress'];
    checkStorageQuota?: DownloadEpisodeMediaOptions['checkStorageQuota'];
    ffmpegPath?: string;
    concurrency: number;
    maxRetries: number;
  },
): Promise<{
  kind: 'mp4' | 'hls';
  mediaFile: string;
  remuxed: boolean;
  segmentCount: number;
}> {
  const { signal, onProgress, checkStorageQuota, concurrency, maxRetries } = options;

  const initial = await fetchGuardedBuffer(sourceId, stream.url, {
    signal,
    streamHeaders: stream.headers,
    maxBytes: MAX_PLAYLIST_BYTES,
  });

  if (!isPlaylist(initial.buffer.subarray(0, 32))) {
    throw new UpstreamError('HLS stream URL did not return an #EXTM3U playlist');
  }

  let mediaText = initial.buffer.toString('utf8');
  let mediaBaseUrl = initial.finalUrl;

  const masterVariants = parseHlsMasterPlaylist(mediaText, mediaBaseUrl);
  const audioRenditions = parseHlsAudioRenditions(mediaText, mediaBaseUrl);
  const ffmpeg = await detectFfmpeg(options.ffmpegPath);
  let selectedAudioPlaylistUrl: string | null = null;
  if (masterVariants.length > 0) {
    let resolvedVariant = false;
    let lastVariantError: unknown;
    // Prefer self-contained variants when ffmpeg is unavailable, or mux demuxed audio via ffmpeg.
    const detectedFfmpeg = ffmpeg;
    const orderedVariants = detectedFfmpeg
      ? masterVariants
      : [
          ...masterVariants.filter((v) => !v.audioGroup || !audioRenditions.has(v.audioGroup)),
          ...masterVariants.filter((v) =>
            Boolean(v.audioGroup && audioRenditions.has(v.audioGroup)),
          ),
        ];
    for (const variant of orderedVariants) {
      if (signal.aborted) throw new Error('Cancelled');
      const demuxedAudioUrl = variant.audioGroup
        ? (audioRenditions.get(variant.audioGroup) ?? null)
        : null;
      if (demuxedAudioUrl && !detectedFfmpeg) {
        lastVariantError = new UpstreamError(
          'HLS stream uses a separate audio track and requires ffmpeg to save with audio',
        );
        continue;
      }
      try {
        const variantRes = await fetchGuardedBuffer(sourceId, variant.url, {
          signal,
          streamHeaders: stream.headers,
          maxBytes: MAX_PLAYLIST_BYTES,
        });
        const variantText = variantRes.buffer.toString('utf8');
        if (!isPlaylist(variantRes.buffer.subarray(0, 32))) {
          throw new UpstreamError('HLS variant did not return a valid playlist');
        }
        mediaText = variantText;
        mediaBaseUrl = variantRes.finalUrl;
        selectedAudioPlaylistUrl = demuxedAudioUrl;
        resolvedVariant = true;
        break;
      } catch (error) {
        if (isAbortError(error, signal)) throw new Error('Cancelled', { cause: error });
        lastVariantError = error;
      }
    }
    if (!resolvedVariant) {
      throw lastVariantError instanceof Error
        ? lastVariantError
        : new UpstreamError('Failed to fetch any HLS variant playlist');
    }
  }

  const playlist = parseHlsMediaPlaylist(mediaText, mediaBaseUrl);
  if (playlist.segments.length === 0) {
    throw new UpstreamError('HLS media playlist contains no segments');
  }

  for (const segment of playlist.segments) {
    if (segment.key && segment.key.method !== 'NONE' && segment.key.method !== 'AES-128') {
      throw new UpstreamError(`Unsupported HLS encryption method: ${segment.key.method}`);
    }
  }

  let cumulativeBytes = 0;
  const accountBytes = async (added: number) => {
    cumulativeBytes += added;
    if (checkStorageQuota) {
      await checkStorageQuota(cumulativeBytes);
    }
  };

  // Fetch optional #EXT-X-MAP init segment.
  let initFile: string | null = null;
  if (playlist.initSegmentUrl) {
    const initExt = new URL(playlist.initSegmentUrl).pathname.toLowerCase().endsWith('.m4s')
      ? 'm4s'
      : 'mp4';
    initFile = `init.${initExt}`;
    const rangeHeaders = playlist.initSegmentByteRange
      ? {
          Range: `bytes=${playlist.initSegmentByteRange.offset ?? 0}-${(playlist.initSegmentByteRange.offset ?? 0) + playlist.initSegmentByteRange.length - 1}`,
        }
      : undefined;
    const initRes = await fetchGuardedBuffer(sourceId, playlist.initSegmentUrl, {
      signal,
      streamHeaders: stream.headers,
      extraHeaders: rangeHeaders,
      maxBytes: MAX_SEGMENT_BYTES,
    });
    await accountBytes(initRes.buffer.length);
    await writeFileAtomic(path.join(chapterDir, initFile), initRes.buffer);
  }

  // Child AbortController cancels sibling workers immediately if any segment fails.
  const streamController = new AbortController();
  const forwardAbort = () => streamController.abort();
  signal.addEventListener('abort', forwardAbort, { once: true });
  const segSignal = streamController.signal;

  // Evict rejected key fetches so retries don't reuse a failed promise.
  const keyCache = new Map<string, Promise<Buffer>>();
  const loadKey = (keyUri: string): Promise<Buffer> => {
    let pending = keyCache.get(keyUri);
    if (!pending) {
      pending = fetchGuardedBuffer(sourceId, keyUri, {
        signal: segSignal,
        streamHeaders: stream.headers,
        maxBytes: MAX_KEY_BYTES,
      })
        .then((res) => {
          if (res.buffer.length !== 16) {
            throw new UpstreamError(`Invalid AES-128 key length (${res.buffer.length} bytes)`);
          }
          return res.buffer;
        })
        .catch((err) => {
          keyCache.delete(keyUri);
          throw err;
        });
      keyCache.set(keyUri, pending);
    }
    return pending;
  };

  const totalSegments = playlist.segments.length;
  const segExt = playlist.isFmp4 ? 'm4s' : 'ts';
  const segmentFiles = playlist.segments.map(
    (_seg, idx) => `seg_${String(idx + 1).padStart(5, '0')}.${segExt}`,
  );

  let completed = 0;
  let succeeded = 0;

  await onProgress?.(0, totalSegments, 0);

  const downloadValidatedSegment = async (
    segment: (typeof playlist.segments)[number],
    targetPath: string,
    label: string,
    reportProgress: boolean,
  ) => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (segSignal.aborted) throw new Error('Cancelled');
      try {
        const rangeHeaders = segment.byteRange
          ? {
              Range: `bytes=${segment.byteRange.offset ?? 0}-${(segment.byteRange.offset ?? 0) + segment.byteRange.length - 1}`,
            }
          : undefined;
        const res = await fetchGuardedBuffer(sourceId, segment.url, {
          signal: segSignal,
          streamHeaders: stream.headers,
          extraHeaders: rangeHeaders,
          maxBytes: MAX_SEGMENT_BYTES,
        });

        let payload = res.buffer;
        if (segment.key?.method === 'AES-128') {
          if (!segment.key.uri) {
            throw new UpstreamError('AES-128 HLS key missing URI');
          }
          const keyBytes = await loadKey(segment.key.uri);
          const iv = deriveAes128Iv(segment.key.iv, segment.sequence);
          payload = decryptAes128(payload, keyBytes, iv);
        }

        if (payload.length === 0) {
          throw new UpstreamError(`${label} ${segment.index + 1} was empty`);
        }

        await accountBytes(payload.length);
        await writeFileAtomic(targetPath, payload);
        if (reportProgress) {
          completed++;
          succeeded++;
          await onProgress?.(completed, totalSegments, succeeded);
        }
        return;
      } catch (error) {
        if (isAbortError(error, segSignal)) throw new Error('Cancelled', { cause: error });
        if (error instanceof ValidationError) throw error;
        lastError = error;
        if (attempt < maxRetries) {
          await sleepAbortable(500 * Math.pow(2, attempt), segSignal);
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new UpstreamError(`${label} ${segment.index + 1} failed after ${maxRetries + 1} attempts`);
  };

  try {
    await mapConcurrent(
      playlist.segments,
      Math.max(1, concurrency),
      (segment) =>
        downloadValidatedSegment(
          segment,
          path.join(chapterDir, segmentFiles[segment.index]),
          'HLS segment',
          true,
        ),
      { onError: () => streamController.abort() },
    );

    if (signal.aborted) throw new Error('Cancelled');

    // Download demuxed #EXT-X-MEDIA:TYPE=AUDIO rendition so ffmpeg can mux audio + video.
    const audioDir = path.join(chapterDir, '.audio_tmp');
    let audioInput: { path: string; isConcatList: boolean } | null = null;

    try {
      if (selectedAudioPlaylistUrl) {
        if (!ffmpeg) {
          throw new UpstreamError(
            'HLS stream uses a separate audio track and requires ffmpeg to save with audio',
          );
        }
        const audioRes = await fetchGuardedBuffer(sourceId, selectedAudioPlaylistUrl, {
          signal: segSignal,
          streamHeaders: stream.headers,
          maxBytes: MAX_PLAYLIST_BYTES,
        });
        if (!isPlaylist(audioRes.buffer.subarray(0, 32))) {
          throw new UpstreamError('HLS audio rendition did not return a valid playlist');
        }
        const audioPlaylist = parseHlsMediaPlaylist(
          audioRes.buffer.toString('utf8'),
          audioRes.finalUrl,
        );
        if (audioPlaylist.segments.length === 0) {
          throw new UpstreamError('HLS audio rendition playlist contains no segments');
        }
        for (const seg of audioPlaylist.segments) {
          if (seg.key && seg.key.method !== 'NONE' && seg.key.method !== 'AES-128') {
            throw new UpstreamError(`Unsupported HLS audio encryption method: ${seg.key.method}`);
          }
        }
        await fsp.mkdir(audioDir, { recursive: true });
        let audioInitPath: string | null = null;
        if (audioPlaylist.initSegmentUrl) {
          const rangeHeaders = audioPlaylist.initSegmentByteRange
            ? {
                Range: `bytes=${audioPlaylist.initSegmentByteRange.offset ?? 0}-${(audioPlaylist.initSegmentByteRange.offset ?? 0) + audioPlaylist.initSegmentByteRange.length - 1}`,
              }
            : undefined;
          const initRes = await fetchGuardedBuffer(sourceId, audioPlaylist.initSegmentUrl, {
            signal: segSignal,
            streamHeaders: stream.headers,
            extraHeaders: rangeHeaders,
            maxBytes: MAX_SEGMENT_BYTES,
          });
          await accountBytes(initRes.buffer.length);
          audioInitPath = path.join(audioDir, 'init.m4s');
          await writeFileAtomic(audioInitPath, initRes.buffer);
        }
        const audioSegPaths = audioPlaylist.segments.map((_s, idx) =>
          path.join(
            audioDir,
            `aseg_${String(idx + 1).padStart(5, '0')}.${audioPlaylist.isFmp4 ? 'm4s' : 'ts'}`,
          ),
        );
        await mapConcurrent(
          audioPlaylist.segments,
          Math.max(1, concurrency),
          (seg) =>
            downloadValidatedSegment(seg, audioSegPaths[seg.index], 'HLS audio segment', false),
          { onError: () => streamController.abort() },
        );
        if (audioPlaylist.isFmp4 && audioInitPath) {
          const audioCombined = path.join(audioDir, 'audio_combined.m4a');
          await concatFiles([audioInitPath, ...audioSegPaths], audioCombined, segSignal);
          audioInput = { path: audioCombined, isConcatList: false };
        } else {
          const audioConcat = path.join(audioDir, 'audio_concat.txt');
          await fsp.writeFile(
            audioConcat,
            `${audioSegPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n')}\n`,
            'utf8',
          );
          audioInput = { path: audioConcat, isConcatList: true };
        }
      }

      // Prefer lossless ffmpeg remux to fast-start episode.mp4 when ffmpeg is available.
      if (ffmpeg) {
        const remuxed = await remuxWithFfmpeg(
          ffmpeg,
          chapterDir,
          segmentFiles,
          initFile,
          playlist.isFmp4,
          signal,
          audioInput,
        );
        if (remuxed) {
          await Promise.all([
            ...segmentFiles.map((file) =>
              fsp.rm(path.join(chapterDir, file), { force: true }).catch(() => {}),
            ),
            ...(initFile
              ? [fsp.rm(path.join(chapterDir, initFile), { force: true }).catch(() => {})]
              : []),
          ]);
          return {
            kind: 'mp4',
            mediaFile: 'episode.mp4',
            remuxed: true,
            segmentCount: totalSegments,
          };
        }
        if (selectedAudioPlaylistUrl) {
          throw new UpstreamError('Could not mux separate HLS audio track with ffmpeg');
        }
      }
    } finally {
      await fsp.rm(audioDir, { recursive: true, force: true }).catch(() => {});
    }

    // Zero-dependency fallback when ffmpeg is absent or could not remux.
    if (playlist.isFmp4 && initFile) {
      const inputs = [
        path.join(chapterDir, initFile),
        ...segmentFiles.map((file) => path.join(chapterDir, file)),
      ];
      await concatFiles(inputs, path.join(chapterDir, 'episode.mp4'), signal);
      await Promise.all([
        fsp.rm(path.join(chapterDir, initFile), { force: true }).catch(() => {}),
        ...segmentFiles.map((file) =>
          fsp.rm(path.join(chapterDir, file), { force: true }).catch(() => {}),
        ),
      ]);
      return {
        kind: 'mp4',
        mediaFile: 'episode.mp4',
        remuxed: false,
        segmentCount: totalSegments,
      };
    }

    // Keep MPEG-TS segments beside a rewritten local playlist.m3u8 for 100% offline hls.js playback.
    const localPlaylist = rewriteLocalMediaPlaylist(segmentFiles, mediaText, initFile);
    await writeFileAtomic(path.join(chapterDir, 'playlist.m3u8'), localPlaylist);
    return {
      kind: 'hls',
      mediaFile: 'playlist.m3u8',
      remuxed: false,
      segmentCount: totalSegments,
    };
  } finally {
    signal.removeEventListener('abort', forwardAbort);
  }
}

async function downloadDirectMediaStream(
  sourceId: string,
  stream: EpisodeStream,
  chapterDir: string,
  options: {
    signal: AbortSignal;
    onProgress?: DownloadEpisodeMediaOptions['onProgress'];
    checkStorageQuota?: DownloadEpisodeMediaOptions['checkStorageQuota'];
  },
): Promise<{
  kind: 'mp4';
  mediaFile: 'episode.mp4';
  remuxed: false;
}> {
  const { signal, onProgress, checkStorageQuota } = options;

  let responseStream: Readable;
  let rawLength: unknown;

  if (stream.url.startsWith('/api/torrents/stream/')) {
    const parsed = new URL(stream.url, 'http://local.invalid');
    const token = parsed.searchParams.get('t') ?? '';
    const payload = readTorrentStreamToken(token);
    if (!payload) throw new UpstreamError('Invalid or expired torrent stream token');
    const connection = readTorrServerConnection();
    if (!connection) throw new UpstreamError('TorrServer is not configured');
    const torrRes = await openTorrServerStream(connection, {
      hash: payload.hash,
      index: payload.index,
      fileName: payload.fileName,
      method: 'GET',
      signal,
    });
    responseStream = torrRes.data;
    rawLength = torrRes.headers['content-length'];
  } else {
    const headers = await buildSafeHeaders(sourceId, stream.url, stream.headers);
    const response = await axios.get<Readable>(stream.url, {
      responseType: 'stream',
      signal,
      timeout: 60_000,
      headers,
      proxy: false,
      httpAgent: guardedHttpAgent,
      httpsAgent: guardedHttpsAgent,
      beforeRedirect: (redirectOptions) => {
        if (isDisallowedRedirectHost(String(redirectOptions.hostname))) {
          throw new Error('Redirect target is disallowed');
        }
      },
    });
    responseStream = response.data;
    rawLength = response.headers['content-length'];
  }

  const totalBytes =
    typeof rawLength === 'string' || typeof rawLength === 'number'
      ? Number.parseInt(String(rawLength), 10)
      : NaN;
  const hasKnownLength = Number.isFinite(totalBytes) && totalBytes > 0;
  if (hasKnownLength && totalBytes > MAX_DIRECT_EPISODE_BYTES) {
    responseStream.destroy();
    throw new ValidationError('Episode file exceeds the maximum allowed download size.');
  }
  if (hasKnownLength && checkStorageQuota) {
    try {
      await checkStorageQuota(totalBytes);
    } catch (err) {
      responseStream.destroy();
      throw err;
    }
  }

  const outPath = path.join(chapterDir, 'episode.mp4');
  const partPath = `${outPath}.part`;

  let receivedBytes = 0;
  let lastQuotaCheckedBytes = 0;
  let lastReportedPct = -1;
  let lastReportedAt = 0;

  await onProgress?.(0, 100, 0);

  const tracker = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_DIRECT_EPISODE_BYTES) {
        callback(new ValidationError('Episode file exceeds the maximum allowed download size.'));
        return;
      }
      const now = Date.now();
      const pct = hasKnownLength
        ? Math.min(99, Math.floor((receivedBytes / totalBytes) * 100))
        : Math.min(99, Math.floor(receivedBytes / (512 * 1024)));

      if (pct > lastReportedPct && now - lastReportedAt >= 200) {
        lastReportedPct = pct;
        lastReportedAt = now;
        void Promise.resolve(onProgress?.(pct, 100, pct)).catch(() => {});
      }
      if (checkStorageQuota && receivedBytes - lastQuotaCheckedBytes >= 8 * 1024 * 1024) {
        lastQuotaCheckedBytes = receivedBytes;
        void checkStorageQuota(receivedBytes).then(
          () => callback(null, chunk),
          (err: unknown) => callback(err instanceof Error ? err : new Error(String(err))),
        );
        return;
      }
      callback(null, chunk);
    },
  });

  try {
    await pipeline(responseStream, tracker, fs.createWriteStream(partPath), { signal });
    const stat = await fsp.stat(partPath);
    if (stat.size <= 0) {
      throw new UpstreamError('Direct media stream was empty');
    }
    if (checkStorageQuota) await checkStorageQuota(stat.size);
    await fsp.rename(partPath, outPath);
    await onProgress?.(100, 100, 100);
    return { kind: 'mp4', mediaFile: 'episode.mp4', remuxed: false };
  } catch (error) {
    await fsp.rm(partPath, { force: true }).catch(() => {});
    if (isAbortError(error, signal)) throw new Error('Cancelled', { cause: error });
    throw error;
  }
}

async function downloadSubtitles(
  sourceId: string,
  streams: EpisodeStreams,
  winningStream: EpisodeStream,
  chapterDir: string,
  signal: AbortSignal,
): Promise<EpisodeMediaSubtitle[]> {
  const tracks = streams.subtitles ?? [];
  const saved: EpisodeMediaSubtitle[] = [];

  for (let i = 0; i < tracks.length; i++) {
    if (signal.aborted) throw new Error('Cancelled');
    const track = tracks[i];
    try {
      const trackHeaders =
        track.headers && Object.keys(forwardedHeaders(track.headers)).length > 0
          ? track.headers
          : winningStream.headers;
      const res = await fetchGuardedBuffer(sourceId, track.url, {
        signal,
        streamHeaders: trackHeaders,
        maxBytes: MAX_SUBTITLE_BYTES,
      });
      const vtt = toWebVtt(res.buffer.toString('utf8'));
      const filename = `sub_${saved.length}.vtt`;
      await writeFileAtomic(path.join(chapterDir, filename), vtt);
      saved.push({
        file: filename,
        lang: track.lang || 'Unknown',
        format: 'vtt',
      });
    } catch (error) {
      if (isAbortError(error, signal)) throw new Error('Cancelled', { cause: error });
      // One unavailable subtitle track must not fail the episode's video download.
    }
  }

  return saved;
}

function looksLikeHlsStream(stream: EpisodeStream): boolean {
  if (stream.type === 'hls') return true;
  try {
    return new URL(stream.url).pathname.toLowerCase().endsWith('.m3u8');
  } catch {
    return false;
  }
}

/** Downloads an episode's video (HLS or direct) and WebVTT subtitles into `chapterDir`. */
export async function downloadEpisodeMedia(
  options: DownloadEpisodeMediaOptions,
): Promise<DownloadEpisodeMediaResult> {
  const {
    sourceId,
    streams,
    chapterDir,
    signal,
    onProgress,
    checkStorageQuota,
    ffmpegPath,
    concurrency = DEFAULT_CONCURRENCY,
    maxRetries = DEFAULT_MAX_RETRIES,
  } = options;

  if (!streams.streams || streams.streams.length === 0) {
    throw new UpstreamError('No playable streams found for episode');
  }

  await fsp.mkdir(chapterDir, { recursive: true });
  await cleanDirectoryMediaFiles(chapterDir);

  const orderedStreams = orderStreamsByQuality(streams.streams);
  let lastError: unknown;

  for (const stream of orderedStreams) {
    if (signal.aborted) throw new Error('Cancelled');

    try {
      let mediaResult: {
        kind: 'mp4' | 'hls';
        mediaFile: string;
        remuxed: boolean;
        segmentCount?: number;
      };

      if (looksLikeHlsStream(stream)) {
        mediaResult = await downloadHlsStream(sourceId, stream, chapterDir, {
          signal,
          onProgress,
          checkStorageQuota,
          ffmpegPath,
          concurrency,
          maxRetries,
        });
      } else {
        mediaResult = await downloadDirectMediaStream(sourceId, stream, chapterDir, {
          signal,
          onProgress,
          checkStorageQuota,
        });
      }

      const subtitles = await downloadSubtitles(sourceId, streams, stream, chapterDir, signal);

      const manifest: EpisodeMediaManifest = {
        version: 1,
        kind: mediaResult.kind,
        mediaFile: mediaResult.mediaFile,
        remuxed: mediaResult.remuxed,
        ...(stream.quality ? { quality: stream.quality } : {}),
        ...(mediaResult.segmentCount !== undefined
          ? { segmentCount: mediaResult.segmentCount }
          : {}),
        subtitles,
      };

      await writeFileAtomic(path.join(chapterDir, 'media.json'), JSON.stringify(manifest, null, 2));

      const totalUnits = mediaResult.segmentCount ?? 100;
      return {
        manifest,
        totalUnits,
        downloadedUnits: totalUnits,
      };
    } catch (error) {
      await cleanDirectoryMediaFiles(chapterDir);
      if (isAbortError(error, signal)) throw new Error('Cancelled', { cause: error });
      if (error instanceof ValidationError && /storage|limit|quota|space/i.test(error.message)) {
        throw error;
      }
      lastError = error;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new UpstreamError('All episode streams failed to download');
}
