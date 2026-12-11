import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { prismaMock } from './mocks/prismaMock.js';
import { encryptToken } from '../src/utils/tokenCrypto.js';
import anilistTracker from '../src/services/trackers/anilist.tracker.js';
import malTracker from '../src/services/trackers/mal.tracker.js';
import kitsuTracker from '../src/services/trackers/kitsu.tracker.js';
import shikimoriTracker, { mapShikimoriRate } from '../src/services/trackers/shikimori.tracker.js';
import bangumiTracker from '../src/services/trackers/bangumi.tracker.js';
import mangaUpdatesTracker from '../src/services/trackers/mangaupdates.tracker.js';
import komgaTracker from '../src/services/trackers/komga.tracker.js';
import kavitaTracker from '../src/services/trackers/kavita.tracker.js';
import { listTrackerAvailability } from '../src/services/trackers/index.js';
import trackerService from '../src/services/tracker.service.js';
import chapterService from '../src/services/chapter.service.js';
import { ValidationError } from '../src/utils/customErrors.js';

vi.mock('axios', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), request: vi.fn() },
}));
import axios from 'axios';

const ok = (data: unknown) => Promise.resolve({ data });
const TEST_KEY = 'x8ZQq0e0mJ0v3s5b0m2M3RG2b1V2wYFhFq0O7wq0O9E=';

function mockLoggedInSession(user_id = 'user-1') {
  prismaMock.session.findUnique.mockResolvedValueOnce({
    id: 'sess-1',
    user_id,
    expires_at: new Date(Date.now() + 60_000),
    user: { id: user_id, email: 'reader@example.com', display_name: null, created_at: new Date() },
  });
}

beforeEach(() => {
  process.env.TOKEN_ENCRYPTION_KEY = TEST_KEY;
  process.env.TRACKER_LINK_SPACING_MS = '0';
});

afterEach(() => {
  for (const fn of Object.values(axios) as unknown as { mockReset: () => void }[]) {
    fn.mockReset();
  }
  delete process.env.TOKEN_ENCRYPTION_KEY;
  delete process.env.TRACKER_LINK_SPACING_MS;
});

describe('tracker availability supported_kinds', () => {
  it('advertises anime support for the 5 anime-capable trackers and manga-only for the other 3', () => {
    const byTracker = Object.fromEntries(listTrackerAvailability().map((t) => [t.tracker, t]));

    expect(byTracker.ANILIST.supported_kinds).toEqual(['manga', 'anime']);
    expect(byTracker.MYANIMELIST.supported_kinds).toEqual(['manga', 'anime']);
    expect(byTracker.KITSU.supported_kinds).toEqual(['manga', 'anime']);
    expect(byTracker.SHIKIMORI.supported_kinds).toEqual(['manga', 'anime']);
    expect(byTracker.BANGUMI.supported_kinds).toEqual(['manga', 'anime']);

    expect(byTracker.MANGAUPDATES.supported_kinds).toEqual(['manga']);
    expect(byTracker.KOMGA.supported_kinds).toEqual(['manga']);
    expect(byTracker.KAVITA.supported_kinds).toEqual(['manga']);
  });
});

