import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  toAnimeFilterChanges,
  toAnimeMangaFilters,
  type AnimeEngineFilterDto,
} from '../src/services/animeEngine/filters.js';
import { createAnimeEngineSource } from '../src/services/animeEngine/source.js';
import { createTorrentSource } from '../src/services/torrent/source.js';

vi.mock('../src/services/torrent/indexer.js', () => ({
  fetchIndexerFeed: vi.fn(),
}));

import { fetchIndexerFeed } from '../src/services/torrent/indexer.js';

const mockFetchFeed = vi.mocked(fetchIndexerFeed);

describe('anime engine filter mapping', () => {
  const sampleFilters: AnimeEngineFilterDto[] = [
    { type: 'header', name: 'Ignored Header' },
    { type: 'select', name: 'Status', values: ['All', 'Airing', 'Completed'], default: 0 },
    { type: 'text', name: 'Studio', default: '' },
    { type: 'checkbox', name: 'Dub only', default: false },
    {
      type: 'sort',
      name: 'Order',
      values: ['Relevance', 'Newest'],
      default: { index: 0, ascending: false },
    },
    {
      type: 'group',
      name: 'Genres',
      filters: [
        { type: 'tristate', name: 'Action', default: 'IGNORE' },
        { type: 'tristate', name: 'Horror', default: 'IGNORE' },
      ],
    },
  ];

  it('maps Aniyomi filters into MangaFilter entries and builds minimal change payloads', () => {
    const mapped = toAnimeMangaFilters(sampleFilters);
    expect(mapped.map((f) => [f.value, f.type, f.label])).toEqual([
      ['f1', 'select', 'Status'],
      ['f2', 'input', 'Studio'],
      ['f3', 'checkbox', 'Dub only'],
      ['f4', 'select', 'Order'],
      ['f5', 'tri-state', 'Genres'],
    ]);

    const changes = toAnimeFilterChanges(sampleFilters, {
      f1: '2',
      f2: 'MAPPA',
      f3: ['0'],
      f4: '1:asc',
      f5: { include: ['0'], exclude: ['1'] },
    });
    expect(changes).toEqual([
      { position: 1, selectState: 2 },
      { position: 2, textState: 'MAPPA' },
      { position: 3, checkBoxState: true },
      { position: 4, sortState: { index: 1, ascending: true } },
      { position: 5, groupChange: { position: 0, triState: 'INCLUDE' } },
      { position: 5, groupChange: { position: 1, triState: 'EXCLUDE' } },
    ]);
  });

  it('exposes nested select, text, and sort controls inside a Group filter', () => {
    const grouped: AnimeEngineFilterDto[] = [
      {
        type: 'group',
        name: 'Advanced',
        filters: [
          { type: 'select', name: 'Season', values: ['All', 'Fall'], default: 0 },
          { type: 'text', name: 'Year', default: '' },
        ],
      },
    ];
    const mapped = toAnimeMangaFilters(grouped);
    expect(mapped.map((f) => [f.value, f.type, f.label])).toEqual([
      ['f0.0', 'select', 'Advanced · Season'],
      ['f0.1', 'input', 'Advanced · Year'],
    ]);
    expect(toAnimeFilterChanges(grouped, { 'f0.0': '1', 'f0.1': '2026' })).toEqual([
      { position: 0, groupChange: { position: 0, selectState: 1 } },
      { position: 0, groupChange: { position: 1, textState: '2026' } },
    ]);
  });

  describe('createAnimeEngineSource filter negotiation', () => {
    const engine = vi.fn();
    const jsonResp = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

    beforeEach(() => {
      process.env.ANIME_ENGINE_URL = 'http://127.0.0.1:48731';
      process.env.ANIME_ENGINE_TOKEN = 't'.repeat(48);
      engine.mockReset();
      vi.stubGlobal('fetch', engine);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      delete process.env.ANIME_ENGINE_URL;
      delete process.env.ANIME_ENGINE_TOKEN;
    });

    it('gracefully disables filters when engine v0.1.0 answers 404 on /filters', async () => {
      engine.mockResolvedValueOnce(jsonResp({ error: 'Not found' }, 404));
      const src = createAnimeEngineSource({
        id: '100',
        name: 'KickAssAnime',
        lang: 'en',
        baseUrl: 'https://kaa.lt',
        supportsLatest: true,
        pkg: 'eu.kanade.tachiyomi.animeextension.en.kickassanime',
        nsfw: false,
      });

      const caps = await src.getCapabilities!();
      expect(caps.filters).toBe(false);
      expect(await src.getFilters()).toEqual([]);
      // Cached 404 should not trigger a second HTTP request.
      expect(engine).toHaveBeenCalledTimes(1);
    });

    it('exposes filters and posts filter changes when engine supports /filters', async () => {
      engine
        .mockResolvedValueOnce(jsonResp(sampleFilters, 200))
        .mockResolvedValueOnce(
          jsonResp({ animes: [{ url: '/a/1', title: 'Filtered Show' }], hasNextPage: false }),
        );
      const src = createAnimeEngineSource({
        id: '200',
        name: 'ModernSource',
        lang: 'en',
        baseUrl: 'https://example.test',
        supportsLatest: true,
        pkg: 'eu.kanade.tachiyomi.animeextension.en.modern',
        nsfw: false,
      });

      const caps = await src.getCapabilities!();
      expect(caps.filters).toBe(true);
      const page = await src.searchMangaPage!('mashle', undefined, { f1: '1' });
      expect(page.items[0].title).toBe('Filtered Show');

      const [url, init] = engine.mock.calls[1] as [string, RequestInit];
      expect(url).toBe('http://127.0.0.1:48731/sources/200/search?page=1');
      expect(init.method).toBe('POST');
      expect(JSON.parse(String(init.body))).toEqual({
        query: 'mashle',
        filters: [{ position: 1, selectState: 1 }],
      });
    });
  });
});

