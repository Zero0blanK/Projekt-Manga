import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';
import { detectFfmpeg } from './episodeDownload.service.js';

/** Safety ceiling for a single transcoded MPEG-TS HLS segment in memory. */
const MAX_TRANSCODED_SEGMENT_BYTES = 128 * 1024 * 1024;
/** Upper bound on a single segment transcode so malformed bytes cannot hang a worker. */
const SEGMENT_TRANSCODE_TIMEOUT_MS = 60_000;

/**
 * Rewrites AAC audio codec identifiers (`mp4a.40.2`, `mp4a.40.5`, `mp4a.40.29`) inside HLS
 * `CODECS="..."` attributes to `mp4a.40.34` (MPEG-1/2 Layer III / MP3), which `hls.js` maps
 * to `audio/mpeg` so stock Electron builds without proprietary AAC codecs decode audio.
 */
export function rewritePlaylistCodecsForCompat(playlistText: string): string {
  return playlistText.replace(/CODECS="([^"]*)"/gi, (_match, codecs: string) => {
    const rewritten = codecs.replace(/\bmp4a\.40\.(?:2|5|29)\b/gi, 'mp4a.40.34');
    return `CODECS="${rewritten}"`;
  });
}

/**
 * Finds the byte offset of the MPEG-TS sync byte (`0x47`), checking offset 0 first and then
 * scanning the first 512 bytes for a 188-byte-spaced sync pair (handles ID3 tags or
 * disguised headers prepended by some HLS hosts). Returns `-1` when not MPEG-TS.
 */
export function findMpegTsSyncOffset(buf: Buffer): number {
  if (buf.length < 1) return -1;
  if (buf[0] === 0x47 && (buf.length < 189 || buf[188] === 0x47)) return 0;
  if (buf.length < 189) return -1;
  const limit = Math.min(buf.length - 189, 512);
  for (let i = 1; i <= limit; i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47) return i;
  }
  return -1;
}

/**
 * Checks whether a buffer looks like an MPEG-TS transport stream: sync byte `0x47` at
 * offset 0 (with matching packet boundary at offset 188 when >= 189 bytes) or within the
 * first 512 bytes.
 */
export function isMpegTsBuffer(buf: Buffer): boolean {
  return findMpegTsSyncOffset(buf) >= 0;
}

/**
 * Checks whether a buffer starts with an ISO BMFF (MP4 / fMP4) box (`ftyp`, `styp`, `moof`)
 * at byte offset 4.
 */
export function isIsoBmffBuffer(buf: Buffer): boolean {
  if (buf.length < 8) return false;
  const boxType = buf.subarray(4, 8).toString('ascii');
  return boxType === 'ftyp' || boxType === 'styp' || boxType === 'moof';
}

/**
 * Checks whether a buffer starts with a complete standalone MP4 (`ftyp` box) rather than an
 * fMP4 HLS media fragment (`styp` / `moof`, which lacks a `moov` header and cannot be piped
 * standalone into `ffmpeg`).
 */
export function isStandaloneMp4Buffer(buf: Buffer): boolean {
  if (buf.length < 8) return false;
  return buf.subarray(4, 8).toString('ascii') === 'ftyp';
}

/**
 * Checks whether a buffer is a raw ADTS AAC audio segment (optionally preceded by an ID3v2
 * timestamp tag, as commonly served by demuxed HLS `#EXT-X-MEDIA:TYPE=AUDIO` playlists).
 */
export function isAdtsAacBuffer(buf: Buffer): boolean {
  if (buf.length < 2) return false;
  let offset = 0;
  // Skip an optional ID3v2 header (`ID3` + 2 version bytes + 1 flags byte + 4 synchsafe size bytes).
  if (
    buf.length >= 10 &&
    buf[0] === 0x49 &&
    buf[1] === 0x44 &&
    buf[2] === 0x33 &&
    (buf[6] & 0x80) === 0 &&
    (buf[7] & 0x80) === 0 &&
    (buf[8] & 0x80) === 0 &&
    (buf[9] & 0x80) === 0
  ) {
    const tagSize =
      ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
    offset = 10 + tagSize;
  }
  if (offset + 2 > buf.length) return false;
  // ADTS syncword: 12 bits of 1s (0xFFF) followed by MPEG ID (1 bit) and layer 00 (2 bits).
  return buf[offset] === 0xff && (buf[offset + 1] & 0xf6) === 0xf0;
}

const MAX_CONCURRENT_TRANSCODES = 4;
let activeTranscodes = 0;

function tryAcquireTranscodeSlot(): boolean {
  if (activeTranscodes >= MAX_CONCURRENT_TRANSCODES) return false;
  activeTranscodes++;
  return true;
}

function releaseTranscodeSlot(): void {
  activeTranscodes = Math.max(0, activeTranscodes - 1);
}