describe('AniList anime adapter support', () => {
  it('queries GraphQL with type ANIME for searchMedia and getProgress', async () => {
    vi.mocked(axios.post).mockReturnValueOnce(
      ok({
        data: {
          Page: {
            media: [
              {
                id: 154587,
                title: { romaji: 'Sousou no Frieren', english: 'Frieren' },
                coverImage: { medium: 'https://img.example/frieren.jpg' },
                format: 'TV',
                status: 'FINISHED',
                chapters: null,
                episodes: 28,
                startDate: { year: 2023 },
              },
            ],
          },
        },
      }),
    );

    const results = await anilistTracker.searchMedia('tok', 'Frieren', 'anime');
    expect(results).toEqual([
      {
        tracker_media_id: '154587',
        title: 'Frieren',
        cover_image_url: 'https://img.example/frieren.jpg',
        format: 'TV',
        status: 'FINISHED',
        start_year: 2023,
        total_units: 28,
      },
    ]);
    expect(vi.mocked(axios.post).mock.calls[0][1]).toMatchObject({
      variables: { search: 'Frieren', type: 'ANIME' },
    });

    vi.mocked(axios.post).mockReturnValueOnce(
      ok({
        data: {
          Media: {
            mediaListEntry: {
              status: 'CURRENT',
              progress: 12,
              score: 90,
              updatedAt: 1700000000,
            },
          },
        },
      }),
    );

    const progress = await anilistTracker.getProgress('tok', '154587', 'anime');
    expect(progress).toEqual({
      status: 'CURRENT',
      progress: 12,
      score: 90,
      updated_at: new Date(1700000000 * 1000),
    });
    expect(vi.mocked(axios.post).mock.calls[1][1]).toMatchObject({
      variables: { id: 154587, type: 'ANIME' },
    });
    // MediaList has no `scoreRaw`: asking for it fails the whole query with a 400.
    const { query } = vi.mocked(axios.post).mock.calls[1][1] as { query: string };
    expect(query).toContain('score(format: POINT_100)');
    expect(query).not.toContain('scoreRaw');
  });
});

describe('MyAnimeList anime adapter support', () => {
  it('uses /anime endpoints, num_episodes_watched, and watching/plan_to_watch statuses', async () => {
    vi.mocked(axios.get).mockReturnValueOnce(
      ok({
        data: [
          {
            node: {
              id: 52991,
              title: 'Sousou no Frieren',
              main_picture: { medium: 'https://mal.example/52991.jpg' },
            },
          },
        ],
      }),
    );

    const results = await malTracker.searchMedia('tok', 'Frieren', 'anime');
    expect(results).toEqual([
      {
        tracker_media_id: '52991',
        title: 'Sousou no Frieren',
        cover_image_url: 'https://mal.example/52991.jpg',
      },
    ]);
    expect(vi.mocked(axios.get).mock.calls[0][0]).toBe(
      'https://api.myanimelist.net/v2/anime?q=Frieren&limit=10&fields=id,title,main_picture,media_type,status,start_date,num_episodes',
    );

    vi.mocked(axios.get).mockReturnValueOnce(
      ok({
        my_list_status: {
          status: 'watching',
          num_episodes_watched: 14,
          score: 9,
          updated_at: '2026-10-01T12:00:00Z',
        },
      }),
    );

    const progress = await malTracker.getProgress('tok', '52991', 'anime');
    expect(progress).toEqual({
      status: 'watching',
      progress: 14,
      score: 90,
      updated_at: new Date('2026-10-01T12:00:00Z'),
    });
    expect(vi.mocked(axios.get).mock.calls[1][0]).toBe(
      'https://api.myanimelist.net/v2/anime/52991?fields=my_list_status',
    );

    vi.mocked(axios.patch).mockReturnValueOnce(ok({}));
    await malTracker.updateProgress('tok', '52991', 15, 'anime');
    expect(vi.mocked(axios.patch).mock.calls[0][0]).toBe(
      'https://api.myanimelist.net/v2/anime/52991/my_list_status',
    );
    const patchBody = vi.mocked(axios.patch).mock.calls[0][1] as URLSearchParams;
    expect(patchBody.get('num_episodes_watched')).toBe('15');
    expect(patchBody.get('num_chapters_read')).toBeNull();

    expect(malTracker.mapToShelfStatus('watching', 'anime')).toBe('READING');
    expect(malTracker.mapToShelfStatus('plan_to_watch', 'anime')).toBe('PLAN');
    expect(malTracker.mapFromShelfStatus('READING', 'anime')).toBe('watching');
    expect(malTracker.mapFromShelfStatus('PLAN', 'anime')).toBe('plan_to_watch');

    expect(malTracker.mapToShelfStatus('reading', 'manga')).toBe('READING');
    expect(malTracker.mapToShelfStatus('plan_to_read', 'manga')).toBe('PLAN');
    expect(malTracker.mapFromShelfStatus('READING', 'manga')).toBe('reading');
    expect(malTracker.mapFromShelfStatus('PLAN', 'manga')).toBe('plan_to_read');
  });
});

