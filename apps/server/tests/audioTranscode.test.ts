import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
    head: vi.fn(),
    isAxiosError: (error: unknown) =>
      !!error && typeof error === 'object' && 'isAxiosError' in error,
  },
}));
vi.mock('../src/utils/ssrfGuard.js', () => ({
  assertPublicHttpUrl: vi.fn(async (rawUrl: string) => new URL(rawUrl)),
  isDisallowedRedirectHost: vi.fn(() => false),
  guardedHttpAgent: {},
  guardedHttpsAgent: {},
  freshGuardedAgents: vi.fn(() => ({ httpAgent: {}, httpsAgent: {} })),
}));
vi.mock('../src/services/sourceBrowserSession.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/sourceBrowserSession.service.js')>()),
  imageSessionHeaders: vi.fn(async () => ({})),
}));
vi.mock('../src/services/episodeDownload.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/episodeDownload.service.js')>()),
  detectFfmpeg: vi.fn(),
}));
vi.mock('../src/services/audioTranscode.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/audioTranscode.service.js')>();
  return {
    ...actual,
    transcodeTsSegmentAudioToMp3: vi.fn(),
    transcodeStreamAudioToMp4Opus: vi.fn(),
  };
});

import axios from 'axios';
import { detectFfmpeg } from '../src/services/episodeDownload.service.js';
import {
  isIsoBmffBuffer,
  isMpegTsBuffer,
  rewritePlaylistCodecsForCompat,
  transcodeStreamAudioToMp4Opus,
  transcodeTsSegmentAudioToMp3,
} from '../src/services/audioTranscode.service.js';
import {
  createMediaTicket,
  readMediaTicket,
  rewritePlaylist,
} from '../src/services/mediaProxy.service.js';
import './mocks/prismaMock.js';

const { default: app } = await import('../src/app.js');

const ticketFor = (
  url: string,
  extra: Partial<Pick<ReturnType<typeof readMediaTicket> & object, 'audio'>> = {},
) =>
  createMediaTicket({
    url,
    sourceId: 'anime-fixture',
    kind: 'stream',
    headers: { Referer: 'https://anime.example/' },
    ...extra,
  });

const makeMpegTsSample = (size = 376): Buffer => {
  const buf = Buffer.alloc(size, 0x11);
  buf[0] = 0x47;
  if (size >= 189) buf[188] = 0x47;
  return buf;
};

const makeMp4Sample = (boxType: 'ftyp' | 'styp' | 'moof' = 'ftyp'): Buffer => {
  const buf = Buffer.alloc(32, 0);
  buf.writeUInt32BE(32, 0);
  buf.write(boxType, 4, 'ascii');
  buf.write('isom', 8, 'ascii');
  return buf;
};

beforeEach(() => {
  vi.mocked(axios.get).mockReset();
  vi.mocked(axios.head).mockReset();
  vi.mocked(detectFfmpeg).mockReset();
  vi.mocked(transcodeTsSegmentAudioToMp3).mockReset();
  vi.mocked(transcodeStreamAudioToMp4Opus).mockReset();
});

describe('audioTranscode pure helpers', () => {
  it('rewrites AAC codec strings inside CODECS attributes to mp4a.40.34', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="avc1.640028,mp4a.40.2"',
      '1080p.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000000,CODECS="avc1.4d401f, mp4a.40.5"',
      '720p.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=500000,CODECS="avc1.42e01e,mp4a.40.29"',
      '480p.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=300000,CODECS="avc1.42e01e,mp4a.40.20"',
      'other.m3u8',
    ].join('\n');

    const rewritten = rewritePlaylistCodecsForCompat(master);
    expect(rewritten).toContain('CODECS="avc1.640028,mp4a.40.34"');
    expect(rewritten).toContain('CODECS="avc1.4d401f, mp4a.40.34"');
    expect(rewritten).toContain('CODECS="avc1.42e01e,mp4a.40.34"');
    // Unrelated codec ids are preserved intact.
    expect(rewritten).toContain('CODECS="avc1.42e01e,mp4a.40.20"');
  });

  it('detects MPEG-TS buffers via sync bytes at offset 0 and 188', () => {
    expect(isMpegTsBuffer(makeMpegTsSample(376))).toBe(true);
    expect(isMpegTsBuffer(Buffer.from([0x47, 0x00, 0x10]))).toBe(true);
    expect(isMpegTsBuffer(Buffer.alloc(0))).toBe(false);
    expect(isMpegTsBuffer(Buffer.from('not-ts'))).toBe(false);

    const badSecondPacket = makeMpegTsSample(376);
    badSecondPacket[188] = 0x00;
    expect(isMpegTsBuffer(badSecondPacket)).toBe(false);
  });

  it('detects ISO BMFF boxes (ftyp, styp, moof) at offset 4', () => {
    expect(isIsoBmffBuffer(makeMp4Sample('ftyp'))).toBe(true);
    expect(isIsoBmffBuffer(makeMp4Sample('styp'))).toBe(true);
    expect(isIsoBmffBuffer(makeMp4Sample('moof'))).toBe(true);
    expect(isIsoBmffBuffer(Buffer.from('short'))).toBe(false);
    expect(isIsoBmffBuffer(makeMpegTsSample(188))).toBe(false);
  });

  it('propagates audio=compat in child tickets and rewrites CODECS in rewritePlaylist', () => {
    const parent = readMediaTicket(ticketFor('https://cdn.example/hls/master.m3u8'))!;
    const playlist = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1500000,CODECS="avc1.640028,mp4a.40.2"',
      'sub/720p.m3u8',
    ].join('\n');

    const normal = rewritePlaylist(playlist, parent.url, parent, false);
    expect(normal).toContain('CODECS="avc1.640028,mp4a.40.2"');
    const normalToken = new URL(
      normal.split('\n')[2],
      'http://api.local/api/source/',
    ).searchParams.get('t')!;
    expect(readMediaTicket(normalToken)?.audio).toBeUndefined();

    const compat = rewritePlaylist(playlist, parent.url, parent, true);
    expect(compat).toContain('CODECS="avc1.640028,mp4a.40.34"');
    const compatToken = new URL(
      compat.split('\n')[2],
      'http://api.local/api/source/',
    ).searchParams.get('t')!;
    const childTicket = readMediaTicket(compatToken)!;
    expect(childTicket.audio).toBe('compat');
    expect(childTicket.url).toBe('https://cdn.example/hls/sub/720p.m3u8');

    // Child playlists inherit compat mode even when audioCompat arg is omitted.
    const mediaPlaylist = '#EXTM3U\n#EXTINF:6.0,\nseg0.ts\n';
    const rewrittenMedia = rewritePlaylist(mediaPlaylist, childTicket.url, childTicket);
    const segToken = new URL(
      rewrittenMedia.split('\n')[2],
      'http://api.local/api/source/',
    ).searchParams.get('t')!;
    expect(readMediaTicket(segToken)?.audio).toBe('compat');
  });
});

