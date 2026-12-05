import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import express from 'express';
import request from 'supertest';

const execFileMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (...args: unknown[]) => execFileMock(...args),
  };
});

vi.mock('axios', () => ({ default: { get: vi.fn() } }));

vi.mock('../src/utils/ssrfGuard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/ssrfGuard.js')>();
  return {
    ...actual,
    assertPublicHttpUrl: vi.fn(async (url: string) => new URL(url)),
  };
});

vi.mock('../src/services/sourceBrowserSession.service.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/services/sourceBrowserSession.service.js')>();
  return {
    ...actual,
    imageSessionHeaders: vi.fn().mockResolvedValue({}),
  };
});

import axios from 'axios';
import {
  deriveAes128Iv,
  detectFfmpeg,
  downloadEpisodeMedia,
  isSafeMediaFilename,
  parseHlsMasterPlaylist,
  parseHlsMediaPlaylist,
  readEpisodeMediaManifest,
  rewriteLocalMediaPlaylist,
} from '../src/services/episodeDownload.service.js';
import downloadService from '../src/services/download.service.js';
import downloadRepository from '../src/repositories/download.repository.js';
import downloadRouter from '../src/routes/download.route.js';
import errorHandler from '../src/middleware/error.middleware.js';

function streamResponse(
  body: Buffer | string,
  options: { url?: string; contentType?: string; contentLength?: number } = {},
) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  return {
    status: 200,
    headers: {
      'content-type': options.contentType ?? 'application/octet-stream',
      ...(options.contentLength !== undefined
        ? { 'content-length': String(options.contentLength) }
        : { 'content-length': String(buf.length) }),
    },
    request: options.url ? { res: { responseUrl: options.url } } : undefined,
    data: Readable.from([buf]),
  };
}

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'projektmanga-ep-dl-test-'));
  downloadService.setDownloadDir(tempRoot);
  vi.mocked(axios.get).mockReset();
  execFileMock.mockReset();
  // Default: pretend ffmpeg is not installed unless a test enables it.
  execFileMock.mockImplementation((_cmd, _args, _opts, cb) => {
    const callback = typeof _opts === 'function' ? _opts : cb;
    callback?.(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tempRoot, { recursive: true, force: true });
});

