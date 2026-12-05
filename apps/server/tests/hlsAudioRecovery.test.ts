import { describe, expect, it, vi, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import { Readable } from 'node:stream';

vi.mock('axios', () => ({ default: { get: vi.fn(), head: vi.fn() } }));
vi.mock('../src/utils/ssrfGuard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/ssrfGuard.js')>()),
  assertPublicHttpUrl: vi.fn(async (rawUrl: string) => new URL(rawUrl)),
}));
vi.mock('../src/services/audioTranscode.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/audioTranscode.service.js')>();
  return {
    ...actual,
    transcodeTsSegmentAudioToMp3: vi.fn(async (buf: Buffer) =>
      Buffer.concat([buf, Buffer.from('MP3')]),
    ),
    transcodeAudioSegmentToMp3: vi.fn(async () => Buffer.from('ID3MP3AUDIO')),
  };
});

import axios from 'axios';
import app from '../src/app.js';
import {
  clearHlsMasterAudioCache,
  deriveCandidateMasterUrls,
  parseHlsMasterAudio,
  recoverDemuxedHlsAudioTracks,
} from '../src/services/hlsAudioRecovery.service.js';
import {
  createMediaTicket,
  proxiedEpisodeStreams,
  readMediaTicket,
  rewritePlaylist,
  synthesizeDemuxedMasterPlaylist,
} from '../src/services/mediaProxy.service.js';
import {
  findMpegTsSyncOffset,
  isAdtsAacBuffer,
  isStandaloneMp4Buffer,
  transcodeAudioSegmentToMp3,
  transcodeTsSegmentAudioToMp3,
} from '../src/services/audioTranscode.service.js';

const mockAxiosGet = vi.mocked(axios.get);

beforeEach(() => {
  clearHlsMasterAudioCache();
  mockAxiosGet.mockReset();
  vi.mocked(transcodeTsSegmentAudioToMp3).mockClear();
  vi.mocked(transcodeAudioSegmentToMp3).mockClear();
});

describe('HLS demuxed audio recovery', () => {
  it('derives sibling, parent, and grandparent master.m3u8 candidates while skipping master URLs', () => {
    expect(
      deriveCandidateMasterUrls('https://hls.krussdomi.com/manifest/abc123/master.m3u8'),
    ).toEqual([]);

    expect(
      deriveCandidateMasterUrls('https://hls.krussdomi.com/manifest/abc123/video/1080p/index.m3u8'),
    ).toEqual([
      'https://hls.krussdomi.com/manifest/abc123/video/1080p/master.m3u8',
      'https://hls.krussdomi.com/manifest/abc123/video/master.m3u8',
      'https://hls.krussdomi.com/manifest/abc123/master.m3u8',
    ]);
  });

  it('parses master playlists with external audio tracks, putting DEFAULT=YES first', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=NO,URI="audio/en.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Japanese",LANGUAGE="ja",DEFAULT=YES,URI="audio/ja.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="aud"',
      'video/1080p.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,AUDIO="aud"',
      'video/720p.m3u8',
    ].join('\n');

    const parsed = parseHlsMasterAudio(
      master,
      'https://hls.krussdomi.com/manifest/id1/master.m3u8',
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.variants).toEqual([
      { url: 'https://hls.krussdomi.com/manifest/id1/video/1080p.m3u8', audioGroup: 'aud' },
      { url: 'https://hls.krussdomi.com/manifest/id1/video/720p.m3u8', audioGroup: 'aud' },
    ]);
    expect(parsed!.audioGroups.get('aud')).toEqual([
      { url: 'https://hls.krussdomi.com/manifest/id1/audio/ja.m3u8', lang: 'Japanese' },
      { url: 'https://hls.krussdomi.com/manifest/id1/audio/en.m3u8', lang: 'English' },
    ]);
  });

  it('recovers audio tracks for variant playlists and deduplicates master fetches across qualities', async () => {
    const masterBody = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Japanese",DEFAULT=YES,URI="audio/ja.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=4000000,AUDIO="audio"',
      '1080p.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO="audio"',
      '720p.m3u8',
    ].join('\n');

    mockAxiosGet.mockResolvedValue({
      status: 200,
      data: masterBody,
      headers: {},
      request: { res: { responseUrl: 'https://hls.krussdomi.com/manifest/ep1/master.m3u8' } },
    });

    const recovered = await recoverDemuxedHlsAudioTracks('aniyomi-1', [
      {
        url: 'https://hls.krussdomi.com/manifest/ep1/1080p.m3u8',
        type: 'hls',
        quality: '1080p',
        headers: { Referer: 'https://krussdomi.com/' },
      },
      {
        url: 'https://hls.krussdomi.com/manifest/ep1/720p.m3u8',
        type: 'hls',
        quality: '720p',
        headers: { Referer: 'https://krussdomi.com/' },
      },
    ]);

    expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    expect(recovered[0].audioTracks).toEqual([
      {
        url: 'https://hls.krussdomi.com/manifest/ep1/audio/ja.m3u8',
        lang: 'Japanese',
        headers: { Referer: 'https://krussdomi.com/' },
      },
    ]);
    expect(recovered[1].audioTracks).toEqual(recovered[0].audioTracks);
  });
});

