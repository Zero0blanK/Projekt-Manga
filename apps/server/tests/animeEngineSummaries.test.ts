import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('axios', () => ({ default: { get: vi.fn() } }));
vi.mock('../src/utils/ssrfGuard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/ssrfGuard.js')>()),
  assertPublicHttpUrl: vi.fn(async (rawUrl: string) => new URL(rawUrl)),
}));

import axios from 'axios';
import { prismaMock } from './mocks/prismaMock.js';
import {
  forgetAnimeEngineListing,
  getAnimeEngineSourceSummaries,
} from '../src/services/animeEngine/registry.js';

const engineFetch = vi.fn();
const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const EXTENSIONS = [
  {
    pkg: 'eu.kanade.tachiyomi.animeextension.en.hianime',
    name: 'HiAnime',
    version: '14.5',
    lib: '16',
    nsfw: false,
    sources: [
      {
        id: '9001',
        name: 'HiAnime',
        lang: 'en',
        baseUrl: 'https://hianime.example',
        supportsLatest: true,
        pkg: 'eu.kanade.tachiyomi.animeextension.en.hianime',
      },
    ],
  },
  {
    pkg: 'eu.kanade.tachiyomi.animeextension.all.animeonsen',
    name: 'AnimeOnsen',
    version: '16.12',
    lib: '16',
    nsfw: false,
    sources: [
      {
        id: '9002',
        name: 'AnimeOnsen',
        lang: 'all',
        baseUrl: 'https://animeonsen.example',
        supportsLatest: false,
        pkg: 'eu.kanade.tachiyomi.animeextension.all.animeonsen',
      },
    ],
  },
];

beforeEach(() => {
  process.env.ANIME_ENGINE_URL = 'http://127.0.0.1:48731/';
  process.env.ANIME_ENGINE_TOKEN = 'b'.repeat(48);
  engineFetch.mockReset();
  vi.mocked(axios.get).mockReset();
  vi.stubGlobal('fetch', engineFetch);
  forgetAnimeEngineListing();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.ANIME_ENGINE_URL;
  delete process.env.ANIME_ENGINE_TOKEN;
});

describe('getAnimeEngineSourceSummaries metadata enrichment', () => {
  it('populates icon_url and repo from matching format="aniyomi" repositories', async () => {
    engineFetch.mockResolvedValueOnce(jsonResponse(EXTENSIONS));
    prismaMock.extension_repository.findMany.mockResolvedValueOnce([
      {
        id: 'repo-mihon',
        url: 'https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.min.json',
        format: 'mihon',
        name: 'Keiyoushi',
      },
      {
        id: 'repo-yuzono',
        url: 'https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json',
        format: 'aniyomi',
        name: 'Yuzono',
      },
    ] as never);

    vi.mocked(axios.get).mockResolvedValueOnce({
      data: Buffer.from(
        JSON.stringify([
          {
            name: 'Aniyomi: HiAnime',
            pkg: 'eu.kanade.tachiyomi.animeextension.en.hianime',
            apk: 'aniyomi-en.hianime-v14.5.apk',
            lang: 'en',
            version: '14.5',
            nsfw: 0,
          },
        ]),
      ),
    });

    const summaries = await getAnimeEngineSourceSummaries();

    expect(vi.mocked(axios.get)).toHaveBeenCalledTimes(1);
    expect(summaries).toEqual([
      {
        id: 'aniyomi-9001',
        name: 'HiAnime',
        lang: 'en',
        base_url: 'https://hianime.example',
        isNSFW: false,
        provider: 'anime-engine',
        kind: 'anime',
        icon_url:
          'https://raw.githubusercontent.com/yuzono/anime-repo/repo/icon/eu.kanade.tachiyomi.animeextension.en.hianime.png',
        repo: 'https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json',
      },
      {
        id: 'aniyomi-9002',
        name: 'AnimeOnsen',
        lang: 'all',
        base_url: 'https://animeonsen.example',
        isNSFW: false,
        provider: 'anime-engine',
        kind: 'anime',
      },
    ]);
  });

  it('degrades gracefully when one Aniyomi repository index fails to fetch', async () => {
    engineFetch.mockResolvedValueOnce(jsonResponse(EXTENSIONS));
    prismaMock.extension_repository.findMany.mockResolvedValueOnce([
      {
        id: 'repo-down',
        url: 'https://down.example/repo/index.min.json',
        format: 'aniyomi',
        name: 'DownRepo',
      },
      {
        id: 'repo-ok',
        url: 'https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json',
        format: 'aniyomi',
        name: 'Yuzono',
      },
    ] as never);

    vi.mocked(axios.get)
      .mockRejectedValueOnce(new Error('ETIMEDOUT'))
      .mockResolvedValueOnce({
        data: Buffer.from(
          JSON.stringify([
            {
              name: 'Aniyomi: AnimeOnsen',
              pkg: 'eu.kanade.tachiyomi.animeextension.all.animeonsen',
              apk: 'aniyomi-all.animeonsen-v16.12.apk',
              lang: 'all',
              version: '16.12',
              nsfw: 0,
            },
          ]),
        ),
      });

    const summaries = await getAnimeEngineSourceSummaries();

    expect(summaries).toHaveLength(2);
    expect(summaries[0]).toMatchObject({ id: 'aniyomi-9001', name: 'HiAnime' });
    expect(summaries[0].icon_url).toBeUndefined();
    expect(summaries[0].repo).toBeUndefined();
    expect(summaries[1]).toMatchObject({
      id: 'aniyomi-9002',
      name: 'AnimeOnsen',
      icon_url:
        'https://raw.githubusercontent.com/yuzono/anime-repo/repo/icon/eu.kanade.tachiyomi.animeextension.all.animeonsen.png',
      repo: 'https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json',
    });
  });

  it('caches repository metadata until forgetAnimeEngineListing() is called', async () => {
    engineFetch.mockImplementation(async () => jsonResponse([EXTENSIONS[0]]));
    prismaMock.extension_repository.findMany.mockResolvedValue([
      {
        id: 'repo-yuzono',
        url: 'https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json',
        format: 'aniyomi',
        name: 'Yuzono',
      },
    ] as never);
    vi.mocked(axios.get).mockResolvedValue({
      data: Buffer.from(
        JSON.stringify([
          {
            name: 'Aniyomi: HiAnime',
            pkg: 'eu.kanade.tachiyomi.animeextension.en.hianime',
            apk: 'aniyomi-en.hianime-v14.5.apk',
            lang: 'en',
            version: '14.5',
            nsfw: 0,
          },
        ]),
      ),
    });

    await getAnimeEngineSourceSummaries();
    await getAnimeEngineSourceSummaries();
    expect(vi.mocked(axios.get)).toHaveBeenCalledTimes(1);

    forgetAnimeEngineListing();
    await getAnimeEngineSourceSummaries();
    expect(vi.mocked(axios.get)).toHaveBeenCalledTimes(2);
  });
});
