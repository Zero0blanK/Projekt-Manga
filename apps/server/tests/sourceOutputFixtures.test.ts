import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  sourceChapterPagesSchema,
  sourceEpisodeStreamsSchema,
  sourceMangaDetailsSchema,
  sourceMangaFilterListSchema,
  sourceMangaListSchema,
} from '@projekt-manga/schemas';

const fixtures = JSON.parse(
  readFileSync(resolve(import.meta.dirname, 'fixtures/source-output.json'), 'utf8'),
) as Record<string, unknown>;

describe('source output compatibility fixtures', () => {
  it('accepts a representative search result and image URL', () => {
    const results = sourceMangaListSchema.parse(fixtures.search);

    expect(results[0]).toMatchObject({
      id: 'fixture-manga-001',
      title: 'Fixture Manga',
      thumbnail_url: expect.stringMatching(/^https:\/\//),
    });
  });

  it('accepts manga details and preserves source chapter ordering', () => {
    const details = sourceMangaDetailsSchema.parse(fixtures.details);

    expect(details.chapters.map((chapter) => chapter.chapter_number)).toEqual([2, 1]);
  });

  it('keeps a reported series url and drops a malformed one without rejecting the title', () => {
    const base = fixtures.details as Record<string, unknown>;

    expect(sourceMangaDetailsSchema.parse({ ...base, url: 'https://example.org/m/1' }).url).toBe(
      'https://example.org/m/1',
    );
    expect(sourceMangaDetailsSchema.parse({ ...base, url: 42 }).url).toBeUndefined();
    expect(sourceMangaDetailsSchema.parse(base).url).toBeUndefined();
  });

  it('normalizes numeric page indexes and derives a missing total', () => {
    const pages = sourceChapterPagesSchema.parse(fixtures.pages);

    expect(pages.items.map((page) => page.index)).toEqual([1, 2]);
    expect(pages.items.every((page) => page.image_url?.startsWith('https://'))).toBe(true);
    expect(pages.total).toBe(2);
  });

  it('accepts the supported filter types and options', () => {
    const filters = sourceMangaFilterListSchema.parse(fixtures.filters);

    expect(filters.map((filter) => filter.type)).toEqual(['select', 'tri-state']);
  });

  it('accepts episode streams and drops only what it can lose', () => {
    const parsed = sourceEpisodeStreamsSchema.parse({
      streams: [{ url: 'https://cdn.example/ep1.m3u8', type: 'hls', quality: 7, headers: 'x' }],
      subtitles: 'not a list',
    });

    expect(parsed.streams[0]).toEqual({ url: 'https://cdn.example/ep1.m3u8', type: 'hls' });
    expect(parsed.subtitles).toBeUndefined();
  });

  it('refuses episode streams the media proxy must not fetch', () => {
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'ftp://cdn.example/a.mp4']) {
      expect(
        sourceEpisodeStreamsSchema.safeParse({ streams: [{ url, type: 'mp4' }] }).success,
      ).toBe(false);
    }
    expect(sourceEpisodeStreamsSchema.safeParse({ streams: [] }).success).toBe(false);
  });
});