describe('mediaProxy demuxed master synthesis, AES-128 compat, and buffer detection', () => {
  it('synthesizes a master playlist with signed child tickets and propagates audio=compat', async () => {
    const proxied = proxiedEpisodeStreams('aniyomi-1', {
      streams: [
        {
          url: 'https://cdn.example/video/1080p.m3u8',
          type: 'hls',
          quality: '1080p',
          headers: { Referer: 'https://site.example/' },
          audioTracks: [
            {
              url: 'https://cdn.example/audio/ja.m3u8',
              lang: 'Japanese',
              headers: { Referer: 'https://site.example/' },
            },
          ],
        },
      ],
    });

    const res = await request(app).get(`${proxied.streams[0].url}&audio=compat`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/mpegurl/i);
    expect(res.text).toContain('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Japanese"');
    expect(res.text).toContain('#EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO="audio"');

    const childTokens = [...res.text.matchAll(/media-proxy\?t=([A-Za-z0-9._-]+)/g)].map(
      (m) => m[1],
    );
    expect(childTokens).toHaveLength(2);
    const audioTicket = readMediaTicket(childTokens[0]);
    const videoTicket = readMediaTicket(childTokens[1]);
    expect(audioTicket).toMatchObject({
      url: 'https://cdn.example/audio/ja.m3u8',
      audio: 'compat',
      headers: { Referer: 'https://site.example/' },
    });
    expect(videoTicket).toMatchObject({
      url: 'https://cdn.example/video/1080p.m3u8',
      audio: 'compat',
      headers: { Referer: 'https://site.example/' },
    });
    expect(audioTicket?.audioTracks).toBeUndefined();
    expect(videoTicket?.audioTracks).toBeUndefined();
  });

  it('strips AES-128 key directive in compat mode and embeds key URL + IV on segment tickets', () => {
    const parent = {
      url: 'https://cdn.example/hls/list.m3u8',
      sourceId: 'aniyomi-1',
      kind: 'stream' as const,
      headers: { Referer: 'https://site.example/' },
      expiresAt: Date.now() + 60_000,
    };
    const playlist = [
      '#EXTM3U',
      '#EXT-X-MEDIA-SEQUENCE:5',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
      '#EXTINF:6.0,',
      'seg5.ts',
      '#EXTINF:6.0,',
      'seg6.ts',
    ].join('\n');

    const rewritten = rewritePlaylist(playlist, parent.url, parent, true);
    expect(rewritten).not.toContain('#EXT-X-KEY:');

    const tokens = [...rewritten.matchAll(/media-proxy\?t=([A-Za-z0-9._-]+)/g)].map((m) => m[1]);
    expect(tokens).toHaveLength(2);
    expect(readMediaTicket(tokens[0])).toMatchObject({
      url: 'https://cdn.example/hls/seg5.ts',
      aesKeyUrl: 'https://cdn.example/hls/key.bin',
      aesIvHex: '00000000000000000000000000000005',
      audio: 'compat',
    });
    expect(readMediaTicket(tokens[1])).toMatchObject({
      url: 'https://cdn.example/hls/seg6.ts',
      aesIvHex: '00000000000000000000000000000006',
    });
  });

  it('detects disguised-header MPEG-TS, ADTS AAC, ID3+ADTS AAC, and standalone MP4 vs fMP4 fragments', () => {
    const disguisedTs = Buffer.alloc(400, 0);
    disguisedTs.write('PNG!', 0);
    disguisedTs[24] = 0x47;
    disguisedTs[24 + 188] = 0x47;
    expect(findMpegTsSyncOffset(disguisedTs)).toBe(24);

    expect(isAdtsAacBuffer(Buffer.from([0xff, 0xf1, 0x50, 0x80]))).toBe(true);
    const id3Adts = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00]),
      Buffer.from([0xff, 0xf9, 0x50, 0x80]),
    ]);
    expect(isAdtsAacBuffer(id3Adts)).toBe(true);

    expect(isStandaloneMp4Buffer(Buffer.from('\x00\x00\x00\x18ftypisom'))).toBe(true);
    expect(isStandaloneMp4Buffer(Buffer.from('\x00\x00\x00\x18stypmsdh'))).toBe(false);
    expect(isStandaloneMp4Buffer(Buffer.from('\x00\x00\x00\x18moof\x00\x00\x00\x00'))).toBe(false);
  });

  it('decrypts AES-128 MPEG-TS segments and transcodes ADTS AAC segments in compat mode', async () => {
    const key = crypto.randomBytes(16);
    const ivHex = '00000000000000000000000000000001';
    const plainTs = Buffer.alloc(376, 0x11);
    plainTs[0] = 0x47;
    plainTs[188] = 0x47;
    const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.from(ivHex, 'hex'));
    const encrypted = Buffer.concat([cipher.update(plainTs), cipher.final()]);

    const aesTicket = createMediaTicket({
      url: 'https://cdn.example/enc/seg1.ts',
      sourceId: 'aniyomi-1',
      kind: 'stream',
      headers: {},
      audio: 'compat',
      aesKeyUrl: 'https://cdn.example/enc/key.bin',
      aesIvHex: ivHex,
    });

    mockAxiosGet
      .mockResolvedValueOnce({
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
        data: Readable.from([encrypted]),
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: key,
      });

    const aesRes = await request(app).get(`/api/source/media-proxy?t=${aesTicket}`);
    expect(aesRes.status).toBe(200);
    expect(aesRes.headers['content-type']).toMatch(/video\/mp2t/);
    expect(transcodeTsSegmentAudioToMp3).toHaveBeenCalledTimes(1);

    // Raw ADTS AAC segment -> audio/mpeg
    const adtsTicket = createMediaTicket({
      url: 'https://cdn.example/audio/seg1.aac',
      sourceId: 'aniyomi-1',
      kind: 'stream',
      headers: {},
      audio: 'compat',
    });
    mockAxiosGet.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'audio/aac' },
      data: Readable.from([Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f, 0xfc])]),
    });

    const adtsRes = await request(app).get(`/api/source/media-proxy?t=${adtsTicket}`);
    expect(adtsRes.status).toBe(200);
    expect(adtsRes.headers['content-type']).toMatch(/audio\/mpeg/);
    expect(transcodeAudioSegmentToMp3).toHaveBeenCalledTimes(1);
  });

  it('escapes quotes/newlines in synthesized master playlist audio labels', () => {
    const text = synthesizeDemuxedMasterPlaylist(
      {
        url: 'https://cdn.example/v.m3u8',
        sourceId: 'aniyomi-1',
        kind: 'stream',
        headers: {},
        audioTracks: [{ url: 'https://cdn.example/a.m3u8', lang: 'JP "Main"\nTrack' }],
        expiresAt: Date.now() + 60_000,
      },
      false,
    );
    expect(text).toContain('NAME="JP  Main  Track"');
  });
});
