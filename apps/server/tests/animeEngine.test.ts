import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';

vi.mock('axios', () => ({ default: { get: vi.fn() } }));
const torr = vi.hoisted(() => ({ connection: vi.fn(), add: vi.fn() }));
vi.mock('../src/services/torrent/registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/torrent/registry.js')>()),
  readTorrServerConnection: torr.connection,
}));
vi.mock('../src/services/torrent/torrserver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/torrent/torrserver.js')>()),
  addTorrentToTorrServer: torr.add,
}));
vi.mock('../src/utils/ssrfGuard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/ssrfGuard.js')>()),
  assertPublicHttpUrl: vi.fn(async (rawUrl: string) => new URL(rawUrl)),
}));

import axios from 'axios';
import app from '../src/app.js';
import { prismaMock } from './mocks/prismaMock.js';
import {
  createAnimeEngineSource,
  decodeKey,
  encodeKey,
} from '../src/services/animeEngine/source.js';
import { forgetAnimeEngineListing } from '../src/services/animeEngine/registry.js';

const engine = vi.fn();
const answer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const sent = (call = -1) => {
  const [url, init] = engine.mock.calls.at(call)! as [string, RequestInit];
  return { url, init, body: init.body ? JSON.parse(String(init.body)) : undefined };
};

beforeEach(() => {
  process.env.ANIME_ENGINE_URL = 'http://127.0.0.1:48731/';
  process.env.ANIME_ENGINE_TOKEN = 'a'.repeat(48);
  engine.mockReset();
  vi.stubGlobal('fetch', engine);
  forgetAnimeEngineListing();
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.ANIME_ENGINE_URL;
  delete process.env.ANIME_ENGINE_TOKEN;
});

const source = createAnimeEngineSource({
  id: '8542735178285060053',
  name: 'AnimeOnsen',
  lang: 'all',
  baseUrl: 'https://www.animeonsen.xyz',
  supportsLatest: false,
  pkg: 'eu.kanade.tachiyomi.animeextension.all.animeonsen',
  nsfw: false,
});