describe('HLS pure helpers & filename safety', () => {
  it('parses HLS master playlist variants sorted highest bandwidth first', () => {
    const master = [
      '\uFEFF#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"',
      '720p/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=4800000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
      'https://cdn.example/1080p/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=640x360',
      '/360p/index.m3u8',
    ].join('\n');

    const variants = parseHlsMasterPlaylist(master, 'https://cdn.example/video/master.m3u8');
    expect(variants).toHaveLength(3);
    expect(variants[0]).toMatchObject({
      url: 'https://cdn.example/1080p/index.m3u8',
      bandwidth: 4800000,
      resolution: '1920x1080',
      codecs: 'avc1.640028,mp4a.40.2',
    });
    expect(variants[1]).toMatchObject({
      url: 'https://cdn.example/video/720p/index.m3u8',
      bandwidth: 1200000,
    });
    expect(variants[2]).toMatchObject({
      url: 'https://cdn.example/360p/index.m3u8',
      bandwidth: 600000,
    });

    expect(
      parseHlsMasterPlaylist('#EXTM3U\n#EXTINF:6,\nseg1.ts\n', 'https://cdn.example/a.m3u8'),
    ).toEqual([]);
  });

  it('parses HLS media playlist with MAP, AES-128 KEY, sequence numbers, and byte ranges', () => {
    const media = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-MEDIA-SEQUENCE:10',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXT-X-KEY:METHOD=AES-128,URI="keys/ep1.key",IV=0x0000000000000000000000000000002a',
      '#EXTINF:6.000,',
      'seg1.m4s',
      '#EXT-X-KEY:METHOD=NONE',
      '#EXTINF:5.500,',
      'seg2.m4s',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const parsed = parseHlsMediaPlaylist(media, 'https://cdn.example/ep1/playlist.m3u8');
    expect(parsed.mediaSequence).toBe(10);
    expect(parsed.targetDuration).toBe(6);
    expect(parsed.initSegmentUrl).toBe('https://cdn.example/ep1/init.mp4');
    expect(parsed.isFmp4).toBe(true);
    expect(parsed.endList).toBe(true);
    expect(parsed.segments).toHaveLength(2);
    expect(parsed.segments[0]).toMatchObject({
      index: 0,
      sequence: 10,
      url: 'https://cdn.example/ep1/seg1.m4s',
      key: {
        method: 'AES-128',
        uri: 'https://cdn.example/ep1/keys/ep1.key',
        iv: '0x0000000000000000000000000000002a',
      },
    });
    expect(parsed.segments[1].sequence).toBe(11);
    expect(parsed.segments[1].key).toBeUndefined();
  });

  it('derives AES-128 IV from explicit hex or big-endian media sequence', () => {
    const explicit = deriveAes128Iv('0x0102030405060708090a0b0c0d0e0f10', 99);
    expect(explicit.toString('hex')).toBe('0102030405060708090a0b0c0d0e0f10');

    const implicit = deriveAes128Iv(undefined, 258);
    expect(implicit).toHaveLength(16);
    expect(implicit.toString('hex')).toBe('00000000000000000000000000000102');

    expect(() => deriveAes128Iv('not-hex!', 0)).toThrow();
  });

  it('rewrites local media playlist without KEY/BYTERANGE and appends ENDLIST', () => {
    const original = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example/k.key"',
      '#EXTINF:6.000,',
      'https://cdn.example/a.ts',
      '#EXTINF:6.000,',
      'https://cdn.example/b.ts',
    ].join('\n');

    const rewritten = rewriteLocalMediaPlaylist(['seg_00001.ts', 'seg_00002.ts'], original);
    expect(rewritten).toContain('#EXTM3U');
    expect(rewritten).not.toContain('#EXT-X-KEY');
    expect(rewritten).toContain('seg_00001.ts');
    expect(rewritten).toContain('seg_00002.ts');
    expect(rewritten.trimEnd().endsWith('#EXT-X-ENDLIST')).toBe(true);
  });

  it('validates media filenames strictly', () => {
    expect(isSafeMediaFilename('episode.mp4')).toBe(true);
    expect(isSafeMediaFilename('playlist.m3u8')).toBe(true);
    expect(isSafeMediaFilename('seg_00001.ts')).toBe(true);
    expect(isSafeMediaFilename('seg_00123.m4s')).toBe(true);
    expect(isSafeMediaFilename('seg_00009.mp4')).toBe(true);
    expect(isSafeMediaFilename('init.mp4')).toBe(true);
    expect(isSafeMediaFilename('init.m4s')).toBe(true);
    expect(isSafeMediaFilename('sub_0.vtt')).toBe(true);
    expect(isSafeMediaFilename('sub_12.vtt')).toBe(true);

    expect(isSafeMediaFilename('../episode.mp4')).toBe(false);
    expect(isSafeMediaFilename('dir/episode.mp4')).toBe(false);
    expect(isSafeMediaFilename('media.json')).toBe(false);
    expect(isSafeMediaFilename('seg_1.ts')).toBe(false);
    expect(isSafeMediaFilename('episode.mp4.part')).toBe(false);
    expect(isSafeMediaFilename('')).toBe(false);
  });
});

