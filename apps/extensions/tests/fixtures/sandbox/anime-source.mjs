// A minimal anime extension, used by tests/anime.test.ts to drive the anime contract
// (`kind: 'anime'`, `fetchEpisodeStreams`) through the real sandbox.
export default {
  id: 'anime-fixture',
  name: 'Anime Fixture',
  lang: 'en',
  base_url: 'https://anime.invalid',
  isNSFW: false,
  kind: 'anime',

  async fetchManga() {
    return [
      { id: 'show', slug: 'show', title: 'Show', source: 'anime-fixture', thumbnail_url: '' },
    ];
  },
  async searchManga() {
    return [];
  },
  async fetchMangaDetails() {
    throw new Error('not needed');
  },
  async fetchChapters() {
    return [
      {
        id: 'ep-1',
        name: 'Episode 1',
        url: '/show/1',
        chapter_number: 1,
        last_page_read: 0,
        release_date: '',
        pages: [],
      },
    ];
  },
  async fetchEpisodeStreams(episodeId, slug, options) {
    const streams = [
      {
        url: `https://cdn.anime.invalid/${slug}/${episodeId}/master.m3u8`,
        type: 'hls',
        quality: options?.firstOnly ? 'first-only' : 'auto',
        headers: { Referer: 'https://anime.invalid/' },
      },
    ];
    return {
      streams,
      subtitles: [
        { url: `https://cdn.anime.invalid/${slug}/${episodeId}/en.vtt`, lang: 'en', format: 'vtt' },
      ],
    };
  },
  // Present only to prove the runner refuses it for an anime bundle.
  async fetchChapterPages() {
    return { items: [], total: 0 };
  },
  async getFilters() {
    return [];
  },
  async fetchMangaUpdates() {
    return [];
  },
};
