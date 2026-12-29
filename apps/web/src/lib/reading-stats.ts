/**
 * Reading goals and the yearly "year in manga", computed in the browser from reading
 * history: one entry per chapter, stamped with when it was last read and how long it was
 * read for. Nothing here leaves the device.
 */
import type { HistoryEntry } from '@projekt-manga/api-client';

export const READING_GOAL_COUNT = 'readingGoalCount';
export const READING_GOAL_PERIOD = 'readingGoalPeriod';
export const GOAL_PERIODS = ['Day', 'Week', 'Month', 'Year'] as const;
export type GoalPeriod = (typeof GOAL_PERIODS)[number];
export const MAX_GOAL_COUNT = 50_000;
export const GOAL_COUNTS = [
  0, 10, 25, 50, 100, 150, 200, 300, 500, 750, 1000, 2000, 3000, 5000,
] as const;

export const GOAL_PRESETS_BY_PERIOD: Record<GoalPeriod, readonly number[]> = {
  Day: [10, 20, 35, 50, 75, 100, 150],
  Week: [25, 50, 100, 150, 250, 400, 600],
  Month: [100, 200, 350, 500, 750, 1000, 1500],
  Year: [500, 1000, 2000, 3000, 5000, 7500, 10000],
};

export const GOAL_STEP_BY_PERIOD: Record<GoalPeriod, number> = {
  Day: 5,
  Week: 10,
  Month: 25,
  Year: 100,
};

export const DEFAULT_GOAL_BY_PERIOD: Record<GoalPeriod, number> = {
  Day: 20,
  Week: 100,
  Month: 350,
  Year: 2000,
};

export function clampGoalCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MAX_GOAL_COUNT, Math.round(value));
}

export function goalPeriodPhrase(period: GoalPeriod): string {
  switch (period) {
    case 'Day':
      return 'today';
    case 'Week':
      return 'this week';
    case 'Month':
      return 'this month';
    case 'Year':
      return 'this year';
  }
}

export function previousPeriodLabel(period: GoalPeriod): string {
  switch (period) {
    case 'Day':
      return 'Yesterday';
    case 'Week':
      return 'Last week';
    case 'Month':
      return 'Last month';
    case 'Year':
      return 'Last year';
  }
}

type Entry = Pick<HistoryEntry, 'last_read' | 'time_read' | 'title' | 'manga_id' | 'manga_slug'> &
  Partial<Pick<HistoryEntry, 'source' | 'thumbnail_url' | 'pages_read' | 'chapter_number'>>;

const dayKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

/** The start of the current goal period, local time: midnight for days, Monday for weeks, 1st for months, Jan 1 for years. */
export function periodStart(period: GoalPeriod, now = new Date()): Date {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (period === 'Day') return start;
  if (period === 'Year') {
    start.setMonth(0, 1);
    return start;
  }
  if (period === 'Month') {
    start.setDate(1);
    return start;
  }
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  return start;
}

/** The exclusive end of the current goal period, local time. */
export function periodEnd(period: GoalPeriod, now = new Date()): Date {
  const end = periodStart(period, now);
  if (period === 'Day') end.setDate(end.getDate() + 1);
  else if (period === 'Week') end.setDate(end.getDate() + 7);
  else if (period === 'Month') end.setMonth(end.getMonth() + 1, 1);
  else end.setFullYear(end.getFullYear() + 1, 0, 1);
  return end;
}

/** Start (inclusive) and end (exclusive) of the immediately preceding period, local time. */
export function previousPeriodRange(
  period: GoalPeriod,
  now = new Date(),
): { start: Date; end: Date } {
  const end = periodStart(period, now);
  const start = new Date(end);
  if (period === 'Day') start.setDate(start.getDate() - 1);
  else if (period === 'Week') start.setDate(start.getDate() - 7);
  else if (period === 'Month') start.setMonth(start.getMonth() - 1, 1);
  else start.setFullYear(start.getFullYear() - 1, 0, 1);
  return { start, end };
}

