import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';
import { detectFfmpeg } from './episodeDownload.service.js';

const MAX_TRANSCODED_SEGMENT_BYTES = 128 * 1024 * 1024;
const SEGMENT_TRANSCODE_TIMEOUT_MS = 60_000;

/** Rewrites AAC codec strings in HLS `CODECS="..."` to `mp4a.40.34` (MP3) for Electron playback. */
export function rewritePlaylistCodecsForCompat(playlistText: string): string {
  return playlistText.replace(/CODECS="([^"]*)"/gi, (_match, codecs: string) => {
    const rewritten = codecs.replace(/\bmp4a\.40\.(?:2|5|29)\b/gi, 'mp4a.40.34');
    return `CODECS="${rewritten}"`;
  });
}

/** Finds the MPEG-TS sync byte (`0x47`) offset within the first 512 bytes, or `-1`. */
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

/** Returns true if `buf` contains an MPEG-TS sync pattern within the first 512 bytes. */
export function isMpegTsBuffer(buf: Buffer): boolean {
  return findMpegTsSyncOffset(buf) >= 0;
}

/** Returns true if `buf` starts with an ISO BMFF box (`ftyp`, `styp`, or `moof`). */
export function isIsoBmffBuffer(buf: Buffer): boolean {
  if (buf.length < 8) return false;
  const boxType = buf.subarray(4, 8).toString('ascii');
  return boxType === 'ftyp' || boxType === 'styp' || boxType === 'moof';
}

/** Returns true if `buf` starts with a standalone MP4 `ftyp` box (not a fragment). */
export function isStandaloneMp4Buffer(buf: Buffer): boolean {
  if (buf.length < 8) return false;
  return buf.subarray(4, 8).toString('ascii') === 'ftyp';
}

/** Returns true if `buf` is a raw ADTS AAC segment (with optional ID3v2 prefix). */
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
const MAX_TRANSCODE_WAITERS = 16;
const TRANSCODE_SLOT_WAIT_MS = 10_000;
let activeTranscodes = 0;

interface TranscodeWaiter {
  grant: () => void;
  cancel: () => void;
}
const transcodeWaiters: TranscodeWaiter[] = [];

async function acquireTranscodeSlot(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  if (activeTranscodes < MAX_CONCURRENT_TRANSCODES) {
    activeTranscodes++;
    return true;
  }
  if (transcodeWaiters.length >= MAX_TRANSCODE_WAITERS) return false;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (acquired: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const idx = transcodeWaiters.indexOf(waiter);
      if (idx !== -1) transcodeWaiters.splice(idx, 1);
      resolve(acquired);
    };
    const waiter: TranscodeWaiter = {
      grant: () => finish(true),
      cancel: () => finish(false),
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), TRANSCODE_SLOT_WAIT_MS);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    transcodeWaiters.push(waiter);
  });
}

function releaseTranscodeSlot(): void {
  const next = transcodeWaiters.shift();
  if (next) {
    // Hand the active slot directly to the waiting job; activeTranscodes stays unchanged.
    next.grant();
    return;
  }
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

/** Remuxes an MPEG-TS segment copying video and transcoding audio to MP3; returns null on failure/abort. */
export async function transcodeTsSegmentAudioToMp3(
  input: Buffer,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  if (input.length === 0 || signal?.aborted) return null;
  const ffmpeg = await detectFfmpeg();
  if (!ffmpeg || signal?.aborted) return null;
  if (!(await acquireTranscodeSlot(signal))) return null;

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

/** Transcodes a demuxed ADTS AAC segment to MP3; returns null on failure/abort. */
export async function transcodeAudioSegmentToMp3(
  input: Buffer,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  if (input.length === 0 || signal?.aborted) return null;
  const ffmpeg = await detectFfmpeg();
  if (!ffmpeg || signal?.aborted) return null;
  if (!(await acquireTranscodeSlot(signal))) return null;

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

/** Pipes a video stream through `ffmpeg`, copying video and transcoding audio to Opus fMP4. */
export async function transcodeStreamAudioToMp4Opus(
  input: Readable,
  signal?: AbortSignal,
): Promise<{ stream: Readable; cleanup: () => void } | null> {
  if (signal?.aborted) return null;
  const ffmpeg = await detectFfmpeg();
  if (!ffmpeg || signal?.aborted) return null;
  if (!(await acquireTranscodeSlot(signal))) return null;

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

  const STREAM_INACTIVITY_MS = 60_000;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => cleanup(), STREAM_INACTIVITY_MS);
    idleTimer.unref?.();
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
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

  stdout.on('data', resetIdle);
  resetIdle();

  stdin.on('error', () => {
    // Ignore EPIPE if ffmpeg closes stdin early.
  });
  input.on('error', () => {
    if (!stdin.destroyed) stdin.end();
  });
  child.once('error', () => cleanup());
  child.once('close', () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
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

/** Transcodes an offline `.mp4` file's audio to Opus fMP4 while copying video untouched. */
export async function transcodeFileAudioToMp4Opus(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ stream: Readable; cleanup: () => void } | null> {
  if (signal?.aborted) return null;
  const ffmpeg = await detectFfmpeg();
  if (!ffmpeg || signal?.aborted) return null;
  if (!(await acquireTranscodeSlot(signal))) return null;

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

  const FILE_INACTIVITY_MS = 60_000;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => cleanup(), FILE_INACTIVITY_MS);
    idleTimer.unref?.();
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    releaseSlotOnce();
    signal?.removeEventListener('abort', onAbort);
    if (!stdout.destroyed) stdout.destroy();
    killFfmpegProcess(child);
  };

  const onAbort = () => cleanup();
  signal?.addEventListener('abort', onAbort, { once: true });

  stdout.on('data', resetIdle);
  resetIdle();

  child.once('error', () => cleanup());
  child.once('close', () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    releaseSlotOnce();
    signal?.removeEventListener('abort', onAbort);
  });

  if (signal?.aborted) {
    cleanup();
    return null;
  }

  return { stream: stdout, cleanup };
}
