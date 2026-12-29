import { describe, expect, it } from 'vitest';
import {
  GOAL_PRESETS_BY_PERIOD,
  MAX_GOAL_COUNT,
  clampGoalCount,
  goalInsights,
  goalPeriodPhrase,
  goalProgress,
  historyYears,
  periodEnd,
  periodStart,
  previousPeriodRange,
  readerKind,
  suggestedGoalCount,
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

  it('starts days at midnight, weeks on Monday, months on the 1st, and years on Jan 1', () => {
    expect(periodStart('Day', now)).toEqual(new Date(2026, 6, 15));
    expect(periodStart('Week', now)).toEqual(new Date(2026, 6, 13));
    expect(periodStart('Month', now)).toEqual(new Date(2026, 6, 1));
    expect(periodStart('Year', now)).toEqual(new Date(2026, 0, 1));

    expect(periodEnd('Day', now)).toEqual(new Date(2026, 6, 16));
    expect(periodEnd('Week', now)).toEqual(new Date(2026, 6, 20));
    expect(periodEnd('Month', now)).toEqual(new Date(2026, 7, 1));
    expect(periodEnd('Year', now)).toEqual(new Date(2027, 0, 1));
  });

  it('computes previous period bounds cleanly across boundaries', () => {
    expect(previousPeriodRange('Day', now)).toEqual({
      start: new Date(2026, 6, 14),
      end: new Date(2026, 6, 15),
    });
    expect(previousPeriodRange('Week', now)).toEqual({
      start: new Date(2026, 6, 6),
      end: new Date(2026, 6, 13),
    });
    expect(previousPeriodRange('Month', now)).toEqual({
      start: new Date(2026, 5, 1),
      end: new Date(2026, 6, 1),
    });
    expect(previousPeriodRange('Year', now)).toEqual({
      start: new Date(2025, 0, 1),
      end: new Date(2026, 0, 1),
    });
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
    expect(goalProgress(history, { count: 1, period: 'Day' }, now).met).toBe(true);
    expect(goalProgress(history, { count: 3, period: 'Year' }, now).met).toBe(true);
  });

  it('clamps invalid and extreme goal counts and exposes manga-scale presets well above 100', () => {
    expect(clampGoalCount(-5)).toBe(0);
    expect(clampGoalCount(Number.NaN)).toBe(0);
    expect(clampGoalCount(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampGoalCount(250.6)).toBe(251);
    expect(clampGoalCount(999_999)).toBe(MAX_GOAL_COUNT);

    expect(Math.max(...GOAL_PRESETS_BY_PERIOD.Week)).toBeGreaterThan(100);
    expect(Math.max(...GOAL_PRESETS_BY_PERIOD.Month)).toBeGreaterThanOrEqual(1000);
    expect(Math.max(...GOAL_PRESETS_BY_PERIOD.Year)).toBeGreaterThanOrEqual(5000);
    expect(goalPeriodPhrase('Day')).toBe('today');
    expect(goalPeriodPhrase('Year')).toBe('this year');
  });

  it('computes accurate daysElapsed, pace status, neededPerDay, and previousRead', () => {
    const monday = new Date(2026, 6, 13, 12);
    const onMonday = goalInsights([], { count: 70, period: 'Week' }, monday);
    expect(onMonday.daysTotal).toBe(7);
    expect(onMonday.daysElapsed).toBe(1);
    expect(onMonday.daysRemaining).toBe(6);
    expect(onMonday.neededPerDay).toBe(10);

    // Wednesday = day 3 of 7; 120 read of 210 goal (expected = 90 -> ahead by 30).
    const history = [
      ...Array.from({ length: 120 }, (_, i) =>
        at(`2026-07-14T${String(Math.floor(i / 10)).padStart(2, '0')}:00:00`),
      ),
      ...Array.from({ length: 80 }, (_, i) =>
        at(`2026-07-10T${String(Math.floor(i / 10)).padStart(2, '0')}:00:00`),
      ),
    ];
    const insights = goalInsights(history, { count: 210, period: 'Week' }, now);
    expect(insights.read).toBe(120);
    expect(insights.previousRead).toBe(80);
    expect(insights.daysElapsed).toBe(3);
    expect(insights.daysRemaining).toBe(4);
    expect(insights.remaining).toBe(90);
    expect(insights.neededPerDay).toBe(18); // 90 / 5 remaining days incl. today
    expect(insights.pacePerDay).toBe(40);
    expect(insights.paceStatus).toBe('ahead');
    expect(insights.paceDelta).toBe(30);

    expect(suggestedGoalCount(history, 'Week', now)).toBe(140); // ceil(120 * 1.1 / 10) * 10 = 140
    expect(suggestedGoalCount([], 'Month', now)).toBeNull();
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