describe('an anime engine source', () => {
  it('pages a catalogue with path-safe keys, asking the engine with its token', async () => {
    engine.mockResolvedValueOnce(
      answer({
        animes: [{ url: '/anime/a b?x=1', title: 'Show', thumbnailUrl: 'https://c/t.jpg' }],
        hasNextPage: true,
      }),
    );
    const page = await source.fetchMangaPage!('latest', { cursor: '2' });

    const { url, init } = sent();
    // No latest list on this source: popular is asked for instead.
    expect(url).toBe('http://127.0.0.1:48731/sources/8542735178285060053/popular?page=2');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${'a'.repeat(48)}`);
    expect(page.nextCursor).toBe('3');
    expect(page.items[0].slug).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeKey(page.items[0].slug)).toBe('/anime/a b?x=1');
  });

  it('maps details and episodes, filling a title the details page left out', async () => {
    engine
      .mockResolvedValueOnce(
        answer({ url: '/anime/show', title: '', status: 2, genre: 'Action, Comedy' }),
      )
      .mockResolvedValueOnce(
        answer([
          { url: '/ep/2', name: 'Episode 2', episodeNumber: 2, dateUpload: 1767225600000 },
          { url: '/ep/1', name: 'Episode 1', episodeNumber: -1, dateUpload: 0 },
        ]),
      );
    const details = await source.fetchMangaDetails(encodeKey('/anime/show'));

    expect(details.title).toBe('show');
    expect(details.status).toBe('COMPLETED');
    expect(details.genres).toEqual(['Action', 'Comedy']);
    expect(details.chapters.map((c) => [c.chapter_number, decodeKey(c.id)])).toEqual([
      [2, '/ep/2'],
      [1, '/ep/1'],
    ]);
    expect(details.chapters[0].release_date).toBe('2026-01-01T00:00:00.000Z');
  });

  it('turns videos into streams and de-duplicated subtitles', async () => {
    engine.mockResolvedValueOnce(
      answer([
        {
          url: 'https://cdn/x/master.m3u8',
          quality: '1080p',
          headers: { Referer: 'https://site/' },
          subtitles: [{ url: 'https://cdn/en.srt', lang: 'English' }],
        },
        {
          url: 'https://cdn/x.mp4',
          quality: '',
          headers: {},
          subtitles: [{ url: 'https://cdn/en.srt', lang: 'English' }],
        },
      ]),
    );
    if (source.kind !== 'anime') throw new Error('not anime');
    const result = await source.fetchEpisodeStreams(encodeKey('/ep/1'));

    expect(sent().body).toEqual({ url: '/ep/1' });
    expect(result.streams).toEqual([
      {
        url: 'https://cdn/x/master.m3u8',
        type: 'hls',
        quality: '1080p',
        headers: { Referer: 'https://site/' },
      },
      { url: 'https://cdn/x.mp4', type: 'mp4', quality: undefined, headers: {} },
    ]);
    expect(result.subtitles).toEqual([
      {
        url: 'https://cdn/en.srt',
        lang: 'English',
        format: 'srt',
        headers: { Referer: 'https://site/' },
      },
    ]);
  });

  it('streams a torrent source magnet through TorrServer, picking the indexed file', async () => {
    const hash = 'ab'.repeat(20);
    const magnet = `magnet:?xt=urn:btih:${hash}&tr=udp%3A%2F%2Ft&index=2`;
    if (source.kind !== 'anime') throw new Error('not anime');

    torr.connection.mockReturnValueOnce(null);
    engine.mockResolvedValueOnce(answer([{ url: magnet, quality: 'ep.mkv', headers: {} }]));
    await expect(source.fetchEpisodeStreams(encodeKey('/view/1'))).rejects.toThrow(/TorrServer/);

    torr.connection.mockReturnValueOnce({ url: 'http://torr' });
    torr.add.mockResolvedValueOnce({
      hash,
      files: [
        { index: 1, path: 'show/a.mkv', length: 9 },
        { index: 2, path: 'show/b.mkv', length: 5 },
      ],
    });
    engine.mockResolvedValueOnce(answer([{ url: magnet, quality: 'ep.mkv', headers: {} }]));
    const result = await source.fetchEpisodeStreams(encodeKey('/view/1'));

    expect(torr.add.mock.calls[0][1]).not.toContain('index=');
    expect(result.streams).toHaveLength(1);
    expect(result.streams[0]).toMatchObject({ type: 'mp4', quality: 'ep.mkv' });
    expect(result.streams[0].url).toMatch(new RegExp(`^/api/torrents/stream/${hash}/2\\?t=`));
  });

  it('refuses a torrent whose file list has no video', async () => {
    if (source.kind !== 'anime') throw new Error('not anime');
    const hash = 'cd'.repeat(20);
    torr.connection.mockReturnValueOnce({ url: 'http://torr' });
    torr.add.mockResolvedValueOnce({ hash, files: [{ index: 1, path: 'x.rar', length: 9 }] });
    engine.mockResolvedValueOnce(
      answer([{ url: `magnet:?xt=urn:btih:${hash}&index=0`, quality: 'q', headers: {} }]),
    );
    await expect(source.fetchEpisodeStreams(encodeKey('/view/2'))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('gives a long episode URL a short key that maps back', async () => {
    const long = `magnet:?xt=urn:btih:${'ef'.repeat(20)}${'&tr=udp%3A%2F%2Ftracker'.repeat(40)}`;
    engine.mockResolvedValueOnce(answer([{ url: long, name: 'Ep', episodeNumber: 1 }]));
    const [episode] = await source.fetchChapters(encodeKey('/view/3'));
    expect(episode.id).toMatch(/^~/);
    expect(episode.id.length).toBeLessThanOrEqual(512);

    if (source.kind !== 'anime') throw new Error('not anime');
    engine.mockResolvedValueOnce(answer([{ url: 'https://v/1.mp4', quality: 'q', headers: {} }]));
    await source.fetchEpisodeStreams(episode.id);
    expect(sent().body).toEqual({ url: long });

    await expect(source.fetchEpisodeStreams('~unknown')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('falls back to the listing title when the details page has none', async () => {
    engine.mockResolvedValueOnce(
      answer({ animes: [{ url: '/view/9', title: 'Real' }], hasNextPage: false }),
    );
    await source.fetchMangaPage!('popular');
    engine
      .mockResolvedValueOnce(answer({ url: '/view/9', title: '' }))
      .mockResolvedValueOnce(answer([]));
    expect((await source.fetchMangaDetails(encodeKey('/view/9'))).title).toBe('Real');
  });

  it('reports an engine that is down as a network failure', async () => {
    engine.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(source.fetchChapters(encodeKey('/a'))).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });
  });
});

describe('installing Aniyomi extensions', () => {
  const repo = {
    id: 'repo-anime',
    url: 'https://raw.example/anime-repo/repo/index.min.json',
    format: 'aniyomi',
  };
  const index = [
    {
      name: 'Aniyomi: AnimeOnsen',
      pkg: 'eu.kanade.tachiyomi.animeextension.all.animeonsen',
      apk: 'aniyomi-all.animeonsen-v16.12.apk',
      lang: 'all',
      version: '16.12',
      nsfw: 0,
    },
  ];
  const installed = (version: string) => ({
    pkg: index[0].pkg,
    name: 'AnimeOnsen',
    version,
    lib: '16',
    nsfw: false,
    sources: [],
  });

  it("installs from the repository's own apk folder, never a client-given URL", async () => {
    prismaMock.extension_repository.findUnique.mockResolvedValueOnce(repo as never);
    vi.mocked(axios.get).mockResolvedValueOnce({ data: Buffer.from(JSON.stringify(index)) });
    engine.mockResolvedValueOnce(answer(installed('16.12')));

    const res = await request(app)
      .post('/api/extensions/anime/install')
      .send({ repository_id: repo.id, pkg: index[0].pkg });

    expect(res.status).toBe(201);
    expect(sent().url).toBe('http://127.0.0.1:48731/extensions');
    expect(sent().body).toEqual({
      apkUrl: 'https://raw.example/anime-repo/repo/apk/aniyomi-all.animeonsen-v16.12.apk',
      pkg: index[0].pkg,
    });
  });

  it('refuses a package the repository does not list, and a non-Aniyomi repository', async () => {
    prismaMock.extension_repository.findUnique.mockResolvedValueOnce(repo as never);
    vi.mocked(axios.get).mockResolvedValueOnce({ data: Buffer.from(JSON.stringify(index)) });
    const missing = await request(app)
      .post('/api/extensions/anime/install')
      .send({ repository_id: repo.id, pkg: 'eu.kanade.other' });
    expect(missing.status).toBe(404);

    prismaMock.extension_repository.findUnique.mockResolvedValueOnce({
      ...repo,
      format: 'mihon',
    } as never);
    const mihon = await request(app)
      .post('/api/extensions/anime/install')
      .send({ repository_id: repo.id, pkg: index[0].pkg });
    expect(mihon.status).toBe(404);
    expect(engine).not.toHaveBeenCalled();
  });

  it("passes on the engine's own refusal in words", async () => {
    prismaMock.extension_repository.findUnique.mockResolvedValueOnce(repo as never);
    vi.mocked(axios.get).mockResolvedValueOnce({ data: Buffer.from(JSON.stringify(index)) });
    engine.mockResolvedValueOnce(answer({ error: 'The APK is x.y, not z.w' }, 400));

    const res = await request(app)
      .post('/api/extensions/anime/install')
      .send({ repository_id: repo.id, pkg: index[0].pkg });
    expect(res.status).toBe(502);
    expect(res.body.message).toBe('The APK is x.y, not z.w');
  });

  it('lists what Aniyomi repositories offer beside what is installed', async () => {
    prismaMock.extension_repository.findMany.mockResolvedValueOnce([repo] as never);
    engine.mockResolvedValueOnce(answer([installed('16.11')]));
    vi.mocked(axios.get).mockResolvedValueOnce({ data: Buffer.from(JSON.stringify(index)) });

    const res = await request(app).get('/api/extensions/anime');
    expect(res.status).toBe(200);
    expect(res.body.data.engine).toBe(true);
    expect(res.body.data.available[0]).toMatchObject({
      name: 'AnimeOnsen',
      installed_version: '16.11',
      version: '16.12',
    });
  });

  it('passes isNSFW through on anime SourceSummary entries', async () => {
    prismaMock.installed_extension.findMany.mockResolvedValueOnce([]);
    const animeExtensionsPayload = [
      {
        pkg: 'eu.kanade.tachiyomi.animeextension.en.adult',
        name: 'AdultAnime',
        version: '1.0',
        lib: '16',
        nsfw: true,
        sources: [
          {
            id: '1001',
            name: 'AdultSource',
            lang: 'en',
            baseUrl: 'https://adult.example',
            supportsLatest: true,
            pkg: 'eu.kanade.tachiyomi.animeextension.en.adult',
          },
        ],
      },
      {
        pkg: 'eu.kanade.tachiyomi.animeextension.en.safe',
        name: 'SafeAnime',
        version: '1.0',
        lib: '16',
        nsfw: false,
        sources: [
          {
            id: '1002',
            name: 'SafeSource',
            lang: 'en',
            baseUrl: 'https://safe.example',
            supportsLatest: false,
            pkg: 'eu.kanade.tachiyomi.animeextension.en.safe',
          },
        ],
      },
    ];
    engine.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/manga/sources')) return answer([]);
      return answer(animeExtensionsPayload);
    });

    const res = await request(app).get('/api/source/sources');
    expect(res.status).toBe(200);
    const animeSources = (
      res.body.data as Array<{ id: string; isNSFW: boolean; kind?: string }>
    ).filter((item) => item.kind === 'anime');
    expect(animeSources).toEqual([
      expect.objectContaining({ id: 'aniyomi-1001', isNSFW: true, provider: 'anime-engine' }),
      expect.objectContaining({ id: 'aniyomi-1002', isNSFW: false, provider: 'anime-engine' }),
    ]);
  });
});