function countInRange(
  history: readonly Entry[],
  startMs: number,
  endMs: number,
  inclusiveEnd: boolean,
): number {
  let count = 0;
  for (const entry of history) {
    const at = Date.parse(entry.last_read);
    if (!Number.isFinite(at) || at < startMs) continue;
    if (inclusiveEnd ? at <= endMs : at < endMs) count++;
  }
  return count;
}

/** Chapters read since the period began, against the goal. */
export function goalProgress(
  history: readonly Entry[],
  goal: { count: number; period: GoalPeriod },
  now = new Date(),
) {
  const since = periodStart(goal.period, now).getTime();
  const read = countInRange(history, since, now.getTime(), true);
  return {
    read,
    goal: goal.count,
    fraction: goal.count > 0 ? Math.min(1, read / goal.count) : 0,
    met: goal.count > 0 && read >= goal.count,
  };
}

export type GoalPaceStatus = 'idle' | 'reached' | 'ahead' | 'on-track' | 'behind';

export interface GoalInsights {
  read: number;
  goal: number;
  fraction: number;
  met: boolean;
  remaining: number;
  overBy: number;
  previousRead: number;
  daysTotal: number;
  daysElapsed: number;
  daysRemaining: number;
  hoursRemaining: number;
  pacePerDay: number;
  neededPerDay: number;
  expectedByNow: number;
  paceDelta: number;
  paceStatus: GoalPaceStatus;
}

const MS_PER_DAY = 86_400_000;

/** Calendar days between two local midnight dates (DST-safe). */
function calendarDaysBetween(start: Date, end: Date): number {
  const utcStart = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  const utcEnd = Date.UTC(end.getFullYear(), end.getMonth(), end.getDate());
  return Math.max(1, Math.round((utcEnd - utcStart) / MS_PER_DAY));
}

/** Full reading-goal telemetry: progress, remaining work, pace vs schedule, and previous period count. */
export function goalInsights(
  history: readonly Entry[],
  goal: { count: number; period: GoalPeriod },
  now = new Date(),
): GoalInsights {
  const base = goalProgress(history, goal, now);
  const start = periodStart(goal.period, now);
  const end = periodEnd(goal.period, now);
  const prev = previousPeriodRange(goal.period, now);
  const previousRead = countInRange(history, prev.start.getTime(), prev.end.getTime(), false);

  const todayMidnight = new Date(now);
  todayMidnight.setHours(0, 0, 0, 0);
  const daysTotal = calendarDaysBetween(start, end);
  const utcStart = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  const utcToday = Date.UTC(
    todayMidnight.getFullYear(),
    todayMidnight.getMonth(),
    todayMidnight.getDate(),
  );
  const daysElapsed = Math.min(
    daysTotal,
    Math.max(1, Math.round((utcToday - utcStart) / MS_PER_DAY) + 1),
  );
  const daysRemaining = Math.max(0, daysTotal - daysElapsed);
  const hoursRemaining = Math.max(1, Math.ceil((end.getTime() - now.getTime()) / 3_600_000));

  const remaining = Math.max(0, goal.count - base.read);
  const overBy = Math.max(0, base.read - goal.count);
  const pacePerDay = Math.round((base.read / daysElapsed) * 10) / 10;
  const remainingWindowDays = Math.max(1, daysTotal - daysElapsed + 1);
  const neededPerDay = remaining > 0 ? Math.ceil(remaining / remainingWindowDays) : 0;

  // For multi-day periods, compare against elapsed fraction of the period; for Day, compare against elapsed hours.
  const elapsedFraction =
    goal.period === 'Day'
      ? Math.min(
          1,
          Math.max(
            0.05,
            (now.getTime() - start.getTime()) / Math.max(1, end.getTime() - start.getTime()),
          ),
        )
      : daysElapsed / daysTotal;
  const expectedByNow = goal.count > 0 ? Math.round(goal.count * elapsedFraction) : 0;
  const paceDelta = base.read - expectedByNow;

  let paceStatus: GoalPaceStatus;
  if (goal.count <= 0) paceStatus = 'idle';
  else if (base.met) paceStatus = 'reached';
  else if (paceDelta > 0) paceStatus = 'ahead';
  else if (paceDelta === 0) paceStatus = 'on-track';
  else paceStatus = 'behind';

  return {
    ...base,
    remaining,
    overBy,
    previousRead,
    daysTotal,
    daysElapsed,
    daysRemaining,
    hoursRemaining,
    pacePerDay,
    neededPerDay,
    expectedByNow,
    paceDelta,
    paceStatus,
  };
}

