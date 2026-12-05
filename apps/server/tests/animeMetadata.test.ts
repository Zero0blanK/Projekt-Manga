import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('axios', () => ({
  default: {
    post: vi.fn(),
    get: vi.fn(),
    head: vi.fn(),
    isAxiosError: (error: unknown) =>
      !!error && typeof error === 'object' && 'isAxiosError' in error,
  },
}));

import axios from 'axios';
import { prismaMock } from './mocks/prismaMock.js';
import {
  cleanAnimeSearchTitle,
  cleanHtmlDescription,
  clearAnimeMetadataCacheForTests,
  getAnimeMetadata,
  getTitleMetadata,
  pickConfidentMatch,
  seasonNumberOf,
  searchTitleMetadata,
} from '../src/services/animeMetadata.service.js';

const { default: app } = await import('../src/app.js');

const sampleAniListMedia = {
  id: 154587,
  idMal: 52991,
  title: {
    romaji: 'Sousou no Frieren',
    english: "Frieren: Beyond Journey's End",
    native: '葬送のフリーレン',
  },
  bannerImage: 'https://s4.anilist.co/file/anilistcdn/media/anime/banner/154587.jpg',
  coverImage: {
    extraLarge: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/154587.jpg',
    large: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/154587.jpg',
  },
  description: 'After a ten-year quest,<br><br><i>Frieren</i> sets out &amp; reflects.<br>Line 2.',
  format: 'TV',
  status: 'FINISHED',
  season: 'FALL',
  seasonYear: 2023,
  episodes: 28,
  duration: 24,
  averageScore: 91,
  studios: {
    edges: [
      { isMain: false, node: { name: 'Aniplex' } },
      { isMain: true, node: { name: 'Madhouse' } },
      { isMain: true, node: { name: 'Madhouse' } },
    ],
  },
  genres: ['Adventure', 'Drama', 'Fantasy', 'Fantasy'],
  nextAiringEpisode: { episode: 29, airingAt: 1_900_000_000 },
  trailer: { id: 'Iwr1aLEDpe4', site: 'youtube' },
};

beforeEach(() => {
  vi.mocked(axios.post).mockReset();
  clearAnimeMetadataCacheForTests();
});