function killFfmpegProcess(child: ChildProcess): void {
  if (!child.killed && child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Child may have already exited.
    }
  }
}

/**
 * Remuxes an MPEG-TS HLS segment with `-c:v copy` and transcodes its audio track to MP3
 * (`libmp3lame`), preserving timestamps (`-copyts -muxdelay 0`) for seamless `hls.js` stitching.
 * Returns `null` when `ffmpeg` is unavailable, the request is aborted, concurrency is saturated,
 * or transcoding fails.
 */
export async function transcodeTsSegmentAudioToMp3(
  input: Buffer,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  if (input.length === 0 || signal?.aborted) return null;
  const ffmpeg = await detectFfmpeg();
  if (!ffmpeg || signal?.aborted) return null;
  if (!tryAcquireTranscodeSlot()) return null;

  return new Promise<Buffer | null>((resolve) => {
    let settled = false;
    let failed = false;
    let slotReleased = false;
    const releaseSlot = () => {
      if (!slotReleased) {
        slotReleased = true;
        releaseTranscodeSlot();
      }
    };
    const chunks: Buffer[] = [];
    let total = 0;

    let child: ChildProcess;
    try {
      child = spawn(
        ffmpeg,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          'pipe:0',
          '-map',
          '0:v?',
          '-map',
          '0:a?',
          '-c:v',
          'copy',
          '-c:a',
          'libmp3lame',
          '-q:a',
          '2',
          '-copyts',
          '-muxdelay',
          '0',
          '-f',
          'mpegts',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
      );
    } catch {
      releaseSlot();
      resolve(null);
      return;
    }

    const finish = (result: Buffer | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      releaseSlot();
      resolve(result);
    };

    const abortAndFail = () => {
      failed = true;
      killFfmpegProcess(child);
      finish(null);
    };

    const onAbort = () => abortAndFail();
    const timer = setTimeout(abortAndFail, SEGMENT_TRANSCODE_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });

    if (signal?.aborted) {
      abortAndFail();
      return;
    }

    child.on('error', () => abortAndFail());
    child.stdin?.on('error', () => {
      // Ignore EPIPE when ffmpeg exits before reading all of stdin.
    });
    child.stdout?.on('error', () => abortAndFail());
    child.stdout?.on('data', (chunk: Buffer | Uint8Array) => {
      if (failed || settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_TRANSCODED_SEGMENT_BYTES) {
        abortAndFail();
        return;
      }
      chunks.push(buf);
    });

    child.on('close', (code) => {
      if (failed || signal?.aborted || code !== 0 || total === 0) {
        finish(null);
        return;
      }
      finish(Buffer.concat(chunks, total));
    });

    try {
      const syncOffset = findMpegTsSyncOffset(input);
      child.stdin?.end(syncOffset > 0 ? input.subarray(syncOffset) : input);
    } catch {
      abortAndFail();
    }
  });
}

/**
 * Transcodes a standalone demuxed HLS audio segment (e.g. raw ADTS `.aac` or ID3-prefixed
 * AAC) to MP3 (`audio/mpeg`) for stock Electron builds lacking AAC decoders.
 * Returns `null` when `ffmpeg` is unavailable, aborted, or transcoding fails.
 */
export async function transcodeAudioSegmentToMp3(
  input: Buffer,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  if (input.length === 0 || signal?.aborted) return null;
  const ffmpeg = await detectFfmpeg();
  if (!ffmpeg || signal?.aborted) return null;
  if (!tryAcquireTranscodeSlot()) return null;

  return new Promise<Buffer | null>((resolve) => {
    let settled = false;
    let failed = false;
    let slotReleased = false;
    const releaseSlot = () => {
      if (!slotReleased) {
        slotReleased = true;
        releaseTranscodeSlot();
      }
    };
    const chunks: Buffer[] = [];
    let total = 0;

    let child: ChildProcess;
    try {
      child = spawn(
        ffmpeg,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          'pipe:0',
          '-vn',
          '-c:a',
          'libmp3lame',
          '-q:a',
          '2',
          '-f',
          'mp3',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
      );
    } catch {
      releaseSlot();
      resolve(null);
      return;
    }

    const finish = (result: Buffer | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      releaseSlot();
      resolve(result);
    };

    const abortAndFail = () => {
      failed = true;
      killFfmpegProcess(child);
      finish(null);
    };

    const onAbort = () => abortAndFail();
    const timer = setTimeout(abortAndFail, SEGMENT_TRANSCODE_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });

    if (signal?.aborted) {
      abortAndFail();
      return;
    }

    child.on('error', () => abortAndFail());
    child.stdin?.on('error', () => {
      // Ignore EPIPE when ffmpeg exits early.
    });
    child.stdout?.on('error', () => abortAndFail());
    child.stdout?.on('data', (chunk: Buffer | Uint8Array) => {
      if (failed || settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_TRANSCODED_SEGMENT_BYTES) {
        abortAndFail();
        return;
      }
      chunks.push(buf);
    });

    child.on('close', (code) => {
      if (failed || signal?.aborted || code !== 0 || total === 0) {
        finish(null);
        return;
      }
      finish(Buffer.concat(chunks, total));
    });

    try {
      child.stdin?.end(input);
    } catch {
      abortAndFail();
    }
  });
}

