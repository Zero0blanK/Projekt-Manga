import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { AnimeSource, ContentKind, MangaSource } from '@projekt-manga/types';
import { spawnSandboxedSource } from '../dist/sandbox/index.js';

const spawn = (fixture: string, kind?: ContentKind) =>
  spawnSandboxedSource(
    {
      id: 'anime-fixture',
      name: 'Anime Fixture',
      lang: 'en',
      base_url: 'https://anime.invalid',
      isNSFW: false,
      kind,
    },
    {
      bundlePath: fileURLToPath(new URL(`./fixtures/sandbox/${fixture}`, import.meta.url)),
      allowedNetHosts: [],
      timeoutMs: 15000,
    },
  );

const failure = (call: Promise<unknown>) =>
  call.then(
    () => null,
    (error: unknown) => String((error as Error).message),
  );

describe('anime sources through the sandbox', () => {
  it('offers only the episode-stream method for an anime source, and it answers', async () => {
    const source = spawn('anime-source.mjs', 'anime');
    try {
      expect(source.kind).toBe('anime');
      expect('fetchChapterPages' in source).toBe(false);
      const streams = await (source as AnimeSource).fetchEpisodeStreams('ep-1', 'show');
      expect(streams.streams[0]).toMatchObject({ type: 'hls', quality: 'auto' });
      expect(streams.streams[0].url).toBe('https://cdn.anime.invalid/show/ep-1/master.m3u8');
      expect(streams.subtitles?.[0].lang).toBe('en');
      const firstOnlyStreams = await (source as AnimeSource).fetchEpisodeStreams('ep-1', 'show', {
        firstOnly: true,
      });
      expect(firstOnlyStreams.streams[0].quality).toBe('first-only');
      expect((await source.fetchChapters('show'))[0].chapter_number).toBe(1);
    } finally {
      source.dispose();
    }
  });

  it('defaults to a manga proxy when no kind is declared', () => {
    const source = spawn('url-keys-source.mjs');
    try {
      expect(source.kind).toBe('manga');
      expect('fetchEpisodeStreams' in source).toBe(false);
    } finally {
      source.dispose();
    }
  });

  it('refuses pages from an anime bundle installed as manga', async () => {
    const source = spawn('anime-source.mjs', 'manga');
    try {
      expect(await failure((source as MangaSource).fetchChapterPages('ep-1', 'show'))).toContain(
        'anime source does not implement fetchChapterPages',
      );
    } finally {
      source.dispose();
    }
  });

  it('refuses streams from a manga bundle installed as anime', async () => {
    const source = spawn('url-keys-source.mjs', 'anime');
    try {
      expect(await failure((source as AnimeSource).fetchEpisodeStreams('x', 'y'))).toContain(
        'manga source does not implement fetchEpisodeStreams',
      );
    } finally {
      source.dispose();
    }
  });
});