describe('animeMetadata.service', () => {
  it('cleans common release tags from anime titles', () => {
    expect(cleanAnimeSearchTitle('Frieren (TV) [1080p]')).toBe('Frieren');
    expect(cleanAnimeSearchTitle('Jujutsu Kaisen (Dub) (Uncensored)')).toBe('Jujutsu Kaisen');
    expect(cleanAnimeSearchTitle('[SubsPlease] One Piece - English Sub')).toBe('One Piece');
    expect(cleanAnimeSearchTitle('   ')).toBe('');
    expect(cleanAnimeSearchTitle('(TV)')).toBe('(TV)');
  });

  it('strips HTML tags and decodes entities in descriptions', () => {
    expect(
      cleanHtmlDescription('<p>Hero &amp; friends<br/>go on a <i>journey</i> &quot;now&quot;.</p>'),
    ).toBe('Hero & friends\ngo on a journey "now".');
    expect(cleanHtmlDescription('It&#039;s&nbsp;clean')).toBe("It's clean");
    expect(cleanHtmlDescription('<<b>script>alert(1)</script>')).not.toContain('<');
    expect(cleanHtmlDescription('')).toBeNull();
    expect(cleanHtmlDescription(null)).toBeNull();
  });

  it('fetches and maps AniList GraphQL metadata with main studios and cleaned description', async () => {
    vi.mocked(axios.post).mockResolvedValueOnce({
      status: 200,
      data: { data: { Page: { media: [sampleAniListMedia] } } },
    });

    const result = await getAnimeMetadata('Sousou no Frieren (TV) [1080p]');

    expect(result).toEqual({
      anilistId: 154587,
      malId: 52991,
      titleRomaji: 'Sousou no Frieren',
      titleEnglish: "Frieren: Beyond Journey's End",
      titleNative: '葬送のフリーレン',
      bannerImage: sampleAniListMedia.bannerImage,
      coverImage: sampleAniListMedia.coverImage.extraLarge,
      description: 'After a ten-year quest,\n\nFrieren sets out & reflects.\nLine 2.',
      format: 'TV',
      status: 'FINISHED',
      season: 'FALL',
      seasonYear: 2023,
      episodes: 28,
      duration: 24,
      averageScore: 91,
      studios: ['Madhouse'],
      genres: ['Adventure', 'Drama', 'Fantasy'],
      nextAiringEpisode: { episode: 29, airingAt: 1_900_000_000 },
      trailer: { id: 'Iwr1aLEDpe4', site: 'youtube' },
      startYear: null,
      synonyms: [],
      isAdult: null,
    });

    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(axios.post).toHaveBeenCalledWith(
      'https://graphql.anilist.co',
      expect.objectContaining({
        variables: { search: 'Sousou no Frieren', type: 'ANIME', perPage: 8 },
      }),
      expect.objectContaining({
        timeout: 4500,
        proxy: false,
      }),
    );
  });

  it('falls back to stripping a trailing season marker only when the exact title misses', async () => {
    vi.mocked(axios.post)
      .mockResolvedValueOnce({ status: 200, data: { data: { Page: { media: [] } } } })
      .mockResolvedValueOnce({
        status: 200,
        data: { data: { Page: { media: [sampleAniListMedia] } } },
      });

    const result = await getAnimeMetadata('Sousou no Frieren Season 2');

    expect(result?.anilistId).toBe(154587);
    expect(axios.post).toHaveBeenCalledTimes(2);
    expect(vi.mocked(axios.post).mock.calls[0]?.[1]).toMatchObject({
      variables: { search: 'Sousou no Frieren Season 2' },
    });
    expect(vi.mocked(axios.post).mock.calls[1]?.[1]).toMatchObject({
      variables: { search: 'Sousou no Frieren' },
    });
  });

  it('serves cached hits and deduplicates concurrent in-flight requests', async () => {
    let resolvePost!: (value: unknown) => void;
    vi.mocked(axios.post).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePost = resolve;
        }) as ReturnType<typeof axios.post>,
    );

    const first = getAnimeMetadata('Sousou no Frieren (Sub)');
    const second = getAnimeMetadata('sousou no frieren [1080p]');

    expect(axios.post).toHaveBeenCalledTimes(1);
    resolvePost({ status: 200, data: { data: { Page: { media: [sampleAniListMedia] } } } });

    const [a, b] = await Promise.all([first, second]);
    expect(a?.anilistId).toBe(154587);
    expect(b?.anilistId).toBe(154587);

    // Subsequent request hits cache without calling AniList again.
    const third = await getAnimeMetadata('SOUSOU NO FRIEREN (Dub)');
    expect(third?.anilistId).toBe(154587);
    expect(axios.post).toHaveBeenCalledTimes(1);
  });

  it('returns null gracefully on upstream network error or rate limit', async () => {
    vi.mocked(axios.post).mockRejectedValueOnce(new Error('ECONNRESET'));
    const failed = await getAnimeMetadata('Unavailable Show');
    expect(failed).toBeNull();

    // Cached miss prevents immediate repeat upstream hit.
    const cachedMiss = await getAnimeMetadata('Unavailable Show');
    expect(cachedMiss).toBeNull();
    expect(axios.post).toHaveBeenCalledTimes(1);

    vi.mocked(axios.post).mockResolvedValueOnce({ status: 429, data: {} });
    const rateLimited = await getAnimeMetadata('Rate Limited Show');
    expect(rateLimited).toBeNull();
  });
});