/**
 * Pipes a direct video stream (MP4 / MKV / fMP4) through `ffmpeg`, copying video and
 * transcoding audio to Opus inside fragmented MP4 (`video/mp4`) for Electron playback.
 * Returns `null` when `ffmpeg` is unavailable or already aborted.
 */
export async function transcodeStreamAudioToMp4Opus(
  input: Readable,
  signal?: AbortSignal,
): Promise<{ stream: Readable; cleanup: () => void } | null> {
  if (signal?.aborted) return null;
  const ffmpeg = await detectFfmpeg();
  if (!ffmpeg || signal?.aborted) return null;
  if (!tryAcquireTranscodeSlot()) return null;

  let child: ChildProcess;
  try {
    child = spawn(
      ffmpeg,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-map',
        '0:v?',
        '-map',
        '0:a?',
        '-c:v',
        'copy',
        '-c:a',
        'libopus',
        '-b:a',
        '160k',
        '-movflags',
        'frag_keyframe+empty_moov+default_base_moof',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
    );
  } catch {
    releaseTranscodeSlot();
    return null;
  }

  if (!child.stdin || !child.stdout) {
    killFfmpegProcess(child);
    releaseTranscodeSlot();
    return null;
  }

  const stdin = child.stdin;
  const stdout = child.stdout;
  let cleaned = false;
  let slotReleased = false;
  const releaseSlotOnce = () => {
    if (slotReleased) return;
    slotReleased = true;
    releaseTranscodeSlot();
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    releaseSlotOnce();
    signal?.removeEventListener('abort', onAbort);
    input.unpipe(stdin);
    if (!input.destroyed) input.destroy();
    if (!stdin.destroyed) stdin.destroy();
    if (!stdout.destroyed) stdout.destroy();
    killFfmpegProcess(child);
  };

  const onAbort = () => cleanup();
  signal?.addEventListener('abort', onAbort, { once: true });

  stdin.on('error', () => {
    // Ignore EPIPE if ffmpeg closes stdin early.
  });
  input.on('error', () => {
    if (!stdin.destroyed) stdin.end();
  });
  child.once('error', () => cleanup());
  child.once('close', () => {
    releaseSlotOnce();
    signal?.removeEventListener('abort', onAbort);
  });

  if (signal?.aborted) {
    cleanup();
    return null;
  }

  input.pipe(stdin);
  return { stream: stdout, cleanup };
}

/**
 * Transcodes an offline downloaded `.mp4` file's audio to Opus in a fragmented MP4 stream
 * while copying video untouched. Returns `null` when `ffmpeg` is unavailable or aborted.
 */
export async function transcodeFileAudioToMp4Opus(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ stream: Readable; cleanup: () => void } | null> {
  if (signal?.aborted) return null;
  const ffmpeg = await detectFfmpeg();
  if (!ffmpeg || signal?.aborted) return null;
  if (!tryAcquireTranscodeSlot()) return null;

  let child: ChildProcess;
  try {
    child = spawn(
      ffmpeg,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        filePath,
        '-map',
        '0:v?',
        '-map',
        '0:a?',
        '-c:v',
        'copy',
        '-c:a',
        'libopus',
        '-b:a',
        '160k',
        '-movflags',
        'frag_keyframe+empty_moov+default_base_moof',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
  } catch {
    releaseTranscodeSlot();
    return null;
  }

  if (!child.stdout) {
    killFfmpegProcess(child);
    releaseTranscodeSlot();
    return null;
  }

  const stdout = child.stdout;
  let cleaned = false;
  let slotReleased = false;
  const releaseSlotOnce = () => {
    if (slotReleased) return;
    slotReleased = true;
    releaseTranscodeSlot();
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    releaseSlotOnce();
    signal?.removeEventListener('abort', onAbort);
    if (!stdout.destroyed) stdout.destroy();
    killFfmpegProcess(child);
  };

  const onAbort = () => cleanup();
  signal?.addEventListener('abort', onAbort, { once: true });

  child.once('error', () => cleanup());
  child.once('close', () => {
    releaseSlotOnce();
    signal?.removeEventListener('abort', onAbort);
  });

  if (signal?.aborted) {
    cleanup();
    return null;
  }

  return { stream: stdout, cleanup };
}