describe('downloadEpisodeMedia pipelines', () => {
  it('downloads AES-128 HLS via master playlist, decrypts segments, converts subtitles, and falls back to local playlist.m3u8 without ffmpeg', async () => {
    const key = crypto.randomBytes(16);
    const plain1 = Buffer.from('TS-SEGMENT-ONE-PLAINTEXT-DATA');
    const plain2 = Buffer.from('TS-SEGMENT-TWO-PLAINTEXT-DATA');

    const encrypt = (data: Buffer, seq: number) => {
      const iv = deriveAes128Iv(undefined, seq);
      const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
      return Buffer.concat([cipher.update(data), cipher.final()]);
    };

    const enc1 = encrypt(plain1, 5);
    const enc2 = encrypt(plain2, 6);

    const masterM3u8 = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000',
      'low/media.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=3500000',
      'high/media.m3u8',
    ].join('\n');

    const highMediaM3u8 = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-MEDIA-SEQUENCE:5',
      '#EXT-X-KEY:METHOD=AES-128,URI="secret.key"',
      '#EXTINF:6.0,',
      'chunk1.ts',
      '#EXTINF:6.0,',
      'chunk2.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const srtSub = '1\n00:00:01,000 --> 00:00:03,500\nHello world\n';
    const assSub = [
      '[Script Info]',
      'Title: Test',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:04.00,0:00:06.50,Default,,0,0,0,,{\\i1}Styled\\NLine{\\i0}',
    ].join('\n');

    vi.mocked(axios.get).mockImplementation(async (url: string) => {
      if (url === 'https://cdn.example/ep1/master.m3u8') {
        return streamResponse(masterM3u8, { url, contentType: 'application/vnd.apple.mpegurl' });
      }
      if (url === 'https://cdn.example/ep1/high/media.m3u8') {
        return streamResponse(highMediaM3u8, { url, contentType: 'application/vnd.apple.mpegurl' });
      }
      if (url === 'https://cdn.example/ep1/high/secret.key') {
        return streamResponse(key, { url });
      }
      if (url === 'https://cdn.example/ep1/high/chunk1.ts') {
        return streamResponse(enc1, { url, contentType: 'video/mp2t' });
      }
      if (url === 'https://cdn.example/ep1/high/chunk2.ts') {
        return streamResponse(enc2, { url, contentType: 'video/mp2t' });
      }
      if (url === 'https://cdn.example/ep1/en.srt') {
        return streamResponse(srtSub, { url, contentType: 'text/plain' });
      }
      if (url === 'https://cdn.example/ep1/ja.ass') {
        return streamResponse(assSub, { url, contentType: 'text/plain' });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const chapterDir = path.join(tempRoot, 'Anime [src]', 'Episode_1');
    const progressEvents: Array<[number, number, number]> = [];

    const result = await downloadEpisodeMedia({
      sourceId: 'aniyomi-test',
      chapterDir,
      signal: new AbortController().signal,
      ffmpegPath: '',
      onProgress: (cur, total, ok) => {
        progressEvents.push([cur, total, ok]);
      },
      streams: {
        streams: [
          {
            url: 'https://cdn.example/ep1/master.m3u8',
            type: 'hls',
            quality: '1080p',
            headers: { Referer: 'https://anime.example/' },
          },
        ],
        subtitles: [
          { url: 'https://cdn.example/ep1/en.srt', lang: 'English', format: 'srt' },
          { url: 'https://cdn.example/ep1/ja.ass', lang: 'Japanese', format: 'vtt' },
        ],
      },
    });

    expect(result.manifest).toMatchObject({
      version: 1,
      kind: 'hls',
      mediaFile: 'playlist.m3u8',
      remuxed: false,
      quality: '1080p',
      segmentCount: 2,
    });
    expect(result.manifest.subtitles).toEqual([
      { file: 'sub_0.vtt', lang: 'English', format: 'vtt' },
      { file: 'sub_1.vtt', lang: 'Japanese', format: 'vtt' },
    ]);
    expect(progressEvents.at(-1)).toEqual([2, 2, 2]);

    // Decrypted segments match original plaintext bytes.
    expect(await fs.readFile(path.join(chapterDir, 'seg_00001.ts'))).toEqual(plain1);
    expect(await fs.readFile(path.join(chapterDir, 'seg_00002.ts'))).toEqual(plain2);

    // Local playlist points to local segments with encryption tag stripped.
    const localPlaylist = await fs.readFile(path.join(chapterDir, 'playlist.m3u8'), 'utf8');
    expect(localPlaylist).not.toContain('#EXT-X-KEY');
    expect(localPlaylist).toContain('seg_00001.ts');
    expect(localPlaylist).toContain('seg_00002.ts');

    // Both SRT and ASS subtitles converted to WebVTT.
    const sub0 = await fs.readFile(path.join(chapterDir, 'sub_0.vtt'), 'utf8');
    expect(sub0).toContain('WEBVTT');
    expect(sub0).toContain('00:00:01.000 --> 00:00:03.500');
    const sub1 = await fs.readFile(path.join(chapterDir, 'sub_1.vtt'), 'utf8');
    expect(sub1).toContain('WEBVTT');
    expect(sub1).toContain('00:00:04.000 --> 00:00:06.500');
    expect(sub1).toContain('Styled\nLine');

    // Manifest passes readEpisodeMediaManifest validation.
    const loaded = await readEpisodeMediaManifest(chapterDir);
    expect(loaded).toEqual(result.manifest);
  });

  it('remuxes HLS MPEG-TS segments to episode.mp4 and deletes temp segments when ffmpeg is available', async () => {
    const mediaM3u8 = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:6',
      '#EXTINF:6.0,',
      's1.ts',
      '#EXTINF:6.0,',
      's2.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    vi.mocked(axios.get).mockImplementation(async (url: string) => {
      if (url.endsWith('.m3u8')) return streamResponse(mediaM3u8, { url });
      return streamResponse(Buffer.from('MPEG-TS-CHUNK'), { url });
    });

    execFileMock.mockImplementation((cmd: string, args: string[], opts: unknown, cb?: unknown) => {
      const callback = (typeof opts === 'function' ? opts : cb) as (
        err: Error | null,
        stdout?: string,
        stderr?: string,
      ) => void;
      if (args.includes('-version')) {
        callback(null, 'ffmpeg version 7.0', '');
        return;
      }
      // Write a fake remuxed MP4 to the last arg (`episode.mp4.part`).
      const outPath = args[args.length - 1];
      fs.writeFile(outPath, Buffer.from('FTYPMP4-REMUXED-CONTENT'))
        .then(() => callback(null, '', ''))
        .catch((err) => callback(err as Error));
    });

    expect(await detectFfmpeg('/mock/ffmpeg')).toBe('/mock/ffmpeg');

    const chapterDir = path.join(tempRoot, 'Anime [src]', 'Episode_2');
    const result = await downloadEpisodeMedia({
      sourceId: 'aniyomi-test',
      chapterDir,
      signal: new AbortController().signal,
      ffmpegPath: '/mock/ffmpeg',
      streams: {
        streams: [{ url: 'https://cdn.example/ep2/media.m3u8', type: 'hls', quality: '720p' }],
      },
    });

    expect(result.manifest).toMatchObject({
      kind: 'mp4',
      mediaFile: 'episode.mp4',
      remuxed: true,
      quality: '720p',
      segmentCount: 2,
    });

    const files = (await fs.readdir(chapterDir)).sort();
    expect(files).toEqual(['episode.mp4', 'media.json']);
    expect(await fs.readFile(path.join(chapterDir, 'episode.mp4'), 'utf8')).toBe(
      'FTYPMP4-REMUXED-CONTENT',
    );

    const remuxCall = execFileMock.mock.calls.find((call) => !call[1].includes('-version'));
    expect(remuxCall?.[1]).toEqual(
      expect.arrayContaining([
        '-f',
        'concat',
        '-safe',
        '0',
        '-c',
        'copy',
        '-movflags',
        '+faststart',
      ]),
    );
  });

  it('concatenates fMP4 init + m4s segments directly into episode.mp4 when ffmpeg is absent', async () => {
    const fmp4M3u8 = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXTINF:6.0,',
      'part1.m4s',
      '#EXTINF:6.0,',
      'part2.m4s',
      '#EXT-X-ENDLIST',
    ].join('\n');

    vi.mocked(axios.get).mockImplementation(async (url: string) => {
      if (url.endsWith('.m3u8')) return streamResponse(fmp4M3u8, { url });
      if (url.endsWith('init.mp4')) return streamResponse(Buffer.from('INIT:'), { url });
      if (url.endsWith('part1.m4s')) return streamResponse(Buffer.from('M4S1:'), { url });
      if (url.endsWith('part2.m4s')) return streamResponse(Buffer.from('M4S2'), { url });
      throw new Error(`Unexpected URL: ${url}`);
    });

    const chapterDir = path.join(tempRoot, 'Anime [src]', 'Episode_fmp4');
    const result = await downloadEpisodeMedia({
      sourceId: 'aniyomi-test',
      chapterDir,
      signal: new AbortController().signal,
      ffmpegPath: '',
      streams: {
        streams: [{ url: 'https://cdn.example/fmp4/index.m3u8', type: 'hls' }],
      },
    });

    expect(result.manifest).toMatchObject({
      kind: 'mp4',
      mediaFile: 'episode.mp4',
      remuxed: false,
    });
    expect(await fs.readFile(path.join(chapterDir, 'episode.mp4'), 'utf8')).toBe('INIT:M4S1:M4S2');
    expect((await fs.readdir(chapterDir)).sort()).toEqual(['episode.mp4', 'media.json']);
  });

  it('downloads direct MP4 with progress and falls back across broken mirrors', async () => {
    const mp4Bytes = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
    vi.mocked(axios.get)
      .mockRejectedValueOnce(new Error('502 mirror down'))
      .mockResolvedValueOnce(
        streamResponse(mp4Bytes, {
          url: 'https://mirror2.example/ep3.mp4',
          contentType: 'video/mp4',
          contentLength: mp4Bytes.length,
        }),
      );

    const chapterDir = path.join(tempRoot, 'Anime [src]', 'Episode_3');
    const progress: Array<[number, number, number]> = [];
    const result = await downloadEpisodeMedia({
      sourceId: 'aniyomi-test',
      chapterDir,
      signal: new AbortController().signal,
      onProgress: (cur, total, ok) => {
        progress.push([cur, total, ok]);
      },
      streams: {
        streams: [
          { url: 'https://mirror1.example/ep3.mp4', type: 'mp4', quality: '1080p' },
          { url: 'https://mirror2.example/ep3.mp4', type: 'mp4', quality: '720p' },
        ],
      },
    });

    expect(result.manifest).toMatchObject({
      kind: 'mp4',
      mediaFile: 'episode.mp4',
      remuxed: false,
      quality: '720p',
    });
    expect(await fs.readFile(path.join(chapterDir, 'episode.mp4'))).toEqual(mp4Bytes);
    expect(progress[0]).toEqual([0, 100, 0]);
    expect(progress.at(-1)).toEqual([100, 100, 100]);
  });
});