describe('GET /api/source/anime-metadata', () => {
  it('returns 200 with enriched metadata for a valid title query', async () => {
    vi.mocked(axios.post).mockResolvedValueOnce({
      status: 200,
      data: { data: { Page: { media: [sampleAniListMedia] } } },
    });

    const response = await request(app)
      .get('/api/source/anime-metadata')
      .query({ title: 'Sousou no Frieren (TV)' });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data).toMatchObject({
      anilistId: 154587,
      format: 'TV',
      averageScore: 91,
      studios: ['Madhouse'],
    });
  });

  it('returns 200 with data: null when AniList fails', async () => {
    vi.mocked(axios.post).mockRejectedValueOnce(new Error('timeout'));

    const response = await request(app)
      .get('/api/source/anime-metadata')
      .query({ title: 'Unknown Anime Title' });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data).toBeNull();
  });

  it('returns 400 validation error when title is missing or blank', async () => {
    const missing = await request(app).get('/api/source/anime-metadata');
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('VALIDATION_ERROR');

    const blank = await request(app).get('/api/source/anime-metadata').query({ title: '   ' });
    expect(blank.status).toBe(400);
    expect(blank.body.code).toBe('VALIDATION_ERROR');
  });
});

const sampleMangaMedia = {
  id: 30013,
  idMal: 13,
  title: { romaji: 'ONE PIECE', english: 'One Piece', native: 'ONE PIECE' },
  synonyms: ['Wan Pīsu'],
  coverImage: { large: 'https://s4.anilist.co/cover/30013.jpg' },
  format: 'MANGA',
  status: 'RELEASING',
  startDate: { year: 1997 },
  chapters: null,
  volumes: null,
  countryOfOrigin: 'JP',
  isAdult: false,
  averageScore: 92,
  staff: {
    edges: [
      { role: 'Story & Art', node: { name: { full: 'Eiichiro Oda' } } },
      { role: 'Assistant (Ch. 1-10)', node: { name: { full: 'Someone Else' } } },
    ],
  },
  genres: ['Action', 'Adventure'],
};

const page = (...media: unknown[]) => ({ status: 200, data: { data: { Page: { media } } } });

