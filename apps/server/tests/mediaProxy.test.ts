import http from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it, vi, beforeEach } from 'vitest';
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
vi.mock('../src/services/sourceResolver.service.js', () => ({ resolveSource: vi.fn() }));

import axios from 'axios';
import { resolveSource } from '../src/services/sourceResolver.service.js';
import {
  createMediaTicket,
  forwardedHeaders,
  readMediaTicket,
  MEDIA_TICKET_TTL_MS,
  safeMediaContentType,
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

beforeEach(() => {
  vi.mocked(axios.get).mockReset();
  vi.mocked(axios.head).mockReset();
});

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

  it('forwards only safe single-line Referer, Origin, and User-Agent headers', () => {
    expect(
      forwardedHeaders({
        referer: 'https://anime.example/ep-1',
        origin: 'https://anime.example',
        'user-agent': 'Aniyomi/1.0',
        cookie: 'secret=1',
        authorization: 'Bearer nope',
      }),
    ).toEqual({
      Referer: 'https://anime.example/ep-1',
      Origin: 'https://anime.example',
      'User-Agent': 'Aniyomi/1.0',
    });
    expect(
      forwardedHeaders({
        'user-agent': 'Bad\r\nInjected: header',
        referer: 'https://ok.example/',
      }),
    ).toEqual({ Referer: 'https://ok.example/' });
  });

  it('turns SRT into WebVTT and leaves WebVTT alone', () => {
    expect(toWebVtt('1\r\n00:00:01,500 --> 00:00:02,000\r\nHi')).toBe(
      'WEBVTT\n\n1\n00:00:01.500 --> 00:00:02.000\nHi',
    );
    expect(toWebVtt('WEBVTT\n\nx')).toBe('WEBVTT\n\nx');
  });

  it('converts ASS / SSA subtitles into clean WebVTT', () => {
    const ass = [
      '[Script Info]',
      'Title: Sample',
      'ScriptType: v4.00+',
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,Ignored comment',
      'Dialogue: 0,0:00:05.50,0:00:08.05,Default,,0,0,0,,Hello, world, with commas!',
      'Dialogue: 0,0:00:01.23,0:00:04.56,Default,,0,0,0,,{\\i1}First\\Nline\\hhere{\\i0}',
      'Dialogue: 0,0:00:09.00,0:00:10.00,Signs,,0,0,0,,{\\p1}m 0 0 l 100 0{\\p0}',
    ].join('\r\n');

    expect(toWebVtt(ass)).toBe(
      [
        'WEBVTT',
        '',
        '00:00:01.230 --> 00:00:04.560',
        'First',
        'line here',
        '',
        '00:00:05.500 --> 00:00:08.050',
        'Hello, world, with commas!',
      ].join('\n'),
    );
  });

  it('allows media/HLS/VTT content types while blocking HTML, JS, and SVG', () => {
    expect(safeMediaContentType('video/mp4; codecs="avc1"')).toBe('video/mp4');
    expect(safeMediaContentType('audio/aac')).toBe('audio/aac');
    expect(safeMediaContentType('application/mp4')).toBe('application/mp4');
    expect(safeMediaContentType('application/vnd.apple.mpegurl')).toBe(
      'application/vnd.apple.mpegurl',
    );
    expect(safeMediaContentType('application/x-mpegurl; charset=utf-8')).toBe(
      'application/x-mpegurl',
    );
    expect(safeMediaContentType('text/vtt; charset=utf-8')).toBe('text/vtt');

    expect(safeMediaContentType('text/html')).toBe('application/octet-stream');
    expect(safeMediaContentType('application/javascript')).toBe('application/octet-stream');
    expect(safeMediaContentType('text/javascript')).toBe('application/octet-stream');
    expect(safeMediaContentType('image/svg+xml')).toBe('application/octet-stream');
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

  it('supports HEAD probes with range/cache headers and falls back to GET on 405', async () => {
    vi.mocked(axios.head).mockResolvedValueOnce({
      status: 200,
      headers: {
        'content-type': 'video/mp4',
        'content-length': '123456',
        etag: '"abc"',
        'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT',
      },
      data: '',
    });

    const headRes = await request(app)
      .head('/api/source/media-proxy')
      .query({ t: ticketFor('https://cdn.example/ep.mp4') });

    expect(headRes.status).toBe(200);
    expect(headRes.headers['content-type']).toBe('video/mp4');
    expect(headRes.headers['content-length']).toBe('123456');
    expect(headRes.headers['accept-ranges']).toBe('bytes');
    expect(headRes.headers.etag).toBe('"abc"');
    expect(headRes.headers['last-modified']).toBe('Wed, 21 Oct 2015 07:28:00 GMT');
    expect(axios.head).toHaveBeenCalledTimes(1);
    expect(axios.get).not.toHaveBeenCalled();

    // Upstream returning 405 to HEAD falls back to GET and destroys the stream immediately.
    const fallbackStream = new PassThrough();
    vi.mocked(axios.head).mockResolvedValueOnce({ status: 405, headers: {}, data: '' });
    vi.mocked(axios.get).mockResolvedValueOnce({
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-range': 'bytes 0-99/1000',
        'content-length': '100',
      },
      data: fallbackStream,
    });

    const fallbackRes = await request(app)
      .head('/api/source/media-proxy')
      .query({ t: ticketFor('https://cdn.example/ep2.mp4') })
      .set('Range', 'bytes=0-99');

    expect(fallbackRes.status).toBe(206);
    expect(fallbackRes.headers['content-range']).toBe('bytes 0-99/1000');
    expect(fallbackRes.headers['accept-ranges']).toBe('bytes');
    expect(fallbackStream.destroyed).toBe(true);
  });

  it('destroys the upstream stream cleanly without crashing when the client aborts mid-range', async () => {
    const upstreamStream = new PassThrough();
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(axios.get).mockImplementationOnce((async (_url, config) => {
      capturedSignal = (config as { signal?: AbortSignal } | undefined)?.signal;
      return {
        status: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-range': 'bytes 0-999999/1000000',
          'content-length': '1000000',
        },
        data: upstreamStream,
      };
    }) as never);

    // Emit the initial prefix (>16 bytes) so headers and first chunk reach the client,
    // then keep the stream open so the client can abort mid-playback.
    upstreamStream.write(Buffer.alloc(32, 0x41));

    const uncaught: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);

    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const { port } = server.address() as { port: number };
      const token = ticketFor('https://cdn.example/long.mp4');

      await new Promise<void>((resolve, reject) => {
        const clientReq = http.get(
          {
            host: '127.0.0.1',
            port,
            path: `/api/source/media-proxy?t=${encodeURIComponent(token)}`,
            headers: { Range: 'bytes=0-999999' },
          },
          (clientRes) => {
            clientRes.once('data', () => {
              // Simulate a browser seek cancelling the in-flight range request mid-stream.
              clientReq.destroy();
              resolve();
            });
          },
        );
        clientReq.on('error', (err) => {
          if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') resolve();
          else reject(err);
        });
      });

      // Wait briefly for the server's close handler to fire, then simulate an upstream
      // socket error arriving after destroy().
      await new Promise((resolve) => setTimeout(resolve, 50));
      upstreamStream.emit('error', new Error('ECONNRESET'));
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(upstreamStream.destroyed).toBe(true);
      expect(capturedSignal?.aborted).toBe(true);
      expect(uncaught).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUnhandled);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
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
    // Subtitles without their own headers inherit the stream's forwarded headers.
    expect(readMediaTicket(tokenOf(subtitles[0].url))?.headers).toEqual({
      Referer: 'https://anime.example/',
    });
  });

  it('forwards per-subtitle Referer, Origin, and User-Agent headers into subtitle tickets', async () => {
    vi.mocked(resolveSource).mockResolvedValue({
      id: 'anime-fixture',
      kind: 'anime',
      fetchEpisodeStreams: vi.fn(async () => ({
        streams: [
          {
            url: 'https://cdn.example/m.m3u8',
            type: 'hls',
            headers: {
              Referer: 'https://stream.example/',
              Origin: 'https://stream.example',
              'User-Agent': 'AniyomiUA/2.0',
            },
          },
        ],
        subtitles: [
          {
            url: 'https://subs.example/en.ass',
            lang: 'en',
            format: 'vtt',
            headers: {
              Referer: 'https://sub-host.example/',
              Origin: 'https://sub-host.example',
              'User-Agent': 'SubUA/1.0',
              Cookie: 'ignored=1',
            },
          },
        ],
      })),
    } as never);

    const response = await request(app)
      .get('/api/source/anime-fixture/episode/ep-2/streams')
      .query({ manga_slug: 'show' });

    expect(response.status).toBe(200);
    const { streams, subtitles } = response.body.data;
    expect(readMediaTicket(tokenOf(streams[0].url))?.headers).toEqual({
      Referer: 'https://stream.example/',
      Origin: 'https://stream.example',
      'User-Agent': 'AniyomiUA/2.0',
    });
    expect(readMediaTicket(tokenOf(subtitles[0].url))?.headers).toEqual({
      Referer: 'https://sub-host.example/',
      Origin: 'https://sub-host.example',
      'User-Agent': 'SubUA/1.0',
    });
  });

  it('refuses chapter pages from an anime source', async () => {
    vi.mocked(resolveSource).mockResolvedValue({ id: 'anime-fixture', kind: 'anime' } as never);
    const response = await request(app).get('/api/source/anime-fixture/chapter/ep-1/pages');
    expect(response.status).toBe(400);
  });

  it('returns a clean 404 message instead of raw Zod JSON when a source yields zero streams', async () => {
    vi.mocked(resolveSource).mockResolvedValue({
      id: 'anime-fixture',
      kind: 'anime',
      fetchEpisodeStreams: vi.fn(async () => ({ streams: [], subtitles: [] })),
    } as never);

    const response = await request(app)
      .get('/api/source/anime-fixture/episode/ep-empty/streams')
      .query({ manga_slug: 'show' });

    expect(response.status).toBe(404);
    expect(response.body.message).toMatch(/No playable streams were found/i);
    expect(response.body.message).not.toContain('too_small');
  });
});