describe('Kitsu anime adapter support', () => {
  it('uses /anime, filter[animeId], filter[kind]=anime, and anime relationship', async () => {
    vi.mocked(axios.get).mockReturnValueOnce(
      ok({
        data: [
          {
            id: '46474',
            attributes: {
              canonicalTitle: 'Sousou no Frieren',
              titles: { en: 'Frieren' },
              posterImage: { small: 'https://media.kitsu.app/anime/46474.jpg' },
            },
          },
        ],
      }),
    );

    const results = await kitsuTracker.searchMedia('tok', 'Frieren', 'anime');
    expect(results).toEqual([
      {
        tracker_media_id: '46474',
        title: 'Frieren',
        cover_image_url: 'https://media.kitsu.app/anime/46474.jpg',
      },
    ]);
    const searchUrl = String(vi.mocked(axios.get).mock.calls[0][0]);
    expect(searchUrl).toContain('https://kitsu.app/api/edge/anime?');
    expect(searchUrl).toContain(
      'fields%5Banime%5D=canonicalTitle%2Ctitles%2CposterImage%2Csubtype%2Cstatus%2CstartDate%2CepisodeCount',
    );

    vi.mocked(axios.get)
      .mockReturnValueOnce(ok({ data: [{ id: '99', attributes: { name: 'watcher' } }] }))
      .mockReturnValueOnce(ok({ data: [] }));
    vi.mocked(axios.post).mockReturnValueOnce(ok({}));

    await kitsuTracker.updateProgress('tok', '46474', 6, 'anime');

    const findUrl = String(vi.mocked(axios.get).mock.calls[2][0]);
    expect(findUrl).toContain('filter%5BanimeId%5D=46474');
    expect(findUrl).toContain('filter%5Bkind%5D=anime');
    expect(vi.mocked(axios.post).mock.calls[0][1]).toMatchObject({
      data: {
        attributes: { status: 'current', progress: 6 },
        relationships: {
          user: { data: { id: '99', type: 'users' } },
          anime: { data: { id: '46474', type: 'anime' } },
        },
      },
    });
  });
});

describe('Shikimori anime adapter support', () => {
  it('reads animes over GraphQL and writes episodes through v2 user_rates', async () => {
    vi.mocked(axios.post).mockReturnValueOnce(
      ok({
        data: {
          animes: [
            {
              id: '52991',
              name: 'Sousou no Frieren',
              poster: { previewUrl: 'https://shikimori.io/uploads/poster/animes/52991/p.webp' },
            },
          ],
        },
      }),
    );

    const results = await shikimoriTracker.searchMedia('tok', 'Frieren', 'anime');
    expect(results).toEqual([
      {
        tracker_media_id: '52991',
        title: 'Sousou no Frieren',
        cover_image_url: 'https://shikimori.io/uploads/poster/animes/52991/p.webp',
      },
    ]);
    const [searchUrl, searchBody] = vi.mocked(axios.post).mock.calls[0];
    expect(searchUrl).toBe('https://shikimori.io/api/graphql');
    expect(searchBody).toMatchObject({ variables: { search: 'Frieren' } });
    expect((searchBody as { query: string }).query).toContain('animes(search: $search');

    expect(
      mapShikimoriRate(
        { id: '1', status: 'watching', episodes: 18, chapters: 0, score: 9, updatedAt: null },
        'anime',
      ),
    ).toEqual({
      status: 'watching',
      progress: 18,
      score: 90,
      updated_at: null,
    });

    // Not on the list yet: one GraphQL read for the user and the (missing) entry, then a create.
    vi.mocked(axios.post).mockReturnValueOnce(
      ok({ data: { currentUser: { id: '42' }, animes: [{ userRate: null }] } }),
    );
    vi.mocked(axios.request).mockReturnValueOnce(ok({}));

    await shikimoriTracker.updateProgress('tok', '52991', 19, 'anime');

    expect(vi.mocked(axios.post).mock.calls[1][1]).toMatchObject({ variables: { ids: '52991' } });
    expect(vi.mocked(axios.request).mock.calls[0][0]).toMatchObject({
      method: 'post',
      url: 'https://shikimori.io/api/v2/user_rates',
      data: {
        user_rate: {
          user_id: 42,
          target_id: 52991,
          target_type: 'Anime',
          status: 'watching',
          episodes: 19,
        },
      },
    });
  });
});