describe('title metadata for manga and anime', () => {
  it('looks manga up as MANGA and maps its type, year, staff and other names', async () => {
    vi.mocked(axios.post).mockResolvedValueOnce(page(sampleMangaMedia));

    const result = await getTitleMetadata({ title: 'One Piece', kind: 'manga' });

    expect(vi.mocked(axios.post).mock.calls[0]?.[1]).toMatchObject({
      variables: { search: 'One Piece', type: 'MANGA' },
    });
    expect(result).toMatchObject({
      anilistId: 30013,
      format: 'MANGA',
      countryOfOrigin: 'JP',
      startYear: 1997,
      averageScore: 92,
      synonyms: ['Wan Pīsu'],
      staff: [{ name: 'Eiichiro Oda', role: 'Story & Art' }],
    });
  });

  it('shows nothing rather than another title when no result is close enough', async () => {
    vi.mocked(axios.post).mockResolvedValueOnce(page(sampleMangaMedia));
    expect(await getTitleMetadata({ title: 'Monster', kind: 'manga' })).toBeNull();
  });

  it('accepts AniList’s first result when every word asked for is in one of its names', () => {
    const frieren = {
      ...sampleAniListMedia,
      title: { romaji: 'Sousou no Frieren', english: "Frieren: Beyond Journey's End" },
    };
    expect(pickConfidentMatch('Frieren', [frieren], 'ANIME')?.id).toBe(154587);
    // …but only the first: a later result needs a close or exact name.
    expect(pickConfidentMatch('Frieren', [sampleMangaMedia, frieren], 'ANIME')).toBeNull();
  });

  it('picks the season asked for among close names, not the first season', () => {
    const season = (id: number, english: string) => ({
      ...sampleAniListMedia,
      id,
      title: { romaji: english, english },
      synonyms: [],
    });
    const results = [
      season(1, 'Classroom of the Elite'),
      season(2, 'Classroom of the Elite II'),
      season(3, 'Classroom of the Elite III'),
    ];
    expect(pickConfidentMatch('Classroom of the Elite 3', results, 'ANIME')?.id).toBe(3);
    expect(pickConfidentMatch('Classroom of the Elite Season 2', results, 'ANIME')?.id).toBe(2);
    expect(pickConfidentMatch('Classroom of the Elite', results, 'ANIME')?.id).toBe(1);
    expect(seasonNumberOf('classroom of the elite 3rd season')).toBe(3);
    expect(seasonNumberOf('86')).toBeNull();
  });

  it('prefers an exact name anywhere in the results and skips novels for manga', () => {
    const novel = { ...sampleMangaMedia, id: 1, format: 'NOVEL' };
    const other = { ...sampleMangaMedia, id: 2, title: { romaji: 'One Piece Party' } };
    expect(pickConfidentMatch('One Piece', [novel, other, sampleMangaMedia], 'MANGA')?.id).toBe(
      30013,
    );
  });

  it('fetches a picked entry by id, a MAL link by idMal, and nothing when AniList is off', async () => {
    vi.mocked(axios.post)
      .mockResolvedValueOnce({ status: 200, data: { data: { Media: sampleMangaMedia } } })
      .mockResolvedValueOnce({ status: 200, data: { data: { Media: sampleMangaMedia } } });

    expect(
      (await getTitleMetadata({ title: 'x', kind: 'manga', anilistId: 30013 }))?.anilistId,
    ).toBe(30013);
    // Exactly the id asked for: AniList reads `idMal: null` as a filter and finds nothing.
    expect(vi.mocked(axios.post).mock.calls[0]?.[1]).toMatchObject({
      variables: { id: 30013, type: 'MANGA' },
    });
    expect(vi.mocked(axios.post).mock.calls[0]?.[1]).not.toHaveProperty('variables.idMal');
    await getTitleMetadata({ title: 'x', kind: 'manga', malId: 13 });
    expect(vi.mocked(axios.post).mock.calls[1]?.[1]).toMatchObject({
      variables: { idMal: 13, type: 'MANGA' },
    });
    expect(vi.mocked(axios.post).mock.calls[1]?.[1]).not.toHaveProperty('variables.id');

    expect(await getTitleMetadata({ title: 'One Piece', kind: 'manga', anilistId: 0 })).toBeNull();
    expect(axios.post).toHaveBeenCalledTimes(2);
  });

  it('keeps manga and anime lookups of one title apart in the cache', async () => {
    vi.mocked(axios.post)
      .mockResolvedValueOnce(page(sampleMangaMedia))
      .mockResolvedValueOnce(page({ ...sampleMangaMedia, id: 21, format: 'TV' }));

    expect((await getTitleMetadata({ title: 'One Piece', kind: 'manga' }))?.anilistId).toBe(30013);
    expect((await getTitleMetadata({ title: 'One Piece', kind: 'anime' }))?.anilistId).toBe(21);
  });

  it('falls back to MangaUpdates for manga AniList does not have, with the same match rules', async () => {
    vi.mocked(axios.post)
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce({
        data: {
          results: [
            { record: { title: 'Another Series', url: 'https://mu/other' }, hit_title: 'Another' },
            {
              record: {
                series_id: 1,
                title: 'Omniscient Reader',
                url: 'https://www.mangaupdates.com/series/n50wl4o/omniscient-reader',
                description: 'A web novel <i>comes true</i>.',
                image: { url: { original: 'https://cdn.mangaupdates.com/image/i1.jpg' } },
                type: 'Manhwa',
                year: '2020',
                bayesian_rating: 8.82,
                genres: [{ genre: 'Action' }],
              },
              hit_title: "Omniscient Reader's Viewpoint",
            },
          ],
        },
      });
    const result = await getTitleMetadata({
      title: "Omniscient Reader's Viewpoint",
      kind: 'manga',
    });
    expect(vi.mocked(axios.post).mock.calls[1]?.[0]).toBe(
      'https://api.mangaupdates.com/v1/series/search',
    );
    expect(result).toMatchObject({
      anilistId: 0,
      titleEnglish: 'Omniscient Reader',
      description: 'A web novel comes true.',
      coverImage: 'https://cdn.mangaupdates.com/image/i1.jpg',
      countryOfOrigin: 'KR',
      startYear: 2020,
      averageScore: 88,
      genres: ['Action'],
      source: {
        tracker: 'MANGAUPDATES',
        name: 'MangaUpdates',
        url: 'https://www.mangaupdates.com/series/n50wl4o/omniscient-reader',
      },
    });
  });

  it('falls back to Kitsu for anime, and still shows nothing when no result is close', async () => {
    vi.mocked(axios.post).mockResolvedValue(page());
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        data: [
          {
            id: '46474',
            attributes: {
              slug: 'sousou-no-frieren',
              canonicalTitle: 'Sousou no Frieren',
              titles: { en: 'Frieren: Beyond Journey’s End', en_jp: 'Sousou no Frieren' },
              averageRating: '88.86',
              startDate: '2023-09-29',
              status: 'finished',
              subtype: 'TV',
              episodeCount: 28,
              posterImage: { original: 'https://media.kitsu.app/p.jpg' },
              coverImage: { original: 'https://media.kitsu.app/c.jpg' },
            },
          },
        ],
      },
    });
    expect(await getTitleMetadata({ title: 'Sousou no Frieren', kind: 'anime' })).toMatchObject({
      anilistId: 0,
      titleRomaji: 'Sousou no Frieren',
      bannerImage: 'https://media.kitsu.app/c.jpg',
      status: 'FINISHED',
      episodes: 28,
      averageScore: 89,
      source: { tracker: 'KITSU', url: 'https://kitsu.app/anime/sousou-no-frieren' },
    });

    vi.mocked(axios.get).mockResolvedValueOnce({
      data: { data: [{ id: '1', attributes: { canonicalTitle: 'Something Else Entirely' } }] },
    });
    expect(await getTitleMetadata({ title: 'Unlisted Show', kind: 'anime' })).toBeNull();
  });

  it('lists every search result, unfiltered, for picking by hand', async () => {
    vi.mocked(axios.post).mockResolvedValueOnce(page(sampleMangaMedia, sampleAniListMedia));
    const results = await searchTitleMetadata('Anything', 'manga');
    expect(results.map((entry) => entry.anilistId)).toEqual([30013, 154587]);
  });
});

