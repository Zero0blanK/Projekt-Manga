import { describe, expect, it } from 'vitest';
import type { MangaChapterRecord } from '@projekt-manga/api-client';
import { formatPlaybackTime, pickEpisode, resumeAt, watchHref } from '@/lib/watch';
import { fromMangaListItem } from '@/lib/manga-data';

const episode = (id: string, n: number, is_read = false) =>
  ({ id, chapter_number: n, is_read }) as MangaChapterRecord;

describe('watch helpers', () => {
  it('opens the asked-for episode, else the first unwatched, else the first', () => {
    const list = [episode('a', 1, true), episode('b', 2), episode('c', 3)];
    expect(pickEpisode(list, 'c')?.id).toBe('c');
    expect(pickEpisode(list, 'missing')?.id).toBe('b');
    expect(pickEpisode(list, null)?.id).toBe('b');
    expect(pickEpisode([episode('a', 1, true)], null)?.id).toBe('a');
    expect(pickEpisode([], null)).toBeUndefined();
  });

  it('resumes mid-episode but starts over at the very start or in the credits', () => {
    expect(resumeAt(600, 1440)).toBe(600);
    expect(resumeAt(3, 1440)).toBe(0);
    expect(resumeAt(1425, 1440)).toBe(0);
    expect(resumeAt(600, null)).toBe(600);
    expect(resumeAt(undefined, 1440)).toBe(0);
  });

  it('formats positions and builds links', () => {
    expect(formatPlaybackTime(725)).toBe('12:05');
    expect(formatPlaybackTime(59.9)).toBe('0:59');
    expect(watchHref('m1')).toBe('/watch/m1');
    expect(watchHref('m1', 'ep 1')).toBe('/watch/m1?ep=ep%201');
  });

  it('reads a title’s kind from the library, treating absent as manga', () => {
    const base = {
      id: 'm1',
      slug: 's',
      title: 'T',
      author: '',
      source: 'src',
      thumbnail_url: '',
      in_library: true,
      chapter_count: 0,
      unread_count: 0,
      latest_chapter_date: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    expect(fromMangaListItem({ ...base, kind: 'anime' }).kind).toBe('anime');
    expect(fromMangaListItem(base).kind).toBe('manga');
  });
});