describe('Bangumi anime adapter support', () => {
  it('searches subject_type 2 for anime and updates ep_status', async () => {
    vi.mocked(axios.request).mockReturnValueOnce(
      ok({
        data: [
          {
            id: 400602,
            name: '葬送のフリーレン',
            name_cn: '葬送的芙莉莲',
            images: { common: 'https://lain.bgm.tv/pic/cover/c/400602.jpg' },
          },
        ],
      }),
    );

    const results = await bangumiTracker.searchMedia('tok', 'Frieren', 'anime');
    expect(results).toEqual([
      {
        tracker_media_id: '400602',
        title: '葬送的芙莉莲',
        cover_image_url: 'https://lain.bgm.tv/pic/cover/c/400602.jpg',
      },
    ]);
    expect(vi.mocked(axios.request).mock.calls[0][0]).toMatchObject({
      method: 'post',
      url: 'https://api.bgm.tv/v0/search/subjects?limit=10',
      data: { keyword: 'Frieren', filter: { type: [2] } },
    });

    vi.mocked(axios.request)
      .mockReturnValueOnce(ok({ id: 99, username: 'watcher' }))
      .mockReturnValueOnce(
        ok({ subject_id: 400602, type: 3, rate: 9, ep_status: 20, updated_at: null }),
      )
      .mockReturnValueOnce(ok({}));

    await bangumiTracker.updateProgress('tok', '400602', 21, 'anime');
    expect(vi.mocked(axios.request).mock.calls[3][0]).toMatchObject({
      method: 'post',
      url: 'https://api.bgm.tv/v0/users/-/collections/400602',
      data: { ep_status: 21 },
    });
  });
});

describe('manga-only tracker guards', () => {
  const selfHostedToken = JSON.stringify({ base_url: 'https://server.example.com', api_key: 'k' });

  it('rejects anime calls directly on MangaUpdates, Komga, and Kavita with ValidationError', async () => {
    await expect(mangaUpdatesTracker.searchMedia('tok', 'Frieren', 'anime')).rejects.toThrow(
      ValidationError,
    );
    await expect(mangaUpdatesTracker.getProgress('tok', '123', 'anime')).rejects.toThrow(
      ValidationError,
    );
    await expect(mangaUpdatesTracker.updateProgress('tok', '123', 1, 'anime')).rejects.toThrow(
      ValidationError,
    );

    await expect(komgaTracker.searchMedia(selfHostedToken, 'Frieren', 'anime')).rejects.toThrow(
      ValidationError,
    );
    await expect(
      komgaTracker.updateStatus(selfHostedToken, '0S1', 'READ', 'anime'),
    ).rejects.toThrow(ValidationError);

    await expect(kavitaTracker.searchMedia(selfHostedToken, 'Frieren', 'anime')).rejects.toThrow(
      ValidationError,
    );
    await expect(kavitaTracker.updateScore(selfHostedToken, '12', 80, 'anime')).rejects.toThrow(
      ValidationError,
    );

    expect(axios.request).not.toHaveBeenCalled();
  });
});