describe('which AniList entry a library title is', () => {
  it('uses the reader’s pick first, then their AniList link, then their MAL link', async () => {
    const { resolveEntry } = await import('../src/controllers/animeMetadata.controller.js');

    prismaMock.manga_override.findFirst.mockResolvedValueOnce({ anilist_id: 77 });
    expect(await resolveEntry('m1', 'u1')).toEqual({ anilistId: 77 });

    prismaMock.manga_override.findFirst.mockResolvedValueOnce({ anilist_id: 0 });
    expect(await resolveEntry('m1', 'u1')).toEqual({ anilistId: 0 });

    prismaMock.manga_override.findFirst.mockResolvedValueOnce(null);
    prismaMock.tracker_link.findMany.mockResolvedValueOnce([
      { tracker: 'MYANIMELIST', tracker_media_id: '13' },
      { tracker: 'ANILIST', tracker_media_id: '30013' },
    ]);
    expect(await resolveEntry('m1', 'u1')).toEqual({ anilistId: 30013 });

    prismaMock.manga_override.findFirst.mockResolvedValueOnce(null);
    prismaMock.tracker_link.findMany.mockResolvedValueOnce([
      { tracker: 'MYANIMELIST', tracker_media_id: '13' },
    ]);
    expect(await resolveEntry('m1', 'u1')).toEqual({ malId: 13 });

    // Anonymous readers have no tracker links; their pick still counts.
    prismaMock.manga_override.findFirst.mockResolvedValueOnce(null);
    expect(await resolveEntry('m1', null)).toEqual({});
  });

  it('serves a pinned entry over the API for a library title', async () => {
    prismaMock.manga_override.findFirst.mockResolvedValueOnce({ anilist_id: 30013 });
    vi.mocked(axios.post).mockResolvedValueOnce({
      status: 200,
      data: { data: { Media: sampleMangaMedia } },
    });

    const response = await request(app)
      .get('/api/source/anime-metadata')
      .query({ title: 'Some Scanlation Title', kind: 'manga', manga_id: 'm1' });

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ anilistId: 30013, format: 'MANGA' });
    expect(vi.mocked(axios.post).mock.calls[0]?.[1]).toMatchObject({
      variables: { id: 30013 },
    });
  });

  it('searches over the API for the picker', async () => {
    vi.mocked(axios.post).mockResolvedValueOnce(page(sampleMangaMedia));
    const response = await request(app)
      .get('/api/source/title-metadata/search')
      .query({ title: 'One Piece', kind: 'manga' });
    expect(response.status).toBe(200);
    expect(response.body.data).toHaveLength(1);
  });
});