/** Suggests a realistic next goal from recent history in this period (slightly stretched, snapped to period step). */
export function suggestedGoalCount(
  history: readonly Entry[],
  period: GoalPeriod,
  now = new Date(),
): number | null {
  const start = periodStart(period, now);
  const prev = previousPeriodRange(period, now);
  const currentRead = countInRange(history, start.getTime(), now.getTime(), true);
  const prevRead = countInRange(history, prev.start.getTime(), prev.end.getTime(), false);
  const baseline = Math.max(currentRead, prevRead);
  if (baseline <= 0) return null;
  const step = GOAL_STEP_BY_PERIOD[period];
  const stretched = Math.ceil((baseline * 1.1) / step) * step;
  return clampGoalCount(Math.max(step, stretched));
}

/** The years history has entries in, newest first. */
export function historyYears(history: readonly Entry[]): number[] {
  const years = new Set<number>();
  for (const entry of history) {
    const at = new Date(entry.last_read);
    if (!Number.isNaN(at.getTime())) years.add(at.getFullYear());
  }
  return [...years].sort((a, b) => b - a);
}

/** The longest run of consecutive days with reading, among `days` (day keys). */
function longestStreak(days: ReadonlySet<string>): number {
  let best = 0;
  for (const key of days) {
    const date = new Date(`${key}T00:00:00`);
    const previous = new Date(date);
    previous.setDate(previous.getDate() - 1);
    if (days.has(dayKey(previous))) continue; // not the start of a run
    let length = 1;
    const cursor = new Date(date);
    for (;;) {
      cursor.setDate(cursor.getDate() + 1);
      if (!days.has(dayKey(cursor))) break;
      length++;
    }
    best = Math.max(best, length);
  }
  return best;
}

/** What kind of reader the year shows, from how and when the chapters were read. */
export type ReaderKind = 'binger' | 'night-owl' | 'early-bird' | 'devoted' | 'explorer' | 'steady';

export interface YearTitle {
  title: string;
  chapters: number;
  /** For the cover (lib/history-thumbnail.ts): the first entry that had one. */
  thumbnail_url?: string;
  source?: string;
  manga_id?: string;
  manga_slug: string;
}

export interface YearInManga {
  year: number;
  /** Set when the recap covers one month (0 = January) rather than the year. */
  month: number | null;
  /** Chapters per day of the month, the 1st first; empty for a whole year. */
  days: number[];
  /** What was read on each day with reading (day key `YYYY-MM-DD`), earliest first. */
  daily: Record<string, YearRead[]>;
  chapters: number;
  titles: number;
  /** Pages turned, where the reader counted them. */
  pages: number;
  /** Reading time, from what the reader measured. */
  hours: number;
  longestStreak: number;
  /** Days with any reading. */
  readingDays: number;
  busiestDay: { date: string; chapters: number } | null;
  /** Chapters per month, January first. */
  months: number[];
  /** Chapters by the hour they were read, local time, midnight first. */
  hoursOfDay: number[];
  topTitles: YearTitle[];
  topGenres: Array<{ genre: string; chapters: number }>;
  topSources: Array<{ source: string; chapters: number }>;
  /** Titles first read this year, of all the year's titles. */
  newTitles: number;
  kind: ReaderKind;
  /** The covers to show with each highlight: the most-read titles behind it, most first. */
  covers: YearCovers;
}