describe('trackerService kind resolution & route validation', () => {
  it('passes ?kind=anime from GET /api/trackers/:tracker/search and 400s on manga-only trackers', async () => {
    mockLoggedInSession();
    prismaMock.tracker_account.findUnique.mockResolvedValueOnce({
      user_id: 'user-1',
      tracker: 'MYANIMELIST',
      access_token: encryptToken('mal-tok'),
      expires_at: null,
    });
    vi.mocked(axios.get).mockReturnValueOnce(ok({ data: [] }));

    const okRes = await request(app)
      .get('/api/trackers/myanimelist/search?query=Frieren&kind=anime')
      .set('Cookie', ['pm_session=sess-1']);

    expect(okRes.status).toBe(200);
    expect(vi.mocked(axios.get).mock.calls[0][0]).toContain('/anime?q=Frieren');

    mockLoggedInSession();
    prismaMock.tracker_account.findUnique.mockResolvedValueOnce({
      user_id: 'user-1',
      tracker: 'MANGAUPDATES',
      access_token: encryptToken('mu-tok'),
      expires_at: null,
    });

    const badRes = await request(app)
      .get('/api/trackers/mangaupdates/search?query=Frieren&kind=anime')
      .set('Cookie', ['pm_session=sess-1']);

    expect(badRes.status).toBe(400);
    expect(badRes.body.message).toMatch(/does not support tracking anime/i);
  });

  it('rejects linking an anime title to a manga-only tracker with 400', async () => {
    mockLoggedInSession();
    prismaMock.tracker_account.findUnique.mockResolvedValueOnce({
      user_id: 'user-1',
      tracker: 'KOMGA',
      access_token: encryptToken(
        JSON.stringify({ base_url: 'https://komga.example.com', api_key: 'k' }),
      ),
      expires_at: null,
    });
    prismaMock.manga.findMany.mockResolvedValueOnce([{ id: 'anime-1', kind: 'anime' }]);

    const res = await request(app)
      .post('/api/manga/anime-1/tracker-link')
      .set('Cookie', ['pm_session=sess-1'])
      .send({ tracker: 'KOMGA', tracker_media_id: '0SERIES1' });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Komga does not support tracking anime/i);
    expect(prismaMock.tracker_link.upsert).not.toHaveBeenCalled();
  });

  it('resolves anime kind in linkManga and pushProgressIfLinked for MAL', async () => {
    prismaMock.tracker_account.findUnique.mockResolvedValueOnce({
      user_id: 'user-1',
      tracker: 'MYANIMELIST',
      access_token: encryptToken('mal-tok'),
      expires_at: null,
    });
    prismaMock.manga.findMany.mockResolvedValueOnce([{ id: 'anime-1', kind: 'anime' }]);
    vi.mocked(axios.get).mockReturnValueOnce(
      ok({
        my_list_status: {
          status: 'watching',
          num_episodes_watched: 2,
          score: 8,
          updated_at: new Date().toISOString(),
        },
      }),
    );
    prismaMock.tracker_link.upsert.mockResolvedValueOnce({ id: 'link-1' });
    prismaMock.chapter.findMany.mockResolvedValueOnce([
      { id: 'ep-1', chapter_number: 1 },
      { id: 'ep-2', chapter_number: 2 },
    ]);
    prismaMock.user_chapter_state.findMany.mockResolvedValueOnce([]);
    prismaMock.chapter.findMany.mockResolvedValueOnce([
      { id: 'ep-1', chapter_number: 1 },
      { id: 'ep-2', chapter_number: 2 },
    ]);
    prismaMock.user_manga_state.findUnique.mockResolvedValueOnce(null);
    prismaMock.user_manga_state.upsert.mockResolvedValueOnce({});

    await trackerService.linkManga('user-1', 'anime-1', 'MYANIMELIST', '52991');

    expect(vi.mocked(axios.get).mock.calls[0][0]).toBe(
      'https://api.myanimelist.net/v2/anime/52991?fields=my_list_status',
    );
    expect(prismaMock.user_manga_state.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: { shelf_status: 'READING', score: 80, edited_at: null },
      }),
    );

    // Now push progress for the anime link (and confirm a manga-only link is skipped cleanly)
    prismaMock.tracker_link.findMany.mockResolvedValueOnce([
      {
        id: 'link-1',
        user_id: 'user-1',
        manga_id: 'anime-1',
        tracker: 'MYANIMELIST',
        tracker_media_id: '52991',
        sync_enabled: true,
      },
      {
        id: 'link-2',
        user_id: 'user-1',
        manga_id: 'anime-1',
        tracker: 'MANGAUPDATES',
        tracker_media_id: '999',
        sync_enabled: true,
      },
    ]);
    prismaMock.manga.findMany.mockResolvedValueOnce([{ id: 'anime-1', kind: 'anime' }]);
    prismaMock.chapter.findMany.mockResolvedValueOnce([
      { id: 'ep-1', chapter_number: 1 },
      { id: 'ep-2', chapter_number: 2 },
      { id: 'ep-3', chapter_number: 3 },
    ]);
    prismaMock.user_chapter_state.findMany.mockResolvedValueOnce([
      { chapter_id: 'ep-1', is_read: true },
      { chapter_id: 'ep-2', is_read: true },
      { chapter_id: 'ep-3', is_read: true },
    ]);
    prismaMock.tracker_account.findUnique.mockResolvedValueOnce({
      user_id: 'user-1',
      tracker: 'MYANIMELIST',
      access_token: encryptToken('mal-tok'),
      expires_at: null,
    });
    vi.mocked(axios.patch).mockReturnValueOnce(ok({}));
    prismaMock.tracker_link.update.mockResolvedValueOnce({});

    await trackerService.pushProgressIfLinked('user-1', 'anime-1');

    expect(vi.mocked(axios.patch)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(axios.patch).mock.calls[0][0]).toBe(
      'https://api.myanimelist.net/v2/anime/52991/my_list_status',
    );
    const body = vi.mocked(axios.patch).mock.calls[0][1] as URLSearchParams;
    expect(body.get('num_episodes_watched')).toBe('3');
  });
});