describe('offline episode media endpoints & Range serving', () => {
  function buildApp() {
    const app = express();
    app.use('/api/downloads', downloadRouter);
    app.use(errorHandler);
    return app;
  }

  it('serves /media manifest, Range 206 slices, 416 out-of-range, HEAD, and blocks unsafe filenames', async () => {
    const chapterDir = path.join(tempRoot, 'Show [src]', 'Chapter_1 - ep1');
    await fs.mkdir(chapterDir, { recursive: true });
    const mp4Content = Buffer.from('0123456789ABCDEFGHIJ0123456789');
    await fs.writeFile(path.join(chapterDir, 'episode.mp4'), mp4Content);
    await fs.writeFile(
      path.join(chapterDir, 'sub_0.vtt'),
      'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHi\n',
    );
    await fs.writeFile(
      path.join(chapterDir, 'media.json'),
      JSON.stringify({
        version: 1,
        kind: 'mp4',
        mediaFile: 'episode.mp4',
        remuxed: true,
        quality: '1080p',
        subtitles: [{ file: 'sub_0.vtt', lang: 'English', format: 'vtt' }],
      }),
    );

    vi.spyOn(downloadRepository, 'isChapterDownloaded').mockImplementation(
      async (id) => id === 'ep-1',
    );
    vi.spyOn(downloadRepository, 'getDownloadByChapterId').mockImplementation(async (id) => {
      if (id !== 'ep-1') return null;
      return {
        id: 'dl-1',
        chapter_id: 'ep-1',
        status: 'COMPLETED',
        downloaded_path: chapterDir,
        pages_total: 10,
        pages_downloaded: 10,
      } as never;
    });

    expect(await downloadService.isChapterDownloaded('ep-1')).toBe(true);
    expect(await downloadService.isChapterDownloaded('ep-missing')).toBe(false);

    const app = buildApp();

    // 1. /media returns manifest for downloaded episode.
    const mediaRes = await request(app).get('/api/downloads/chapter/ep-1/media').expect(200);
    expect(mediaRes.body.data).toEqual({
      chapterId: 'ep-1',
      offline: true,
      remuxed: true,
      streams: [
        {
          url: '/api/downloads/chapter/ep-1/file/episode.mp4',
          type: 'mp4',
          quality: '1080p',
        },
      ],
      subtitles: [
        {
          url: '/api/downloads/chapter/ep-1/file/sub_0.vtt',
          lang: 'English',
          format: 'vtt',
        },
      ],
    });

    // 2. /media returns null (200) when not downloaded.
    const missingRes = await request(app)
      .get('/api/downloads/chapter/ep-missing/media')
      .expect(200);
    expect(missingRes.body.data).toBeNull();

    // 3. Full GET /file/episode.mp4 returns 200 with Accept-Ranges.
    const fullRes = await request(app)
      .get('/api/downloads/chapter/ep-1/file/episode.mp4')
      .expect(200);
    expect(fullRes.headers['content-type']).toContain('video/mp4');
    expect(fullRes.headers['accept-ranges']).toBe('bytes');
    expect(fullRes.headers['content-length']).toBe(String(mp4Content.length));
    expect(Buffer.from(fullRes.body)).toEqual(mp4Content);

    // 4. Partial Range GET returns 206 with exact slice.
    const rangeRes = await request(app)
      .get('/api/downloads/chapter/ep-1/file/episode.mp4')
      .set('Range', 'bytes=10-19')
      .expect(206);
    expect(rangeRes.headers['content-range']).toBe(`bytes 10-19/${mp4Content.length}`);
    expect(rangeRes.headers['content-length']).toBe('10');
    expect(Buffer.from(rangeRes.body).toString('utf8')).toBe('ABCDEFGHIJ');

    // 5. Out-of-bounds Range returns 416.
    await request(app)
      .get('/api/downloads/chapter/ep-1/file/episode.mp4')
      .set('Range', 'bytes=999-1000')
      .expect(416);

    // 6. HEAD returns headers without body.
    const headRes = await request(app)
      .head('/api/downloads/chapter/ep-1/file/episode.mp4')
      .expect(200);
    expect(headRes.headers['content-length']).toBe(String(mp4Content.length));
    expect(headRes.headers['accept-ranges']).toBe('bytes');

    // 7. Subtitle VTT serves text/vtt.
    const vttRes = await request(app).get('/api/downloads/chapter/ep-1/file/sub_0.vtt').expect(200);
    expect(vttRes.headers['content-type']).toContain('text/vtt');
    expect(vttRes.text).toContain('WEBVTT');

    // 8. Unsafe filename rejected with 400.
    await request(app).get('/api/downloads/chapter/ep-1/file/media.json').expect(400);
  });
});
