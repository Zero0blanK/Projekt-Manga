import { Readable } from 'node:stream';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import request from 'supertest';

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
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
vi.mock('../src/services/sourceResolver.service.js', () => ({ resolveSource: vi.fn() }));

import axios from 'axios';
import { resolveSource } from '../src/services/sourceResolver.service.js';
import {
  createMediaTicket,
  readMediaTicket,
  MEDIA_TICKET_TTL_MS,
  toWebVtt,
} from '../src/services/mediaProxy.service.js';
import './mocks/prismaMock.js';

const { default: app } = await import('../src/app.js');

const ticketFor = (url: string, kind: 'stream' | 'subtitle' = 'stream') =>
  createMediaTicket({
    url,
    sourceId: 'anime-fixture',
    kind,
    headers: { Referer: 'https://anime.example/' },
  });
const tokenOf = (proxied: string) =>
  new URL(proxied, 'http://api.local/api/source/').searchParams.get('t')!;
const sentHeaders = () =>
  (vi.mocked(axios.get).mock.calls.at(-1)![1] as { headers: Record<string, string> }).headers;

beforeEach(() => vi.mocked(axios.get).mockReset());

describe('media tickets', () => {
  it('refuses a ticket that was altered or has expired', () => {
    const token = ticketFor('https://cdn.example/a.mp4');
    expect(readMediaTicket(token)?.url).toBe('https://cdn.example/a.mp4');
    const [payload, signature] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...readMediaTicket(token), url: 'https://evil.example/' }),
    ).toString('base64url');
    expect(readMediaTicket(`${forged}.${signature}`)).toBeNull();
    expect(readMediaTicket(`${payload}.x${signature}`)).toBeNull();
    expect(readMediaTicket(token, Date.now() + MEDIA_TICKET_TTL_MS + 1)).toBeNull();
  });

  it('turns SRT into WebVTT and leaves WebVTT alone', () => {
    expect(toWebVtt('1\r\n00:00:01,500 --> 00:00:02,000\r\nHi')).toBe(
      'WEBVTT\n\n1\n00:00:01.500 --> 00:00:02.000\nHi',
    );
    expect(toWebVtt('WEBVTT\n\nx')).toBe('WEBVTT\n\nx');
  });
});

describe('GET /api/source/media-proxy', () => {
  it('fetches nothing for an unsigned url', async () => {
    const response = await request(app).get('/api/source/media-proxy').query({ t: 'abc.def' });
    expect(response.status).toBe(403);
    expect(axios.get).not.toHaveBeenCalled();
  });

  it('passes a byte range through and never repeats a dangerous content type', async () => {
    vi.mocked(axios.get).mockResolvedValueOnce({
      status: 206,
      headers: { 'content-type': 'text/html', 'content-range': 'bytes 0-3/100' },
      data: Readable.from([Buffer.from('ftyp')]),
    });

    const response = await request(app)
      .get('/api/source/media-proxy')
      .query({ t: ticketFor('https://cdn.example/ep.mp4') })
      .set('Range', 'bytes=0-3');

    expect(response.status).toBe(206);
    expect(response.headers['content-range']).toBe('bytes 0-3/100');
    expect(response.headers['content-type']).toBe('application/octet-stream');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(sentHeaders()).toMatchObject({ Range: 'bytes=0-3', Referer: 'https://anime.example/' });
  });

  it('points every playlist URI back at the proxy, resolved against the playlist', async () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000',
      '720/index.m3u8',
      'https://other.example/seg.ts',
    ].join('\n');
    vi.mocked(axios.get).mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'text/plain' },
      data: Readable.from([Buffer.from(playlist)]),
    });

    const response = await request(app)
      .get('/api/source/media-proxy')
      .query({ t: ticketFor('https://cdn.example/show/master.m3u8') });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('application/vnd.apple.mpegurl');
    const lines = response.text.split('\n');
    expect(lines[0]).toBe('#EXTM3U');
    const keyToken = /URI="media-proxy\?t=([^"]+)"/.exec(lines[1])![1];
    expect(readMediaTicket(keyToken)).toMatchObject({
      url: 'https://cdn.example/show/key.bin',
      headers: { Referer: 'https://anime.example/' },
    });
    expect(readMediaTicket(tokenOf(lines[3]))?.url).toBe('https://cdn.example/show/720/index.m3u8');
    expect(readMediaTicket(tokenOf(lines[4]))?.url).toBe('https://other.example/seg.ts');
  });

  it('serves subtitles as WebVTT', async () => {
    vi.mocked(axios.get).mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: Readable.from([Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHello')]),
    });

    const response = await request(app)
      .get('/api/source/media-proxy')
      .query({ t: ticketFor('https://cdn.example/en.srt', 'subtitle') });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/vtt');
    expect(response.text.startsWith('WEBVTT')).toBe(true);
    expect(response.text).toContain('00:00:01.000');
  });
});

describe('GET /api/source/:source_id/episode/:episode_id/streams', () => {
  it('returns only proxied URLs, never the source headers', async () => {
    vi.mocked(resolveSource).mockResolvedValue({
      id: 'anime-fixture',
      kind: 'anime',
      fetchEpisodeStreams: vi.fn(async () => ({
        streams: [
          {
            url: 'https://cdn.example/m.m3u8',
            type: 'hls',
            headers: { Referer: 'https://anime.example/', Cookie: 'secret=1' },
          },
        ],
        subtitles: [{ url: 'https://cdn.example/en.srt', lang: 'en', format: 'srt' }],
      })),
    } as never);

    const response = await request(app)
      .get('/api/source/anime-fixture/episode/ep-1/streams')
      .query({ manga_slug: 'show' });

    expect(response.status).toBe(200);
    const { streams, subtitles } = response.body.data;
    expect(JSON.stringify(response.body)).not.toContain('cdn.example');
    expect(streams[0].url.startsWith('/api/source/media-proxy?t=')).toBe(true);
    expect(readMediaTicket(tokenOf(streams[0].url))?.headers).toEqual({
      Referer: 'https://anime.example/',
    });
    expect(subtitles[0]).toMatchObject({ lang: 'en', format: 'vtt' });
  });

  it('refuses chapter pages from an anime source', async () => {
    vi.mocked(resolveSource).mockResolvedValue({ id: 'anime-fixture', kind: 'anime' } as never);
    const response = await request(app).get('/api/source/anime-fixture/chapter/ep-1/pages');
    expect(response.status).toBe(400);
  });
});
