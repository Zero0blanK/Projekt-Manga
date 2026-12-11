import { describe, expect, it } from 'vitest';
import {
  goalProgress,
  historyYears,
  periodStart,
  readerKind,
  yearInManga,
} from '@/lib/reading-stats';

const at = (iso: string, title = 'Frieren', minutes = 10) => ({
  last_read: new Date(iso).toISOString(),
  time_read: minutes * 60_000,
  title,
  manga_slug: title.toLowerCase(),
  manga_id: title,
});

describe('reading goals', () => {
  // Wednesday 15 July 2026, local time.
  const now = new Date(2026, 6, 15, 12);

  it('starts weeks on Monday and months on the 1st', () => {
    expect(periodStart('Week', now)).toEqual(new Date(2026, 6, 13));
    expect(periodStart('Month', now)).toEqual(new Date(2026, 6, 1));
  });

  it('counts chapters read in the period against the goal', () => {
    const history = [
      at('2026-07-14T10:00:00'),
      at('2026-07-15T09:00:00'),
      at('2026-07-12T10:00:00'), // last week
    ];
    expect(goalProgress(history, { count: 4, period: 'Week' }, now)).toEqual({
      read: 2,
      goal: 4,
      fraction: 0.5,
      met: false,
    });
    expect(goalProgress(history, { count: 3, period: 'Month' }, now).met).toBe(true);
  });
});

describe('year in manga', () => {
  const history = [
    at('2026-01-03T10:00:00', 'Frieren', 30),
    at('2026-01-04T10:00:00', 'Frieren', 30),
    at('2026-01-05T10:00:00', 'Dandadan'),
    at('2026-01-05T20:00:00', 'Frieren'),
    at('2026-03-01T10:00:00', 'Dandadan'),
    at('2025-12-31T10:00:00', 'Old title'),
  ];

  it('sums the year and ranks titles and genres', () => {
    const genres: Record<string, string[]> = {
      Frieren: ['Fantasy'],
      Dandadan: ['Action', 'Fantasy'],
    };
    const stats = yearInManga(history, 2026, (entry) => genres[entry.manga_id ?? ''] ?? []);
    expect(stats).toMatchObject({
      chapters: 5,
      titles: 2,
      hours: 1.5,
      longestStreak: 3,
      busiestDay: { date: '2026-01-05', chapters: 2 },
      topTitles: [
        { title: 'Frieren', chapters: 3 },
        { title: 'Dandadan', chapters: 2 },
      ],
      topGenres: [
        { genre: 'Fantasy', chapters: 5 },
        { genre: 'Action', chapters: 2 },
      ],
    });
    expect(stats.months.slice(0, 3)).toEqual([4, 0, 1]);
  });

  it('picks the covers behind each highlight, most read first', () => {
    const genres: Record<string, string[]> = {
      Frieren: ['Fantasy'],
      Dandadan: ['Action', 'Fantasy'],
    };
    const { covers } = yearInManga(history, 2026, (entry) => genres[entry.manga_id ?? ''] ?? []);
    const names = (titles: Array<{ title: string }>) => titles.map((entry) => entry.title);
    expect(names(covers.all)).toEqual(['Frieren', 'Dandadan']);
    // 5 January: one chapter of each, so by name.
    expect(names(covers.busiestDay)).toEqual(['Dandadan', 'Frieren']);
    // January: three of Frieren, one of Dandadan.
    expect(names(covers.biggestMonth)).toEqual(['Frieren', 'Dandadan']);
    expect(names(covers.genres.Action)).toEqual(['Dandadan']);
    expect(names(covers.genres.Fantasy)).toEqual(['Frieren', 'Dandadan']);
    // Old title was read in 2025; both of 2026's titles were new that year.
    expect(names(covers.newTitles)).toEqual(['Frieren', 'Dandadan']);
    // One cover a day, for days with reading only.
    expect(Object.keys(covers.days)).toHaveLength(4);
    expect(covers.days['2026-01-03'].title).toBe('Frieren');
  });

  it('counts new titles, pages, sources and the hours of the day for the story', () => {
    const withSource = [
      ...history.map((entry) => ({ ...entry, source: 'flame', pages_read: 20 })),
      { ...at('2025-06-01T10:00:00', 'Frieren'), source: 'flame', pages_read: 20 },
    ];
    const stats = yearInManga(withSource, 2026);
    // Frieren was read in 2025 too; Dandadan is this year's only new title.
    expect(stats.newTitles).toBe(1);
    expect(stats.pages).toBe(100);
    expect(stats.topSources).toEqual([{ source: 'flame', chapters: 5 }]);
    expect(stats.hoursOfDay[10]).toBe(4);
    expect(stats.hoursOfDay[20]).toBe(1);
    expect(stats.readingDays).toBe(4);
  });

  it('names the kind of reader the year shows', () => {
    const base = {
      chapters: 100,
      titles: 10,
      readingDays: 50,
      busiestDay: { date: '2026-01-01', chapters: 5 },
      hoursOfDay: Array.from({ length: 24 }, (_, hour) => (hour === 14 ? 100 : 0)),
      topTitles: [{ title: 'A', chapters: 20, manga_slug: 'a' }],
      newTitles: 2,
    };
    const night = Array.from({ length: 24 }, (_, hour) =>
      hour === 23 ? 60 : hour === 14 ? 40 : 0,
    );
    expect(readerKind(base)).toBe('steady');
    expect(readerKind({ ...base, busiestDay: { date: '2026-01-01', chapters: 40 } })).toBe(
      'binger',
    );
    expect(readerKind({ ...base, hoursOfDay: night })).toBe('night-owl');
    expect(
      readerKind({ ...base, topTitles: [{ title: 'A', chapters: 60, manga_slug: 'a' }] }),
    ).toBe('devoted');
    expect(readerKind({ ...base, newTitles: 8 })).toBe('explorer');
    expect(readerKind({ ...base, chapters: 0 })).toBe('steady');
  });

  it('lists the years with reading and handles an empty one', () => {
    expect(historyYears(history)).toEqual([2026, 2025]);
    expect(yearInManga(history, 2020)).toMatchObject({
      chapters: 0,
      busiestDay: null,
      longestStreak: 0,
    });
  });
});
