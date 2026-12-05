import { describe, expect, it } from 'vitest';
import { historyResumeHref, historyTitleHref } from '@/lib/history-navigation';

const sourceRead = {
  source: 'source-a',
  manga_slug: 'a title/with spaces',
  // A row id of this device's, which the source reader cannot resolve; the source's key
  // is what it resumes by.
  chapter_id: 'row-12',
  source_chapter_key: 'chapter/12',
  chapter_number: 0,
  last_page_read: 7,
};

describe('history navigation', () => {
  it('resumes a non-library read by chapter identity and page, not Chapter 0', () => {
    expect(historyResumeHref(sourceRead)).toBe(
      '/discover/preview/source-a/a%20title%2Fwith%20spaces/read?chapterId=chapter%2F12&page=7',
    );
    expect(historyTitleHref(sourceRead)).toBe(
      '/discover/preview/source-a/a%20title%2Fwith%20spaces',
    );
  });

  it('keeps a library title on the library reader', () => {
    const read = { ...sourceRead, manga_id: 'manga-1', chapter_number: 12 };
    // The library reader is addressed by row id.
    expect(historyResumeHref(read)).toBe('/reader/manga-1?ch=12&chapterId=row-12&page=7');
    expect(historyTitleHref(read)).toBe('/manga/manga-1');
  });

  it('uses the source-native ID when it differs from the catalog slug', () => {
    const read = { ...sourceRead, source_manga_id: 'native/id-42' };
    expect(historyResumeHref(read)).toBe(
      '/discover/preview/source-a/native%2Fid-42/read?chapterId=chapter%2F12&page=7',
    );
  });

  it('uses the source reader for a shadow manga row outside the library', () => {
    const read = { ...sourceRead, manga_id: 'shadow-1', in_library: false };
    expect(historyResumeHref(read)).toBe(
      '/discover/preview/source-a/a%20title%2Fwith%20spaces/read?chapterId=chapter%2F12&page=7',
    );
    expect(historyTitleHref(read)).toBe('/discover/preview/source-a/a%20title%2Fwith%20spaces');
  });

  it('falls back to the source reader when legacy history has no chapter metadata', () => {
    expect(
      historyResumeHref({
        ...sourceRead,
        chapter_id: undefined,
        source_chapter_key: undefined,
        chapter_number: undefined,
      }),
    ).toBe('/discover/preview/source-a/a%20title%2Fwith%20spaces/read');
  });

  it('routes anime history entries to /watch and the anime preview or page', () => {
    const libraryAnime = {
      ...sourceRead,
      kind: 'anime' as const,
      source: 'aniyomi-1',
      manga_id: 'anime-1',
      in_library: true,
      chapter_id: 'ep-row-4',
      source_chapter_key: 'ep-key-4',
      chapter_number: 4,
    };
    expect(historyTitleHref(libraryAnime)).toBe('/anime/anime-1');
    expect(historyResumeHref(libraryAnime)).toBe('/watch/anime-1?ep=ep-row-4');

    const shadowAnime = {
      ...libraryAnime,
      in_library: false,
      chapter_id: undefined,
    };
    expect(historyTitleHref(shadowAnime)).toBe(
      '/anime/discover/aniyomi-1/a%20title%2Fwith%20spaces',
    );
    expect(historyResumeHref(shadowAnime)).toBe('/watch/anime-1?key=ep-key-4');
  });
});