describe('chapterService.setEpisodePosition tracker auto-push', () => {
  function mockResolvedEpisode(manga_id = 'anime-1') {
    prismaMock.chapter.findUnique.mockResolvedValueOnce({
      id: 'ep-5',
      manga_id,
      chapter_number: 5,
      source: 'anime-source',
      manga_slug: 'frieren',
      source_chapter_key: 'ep-5',
      duration_sec: 1440,
    });
    prismaMock.chapter.update.mockResolvedValueOnce({});
    prismaMock.user_chapter_state.upsert.mockResolvedValueOnce({
      id: 'ucs-1',
      is_read: true,
      last_position_sec: 1350,
    });
  }

  it('pushes tracker progress when an authenticated user episode transitions to watched', async () => {
    const push = vi.spyOn(trackerService, 'pushProgressIfLinked').mockResolvedValue(undefined);
    mockResolvedEpisode('anime-1');
    prismaMock.user_chapter_state.findUnique.mockResolvedValueOnce({ is_read: false });

    await chapterService.setEpisodePosition(
      'frieren',
      'ep-5',
      1350,
      1440,
      { source: 'anime-source' },
      'user-1',
    );

    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('user-1', 'anime-1');
    push.mockRestore();
  });

  it('does not push again if the episode was already watched or before the 90% threshold', async () => {
    const push = vi.spyOn(trackerService, 'pushProgressIfLinked').mockResolvedValue(undefined);

    // Already watched
    mockResolvedEpisode('anime-1');
    prismaMock.user_chapter_state.findUnique.mockResolvedValueOnce({ is_read: true });
    await chapterService.setEpisodePosition(
      'frieren',
      'ep-5',
      1400,
      1440,
      { source: 'anime-source' },
      'user-1',
    );

    // Below 90% threshold
    mockResolvedEpisode('anime-1');
    await chapterService.setEpisodePosition(
      'frieren',
      'ep-5',
      600,
      1440,
      { source: 'anime-source' },
      'user-1',
    );

    expect(push).not.toHaveBeenCalled();
    push.mockRestore();
  });
});