describe('media-proxy compat audio route handling', () => {
  it('rewrites HLS playlists for compat audio and embeds compat in child tickets', async () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="avc1.640028,mp4a.40.2"',
      'variant.m3u8',
    ].join('\n');
    vi.mocked(axios.get).mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      data: Readable.from([Buffer.from(playlist)]),
    } as never);

    const token = ticketFor('https://cdn.example/ep1/master.m3u8');
    const res = await request(app)
      .get('/api/source/media-proxy')
      .query({ t: token, audio: 'compat' });

    expect(res.status).toBe(200);
    expect(res.text).toContain('CODECS="avc1.640028,mp4a.40.34"');
    const childLine = res.text.trim().split('\n').at(-1)!;
    const childToken = new URL(childLine, 'http://api.local/api/source/').searchParams.get('t')!;
    expect(readMediaTicket(childToken)?.audio).toBe('compat');
  });

  it('transcodes MPEG-TS segments to MP3 in compat mode and falls back cleanly on null', async () => {
    const rawTs = makeMpegTsSample(376);
    const transcodedTs = Buffer.concat([Buffer.from([0x47]), Buffer.from('mp3-transcoded-ts')]);
    vi.mocked(transcodeTsSegmentAudioToMp3).mockResolvedValueOnce(transcodedTs);
    vi.mocked(axios.get).mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'video/mp2t' },
      data: Readable.from([rawTs]),
    } as never);

    const token = ticketFor('https://cdn.example/ep1/seg0.ts', { audio: 'compat' });
    const res = await request(app).get('/api/source/media-proxy').query({ t: token });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('video/mp2t');
    expect(Buffer.from(res.body)).toEqual(transcodedTs);
    expect(transcodeTsSegmentAudioToMp3).toHaveBeenCalledTimes(1);

    // Graceful fallback when ffmpeg is unavailable or transcode returns null.
    vi.mocked(transcodeTsSegmentAudioToMp3).mockResolvedValueOnce(null);
    vi.mocked(axios.get).mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'video/mp2t' },
      data: Readable.from([rawTs]),
    } as never);

    const fallback = await request(app).get('/api/source/media-proxy').query({ t: token });
    expect(fallback.status).toBe(200);
    expect(Buffer.from(fallback.body)).toEqual(rawTs);
  });

  it('transcodes direct MP4 streams via Opus without forwarding Range, and falls back when ffmpeg missing', async () => {
    const rawMp4 = makeMp4Sample('ftyp');
    const opusMp4 = Buffer.from('fragmented-opus-mp4-output');
    const cleanup = vi.fn();

    vi.mocked(detectFfmpeg).mockResolvedValueOnce('/usr/bin/ffmpeg');
    vi.mocked(transcodeStreamAudioToMp4Opus).mockResolvedValueOnce({
      stream: Readable.from([opusMp4]),
      cleanup,
    });
    vi.mocked(axios.get).mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': String(rawMp4.length) },
      data: Readable.from([rawMp4]),
    } as never);

    const token = ticketFor('https://cdn.example/ep1/video.mp4');
    const res = await request(app)
      .get('/api/source/media-proxy')
      .set('Range', 'bytes=0-')
      .query({ t: token, audio: 'compat' });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('video/mp4');
    expect(res.headers['content-range']).toBeUndefined();
    expect(Buffer.from(res.body)).toEqual(opusMp4);
    expect(cleanup).toHaveBeenCalled();

    const upstreamHeaders = (
      vi.mocked(axios.get).mock.calls[0][1] as { headers: Record<string, string> }
    ).headers;
    expect(upstreamHeaders.Range).toBeUndefined();

    // When ffmpeg is unavailable, passes original MP4 bytes through cleanly.
    vi.mocked(detectFfmpeg).mockResolvedValueOnce(null);
    vi.mocked(axios.get).mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': String(rawMp4.length) },
      data: Readable.from([rawMp4]),
    } as never);

    const fallback = await request(app)
      .get('/api/source/media-proxy')
      .query({ t: token, audio: 'compat' });

    expect(fallback.status).toBe(200);
    expect(Buffer.from(fallback.body)).toEqual(rawMp4);
  });
});