describe('GET /api/source/title-metadata/relations', () => {
  const node = (id: number, type: string, title: string, year: number, extra = {}) => ({
    id,
    type,
    format: type === 'ANIME' ? 'TV' : 'MANGA',
    isAdult: false,
    title: { romaji: title, english: null },
    coverImage: { large: `https://img/${id}.jpg` },
    startDate: { year },
    episodes: null,
    averageScore: 80,
    ...extra,
  });

  it('splits seasons, related and recommendations, and drops adult and character links', async () => {
    vi.mocked(axios.post).mockResolvedValueOnce({
      status: 200,
      data: {
        data: {
          Media: {
            ...node(2, 'ANIME', 'Show S2', 2022),
            relations: {
              edges: [
                { relationType: 'SEQUEL', node: node(3, 'ANIME', 'Show S3', 2024) },
                { relationType: 'PREQUEL', node: node(1, 'ANIME', 'Show', 2020) },
                { relationType: 'ADAPTATION', node: node(10, 'MANGA', 'Show Manga', 2015) },
                { relationType: 'CHARACTER', node: node(11, 'ANIME', 'Crossover', 2019) },
                {
                  relationType: 'SIDE_STORY',
                  node: node(12, 'ANIME', 'Lewd', 2021, { isAdult: true }),
                },
              ],
            },
            recommendations: {
              nodes: [
                { mediaRecommendation: node(20, 'ANIME', 'Other Show', 2018) },
                { mediaRecommendation: node(10, 'MANGA', 'Show Manga', 2015) },
              ],
            },
          },
        },
      },
    });

    const response = await request(app)
      .get('/api/source/title-metadata/relations')
      .query({ anilist_id: 2 });

    expect(response.status).toBe(200);
    const { seasons, related, recommendations } = response.body.data;
    expect(seasons.map((entry: { anilistId: number }) => entry.anilistId)).toEqual([1, 2, 3]);
    expect(seasons[1].current).toBe(true);
    expect(related).toEqual([expect.objectContaining({ anilistId: 10, relation: 'ADAPTATION' })]);
    expect(recommendations.map((entry: { anilistId: number }) => entry.anilistId)).toEqual([20]);
  });

  it('follows the season chain past the direct prequel and sequel', async () => {
    vi.mocked(axios.post)
      .mockResolvedValueOnce({
        status: 200,
        data: {
          data: {
            Media: {
              ...node(3, 'ANIME', 'Show S3', 2024),
              relations: {
                edges: [
                  { relationType: 'PREQUEL', node: node(2, 'ANIME', 'Show S2', 2022) },
                  { relationType: 'SEQUEL', node: node(4, 'ANIME', 'Show S4', 2026) },
                ],
              },
              recommendations: { nodes: [] },
            },
          },
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          data: {
            Page: {
              media: [
                {
                  id: 2,
                  relations: {
                    edges: [
                      { relationType: 'PREQUEL', node: node(1, 'ANIME', 'Show', 2020) },
                      { relationType: 'SEQUEL', node: node(3, 'ANIME', 'Show S3', 2024) },
                      { relationType: 'ADAPTATION', node: node(10, 'MANGA', 'Show Manga', 2015) },
                    ],
                  },
                },
                { id: 4, relations: { edges: [] } },
              ],
            },
          },
        },
      })
      .mockResolvedValueOnce({ status: 200, data: { data: { Page: { media: [] } } } });

    const response = await request(app)
      .get('/api/source/title-metadata/relations')
      .query({ anilist_id: 3 });

    const { seasons } = response.body.data;
    expect(seasons.map((entry: { anilistId: number }) => entry.anilistId)).toEqual([1, 2, 3, 4]);
    expect(seasons[2].current).toBe(true);
  });

  it('rejects a missing id', async () => {
    const response = await request(app).get('/api/source/title-metadata/relations');
    expect(response.status).toBe(400);
  });
});