describe('torrent anime source filters', () => {
  beforeEach(() => {
    mockFetchFeed.mockReset();
  });

  it('filters by resolution and release group and sorts by seeders/title', async () => {
    mockFetchFeed.mockResolvedValue([
      {
        title: '[SubsPlease] Zeta Show - 01 (1080p) [1234ABCD].mkv',
        link: 'https://nyaa.si/view/1',
        magnet: 'magnet:?xt=urn:btih:1111111111111111111111111111111111111111',
        torrentUrl: null,
        infoHash: '1111111111111111111111111111111111111111',
        pubDate: '2026-01-02T00:00:00Z',
        sizeBytes: 1_000_000,
        seeders: 10,
        peers: 2,
      },
      {
        title: '[Erai-raws] Alpha Show - 01 [720p].mkv',
        link: 'https://nyaa.si/view/2',
        magnet: 'magnet:?xt=urn:btih:2222222222222222222222222222222222222222',
        torrentUrl: null,
        infoHash: '2222222222222222222222222222222222222222',
        pubDate: '2026-01-01T00:00:00Z',
        sizeBytes: 800_000,
        seeders: 250,
        peers: 20,
      },
    ]);

    const source = createTorrentSource(
      {
        id: 'nyaa',
        name: 'Nyaa',
        url: 'https://nyaa.si/?page=rss',
        format: 'rss',
        kind: 'anime',
        lang: 'en',
        isNSFW: false,
        apiKey: null,
      },
      {
        getTorrServerConnection: () => null,
        getAllowLocalIndexers: () => false,
      },
    );

    const caps = await source.getCapabilities!();
    expect(caps.filters).toBe(true);
    const defs = await source.getFilters();
    expect(defs.map((f) => f.value)).toEqual(['sortBy', 'resolution', 'group']);

    const by1080 = await source.fetchMangaPage!('latest', undefined, { resolution: '1080p' });
    expect(by1080.items.map((i) => i.title)).toEqual(['Zeta Show']);

    const byGroup = await source.fetchMangaPage!('latest', undefined, { group: 'erai' });
    expect(byGroup.items.map((i) => i.title)).toEqual(['Alpha Show']);

    const bySeeders = await source.fetchMangaPage!('latest', undefined, { sortBy: 'seeders' });
    expect(bySeeders.items.map((i) => i.title)).toEqual(['Alpha Show', 'Zeta Show']);

    const byTitle = await source.fetchMangaPage!('latest', undefined, { sortBy: 'title' });
    expect(byTitle.items.map((i) => i.title)).toEqual(['Alpha Show', 'Zeta Show']);
  });
});
