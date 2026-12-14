import { describe, expect, it } from 'vitest';
import type { RecentChapter, UpdateLogEntry } from '@projekt-manga/api-client';
import { groupChaptersByManga, newUnitHref, nextUnit } from '@/lib/notifications-store';
import { groupUpdateLog } from '@/lib/update-log';

const chapter = (number: number, is_read: boolean, kind = 'manga') =>
  ({
    id: `c${number}`,
    chapter_number: number,
    is_read,
    last_page_read: 0,
    fetched_at: '2026-12-11T00:00:00Z',
    manga: { id: 'm1', title: 'Ember Parade', kind },
  }) as unknown as RecentChapter;

describe('nextUnit', () => {
  it('goes on at the first unread new chapter, or the newest when all are read', () => {
    const [update] = groupChaptersByManga([
      chapter(12, false),
      chapter(10, true),
      chapter(11, false),
    ]);
    expect(nextUnit(update).chapter_number).toBe(11);
    const [read] = groupChaptersByManga([chapter(11, true), chapter(12, true)]);
    expect(nextUnit(read).chapter_number).toBe(12);
  });

  it('opens an episode in the player, not the reader', () => {
    const [update] = groupChaptersByManga([chapter(4, false, 'anime')]);
    expect(newUnitHref(update, nextUnit(update))).toMatch(/^\/watch\/m1/);
  });
});

describe('groupUpdateLog', () => {
  const entry = (id: string, source_id: string, manga_id: string | null, reason?: string) =>
    ({
      id,
      source_id,
      manga_id,
      kind: reason ? 'ERROR' : 'NEW_CHAPTER',
      message: id,
      detail: reason
        ? JSON.stringify({ v: 1, category: 'NOT_FOUND', reason, summary: reason })
        : 'Checked',
      created_at: `2026-12-1${id}T00:00:00Z`,
      manga: null,
    }) as UpdateLogEntry;

  it('folds repeats of a failure into one line and puts failing sources first', () => {
    const [failing, fine] = groupUpdateLog([
      entry('4', 'fine', 'a'),
      entry('3', 'down', 'x', 'HTTP 404'),
      entry('2', 'down', 'y', 'HTTP 404'),
      entry('1', 'down', 'x', 'HTTP 404'),
      entry('0', 'down', 'x'),
    ]);
    expect(failing.sourceId).toBe('down');
    expect(failing.problems).toHaveLength(1);
    expect(failing.problems[0].last).toBe('2026-12-13T00:00:00Z');
    expect(failing.problems[0].titles.map((t) => [t.key, t.times, t.latest.id])).toEqual([
      ['x', 2, '3'],
      ['y', 1, '2'],
    ]);
    expect(failing.found?.titles).toHaveLength(1);
    expect(fine.problems).toEqual([]);
  });
});