/** One chapter read, for the reading calendar's day details. */
export interface YearRead {
  title: string;
  chapter?: number;
  /** When it was read, ISO. */
  at: string;
}

export interface YearCovers {
  /** The year's titles. */
  all: YearTitle[];
  busiestDay: YearTitle[];
  /** The most-read title of each day with reading, by day key. */
  days: Record<string, YearTitle>;
  biggestMonth: YearTitle[];
  /** By genre and by source, for the top ones. */
  genres: Record<string, YearTitle[]>;
  sources: Record<string, YearTitle[]>;
  newTitles: YearTitle[];
}

const COVERS_PER_HIGHLIGHT = 6;
const COVERS_IN_ALL = 12;

/**
 * The one reader kind the year fits best, checked in this order: a big binge stands out
 * most, then the hours kept, then how the reading spread across titles.
 */
export function readerKind(
  stats: Pick<
    YearInManga,
    'chapters' | 'titles' | 'readingDays' | 'busiestDay' | 'hoursOfDay' | 'topTitles' | 'newTitles'
  >,
): ReaderKind {
  if (stats.chapters === 0) return 'steady';
  const share = (from: number, to: number) => {
    let sum = 0;
    for (let hour = from; hour !== to; hour = (hour + 1) % 24) sum += stats.hoursOfDay[hour];
    return sum / stats.chapters;
  };
  const perDay = stats.chapters / Math.max(1, stats.readingDays);
  if ((stats.busiestDay?.chapters ?? 0) >= 30 || (perDay >= 10 && stats.chapters >= 50))
    return 'binger';
  if (share(22, 5) >= 0.4) return 'night-owl';
  if (share(5, 9) >= 0.3) return 'early-bird';
  if (stats.titles > 1 && (stats.topTitles[0]?.chapters ?? 0) / stats.chapters >= 0.5)
    return 'devoted';
  if (stats.titles >= 10 && stats.newTitles / stats.titles >= 0.6) return 'explorer';
  return 'steady';
}

/**
 * One year of reading. `genresOf` names a title's genres (from the library), keyed by
 * manga id or slug, for the genre ranking; titles outside the library count without one.
 * The whole history, not only the year's, says which titles were new this year.
 */
export function yearInManga(
  history: readonly Entry[],
  year: number,
  genresOf: (entry: Entry) => readonly string[] = () => [],
  /** Narrows the recap to one month of the year (0 = January). */
  month: number | null = null,
): YearInManga {
  // A title is new in the period it was first read in: the year, or the month of it.
  const periodOf = (at: Date) =>
    month === null ? at.getFullYear() : at.getFullYear() * 12 + at.getMonth();
  const period = month === null ? year : year * 12 + month;
  const titleOf = (entry: Entry) => entry.title?.trim() || entry.manga_slug;
  const firstYear = new Map<string, number>();
  for (const entry of history) {
    const at = periodOf(new Date(entry.last_read));
    const title = titleOf(entry);
    if (!(firstYear.get(title)! <= at)) firstYear.set(title, at);
  }
  const entries = history.filter((entry) => {
    const at = new Date(entry.last_read);
    return at.getFullYear() === year && (month === null || at.getMonth() === month);
  });
  const days = Array.from(
    { length: month === null ? 0 : new Date(year, month + 1, 0).getDate() },
    () => 0,
  );
  const months = Array.from({ length: 12 }, () => 0);
  const hoursOfDay = Array.from({ length: 24 }, () => 0);
  const perDay = new Map<string, number>();
  const daily: Record<string, YearRead[]> = {};
  const perTitle = new Map<string, YearTitle>();
  const perGenre = new Map<string, number>();
  const perSource = new Map<string, number>();
  // Chapters of each title within a day, month, genre or source: which covers go with it.
  const titlesIn = new Map<string, Map<string, number>>();
  const countIn = (group: string, title: string) => {
    const counts = titlesIn.get(group) ?? new Map<string, number>();
    counts.set(title, (counts.get(title) ?? 0) + 1);
    titlesIn.set(group, counts);
  };
  let ms = 0;
  let pages = 0;
  for (const entry of entries) {
    const at = new Date(entry.last_read);
    months[at.getMonth()]++;
    if (month !== null) days[at.getDate() - 1]++;
    hoursOfDay[at.getHours()]++;
    const key = dayKey(at);
    perDay.set(key, (perDay.get(key) ?? 0) + 1);
    const title = titleOf(entry);
    (daily[key] ??= []).push({ title, chapter: entry.chapter_number, at: entry.last_read });
    const row = perTitle.get(title) ?? { title, chapters: 0, manga_slug: entry.manga_slug };
    row.chapters++;
    if (!row.thumbnail_url && entry.thumbnail_url) {
      row.thumbnail_url = entry.thumbnail_url;
      row.source = entry.source;
      row.manga_id = entry.manga_id;
      row.manga_slug = entry.manga_slug;
    }
    perTitle.set(title, row);
    countIn(`day:${key}`, title);
    countIn(`month:${at.getMonth()}`, title);
    for (const genre of genresOf(entry)) {
      perGenre.set(genre, (perGenre.get(genre) ?? 0) + 1);
      countIn(`genre:${genre}`, title);
    }
    if (entry.source) {
      perSource.set(entry.source, (perSource.get(entry.source) ?? 0) + 1);
      countIn(`source:${entry.source}`, title);
    }
    ms += Math.max(0, entry.time_read ?? 0);
    pages += Math.max(0, entry.pages_read ?? 0);
  }
  const busiest = [...perDay].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  const rank = (map: Map<string, number>) =>
    [...map].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5);
  const coversOf = (counts: Map<string, number> | undefined, limit = COVERS_PER_HIGHLIGHT) =>
    [...(counts ?? [])]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([title]) => perTitle.get(title)!);
  const topGenres = rank(perGenre);
  const topSources = rank(perSource);
  const biggestMonth = months.indexOf(Math.max(...months));
  const titleCounts = new Map([...perTitle].map(([title, row]) => [title, row.chapters]));
  const covers: YearCovers = {
    all: coversOf(titleCounts, COVERS_IN_ALL),
    busiestDay: busiest ? coversOf(titlesIn.get(`day:${busiest[0]}`)) : [],
    days: Object.fromEntries(
      [...perDay.keys()].map((key) => [key, coversOf(titlesIn.get(`day:${key}`), 1)[0]]),
    ),
    biggestMonth: coversOf(titlesIn.get(`month:${biggestMonth}`)),
    genres: Object.fromEntries(
      topGenres.map(([genre]) => [genre, coversOf(titlesIn.get(`genre:${genre}`))]),
    ),
    sources: Object.fromEntries(
      topSources.map(([source]) => [source, coversOf(titlesIn.get(`source:${source}`))]),
    ),
    newTitles: coversOf(
      new Map([...titleCounts].filter(([title]) => firstYear.get(title) === period)),
    ),
  };
  const stats = {
    year,
    month,
    days,
    daily: Object.fromEntries(
      Object.entries(daily).map(([key, reads]) => [
        key,
        reads.sort((a, b) => a.at.localeCompare(b.at)),
      ]),
    ),
    chapters: entries.length,
    titles: perTitle.size,
    pages,
    hours: Math.round((ms / 3_600_000) * 10) / 10,
    longestStreak: longestStreak(new Set(perDay.keys())),
    readingDays: perDay.size,
    busiestDay: busiest ? { date: busiest[0], chapters: busiest[1] } : null,
    months,
    hoursOfDay,
    topTitles: [...perTitle.values()]
      .sort((a, b) => b.chapters - a.chapters || a.title.localeCompare(b.title))
      .slice(0, 5),
    topGenres: topGenres.map(([genre, chapters]) => ({ genre, chapters })),
    topSources: topSources.map(([source, chapters]) => ({ source, chapters })),
    newTitles: [...perTitle.keys()].filter((title) => firstYear.get(title) === period).length,
  };
  return { ...stats, kind: readerKind(stats), covers };
}
