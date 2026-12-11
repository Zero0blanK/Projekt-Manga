'use client';

/**
 * The year in manga, or a month of it, as a story laid out like manga pages: full-screen
 * slides, one finding each, with slanted panels of covers or a drawing of the number beside
 * the words. They move on by themselves (tap or arrow keys to skip, hold to pause) and end
 * on a summary to save.
 *
 * Its colours are fixed rather than the theme's, like the saved picture: the app icon's
 * navy and cyan, and paper. Every pairing is well above 4.5:1.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Image from 'next/image';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { ChevronLeft, ChevronRight, Download, Pause, Play, RotateCcw, X } from 'lucide-react';
import type { ContentKind } from '@projekt-manga/types';
import type { ReaderKind, YearInManga, YearTitle } from '@/lib/reading-stats';
import {
  hoursLabel,
  inPeriod,
  periodLabel,
  readerKindCopy,
  saveYearCard,
  yearWords,
} from '@/lib/year-card';
import { KIND_META } from '@/lib/content-kinds';
import { cn } from '@/lib/utils';
import { SourceName } from '@/components/manga-detail/source-name';
import { CoverFan, YearCover } from '@/components/year/year-cover';
import { useCoverBlurCheck } from '@/components/discover/cover-privacy-provider';

const SLIDE_MS = 7000;
const MONTH_NAMES = Array.from({ length: 12 }, (_, month) =>
  new Date(2000, month).toLocaleDateString(undefined, { month: 'long' }),
);

type Palette = { bg: string; fg: string; muted: string; accent: string };
type Slide = {
  id: string;
  palette: Palette;
  label: string;
  body: ReactNode;
  /** Fills half the screen beside the words, or with `base` the foot of it, under them. */
  art: ReactNode;
  base?: boolean;
};

const PALETTES = {
  ink: { bg: '#0f1526', fg: '#f1f6fd', muted: '#a3b6cc', accent: '#3db5ea' },
  sea: { bg: '#123a57', fg: '#f1f6fd', muted: '#b3cbe0', accent: '#7fd4f7' },
  cyan: { bg: '#3db5ea', fg: '#0b1424', muted: '#12304a', accent: '#f1f6fd' },
  paper: { bg: '#f1f6fd', fg: '#0f1526', muted: '#47586e', accent: '#0b6a99' },
} satisfies Record<string, Palette>;

/** Aya, dressed for the kind of reader; otherwise with a book, or watching for anime. */
const AYA: Partial<Record<ReaderKind, string>> = { 'night-owl': 'idle', explorer: 'search' };

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () =>
      setReduced(query.matches || document.documentElement.classList.contains('reduce-motion'));
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return reduced;
}

/** Counts up to `value` when the slide opens; shows it straight away with reduced motion. */
function CountUp({ value, reduced }: { value: number; reduced: boolean }) {
  const [shown, setShown] = useState(reduced ? value : 0);
  useEffect(() => {
    if (reduced) {
      setShown(value);
      return;
    }
    const start = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / 1400);
      setShown(Math.round(value * (1 - (1 - t) ** 3)));
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value, reduced]);
  return <span className="tabular-nums">{shown.toLocaleString()}</span>;
}

const hourLabel = (hour: number) =>
  new Date(2000, 0, 1, hour).toLocaleTimeString(undefined, { hour: 'numeric' });

const delay = (index: number, step: number) => ({ animationDelay: `${index * step}ms` });
const RISE =
  'motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-12 motion-safe:fill-mode-both motion-safe:duration-700';

/** Covers as tall slanted panels, gutters and all, the way a manga page is cut. */
function Panels({ titles }: { titles: readonly YearTitle[] }) {
  return (
    <div className="absolute inset-y-0 -right-16 left-6 flex -skew-x-6 gap-2 sm:left-20 sm:gap-3">
      {titles.map((title, index) => (
        <div
          key={title.title}
          className={cn('relative min-w-0 flex-1 overflow-hidden', RISE)}
          style={delay(index, 90)}
        >
          {/* The whole cover at the panel's height, with the panel as a window onto its middle. */}
          <div className="absolute left-1/2 top-0 aspect-[2/3] h-full min-w-full -translate-x-1/2 skew-x-6 scale-125">
            <YearCover title={title} className="h-full w-full rounded-none" />
          </div>
        </div>
      ))}
    </div>
  );
}

const WALL_COLUMNS = 4;

/** A tilted wall of covers, repeating once the titles run out. */
function Wall({ titles }: { titles: readonly YearTitle[] }) {
  // Never the same cover straight above itself.
  const step = WALL_COLUMNS % titles.length === 0 ? WALL_COLUMNS + 1 : WALL_COLUMNS;
  return (
    <div className="absolute -inset-y-24 -right-24 left-8 grid -rotate-6 grid-cols-4 content-center gap-2 sm:gap-3">
      {Array.from({ length: WALL_COLUMNS * 6 }, (_, index) => {
        const column = index % WALL_COLUMNS;
        const row = (index - column) / WALL_COLUMNS;
        return (
          <div key={index} className={RISE} style={delay(row + column, 60)}>
            <YearCover
              title={titles[(row * step + column) % titles.length]}
              className="aspect-[2/3] w-full"
            />
          </div>
        );
      })}
    </div>
  );
}

/** Bars across the whole screen, the tallest one picked out. */
function Bars({
  counts,
  peak,
  labelOf,
  palette,
}: {
  counts: readonly number[];
  peak: number;
  labelOf: (index: number) => ReactNode;
  palette: Palette;
}) {
  return (
    <div className="flex h-full items-end gap-[3px] px-6 pb-20 sm:gap-2 sm:px-16">
      {counts.map((count, index) => (
        <div key={index} className="flex h-full min-w-0 flex-1 flex-col justify-end">
          <div
            className={cn('rounded-t-sm', RISE)}
            style={{
              ...delay(index, 25),
              height: `${Math.max(count ? 3 : 1, (count / Math.max(1, counts[peak])) * 100)}%`,
              background: index === peak ? palette.accent : `${palette.muted}66`,
            }}
          />
          <span
            className="mt-2 h-5 text-center text-xs sm:text-sm"
            style={{ color: index === peak ? palette.fg : palette.muted }}
          >
            {labelOf(index)}
          </span>
        </div>
      ))}
    </div>
  );
}

/** A streak as its days, a week to a row until there are too many for that. */
function StreakDays({ days, palette }: { days: number; palette: Palette }) {
  const columns = Math.max(7, Math.ceil(Math.sqrt(days)));
  return (
    <div className="absolute inset-0 grid place-items-center px-6 pt-20 sm:p-16">
      <div
        className="grid w-[min(100%,30dvh)] gap-1.5 sm:gap-2 sm:w-[min(100%,60dvh)]"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
      >
        {Array.from({ length: days }, (_, index) => (
          <span
            key={index}
            className="aspect-square rounded-[18%] motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-50 motion-safe:fill-mode-both motion-safe:duration-300"
            style={{
              ...delay(index, Math.min(45, 1400 / days)),
              background: index === days - 1 ? palette.accent : palette.fg,
            }}
          />
        ))}
      </div>
    </div>
  );
}

/** The day as a 24-hour clock, midnight at the top, a ray an hour. */
function HourClock({
  hours,
  peak,
  palette,
}: {
  hours: readonly number[];
  peak: number;
  palette: Palette;
}) {
  const max = Math.max(1, ...hours);
  return (
    <div className="absolute inset-0 grid place-items-center pt-16 sm:p-10">
      <svg viewBox="-108 -108 216 216" className="h-full max-h-[80dvh] w-full">
        {hours.map((count, hour) => (
          <line
            key={hour}
            transform={`rotate(${hour * 15})`}
            y1={-34}
            y2={-36 - (count / max) * 66}
            stroke={hour === peak ? palette.accent : palette.muted}
            strokeOpacity={hour === peak ? 1 : count ? 0.6 : 0.3}
            strokeWidth={7}
          />
        ))}
        {[0, 6, 12, 18].map((hour) => (
          <text
            key={hour}
            x={Math.round(Math.sin((hour * Math.PI) / 12)) * 17}
            y={Math.round(-Math.cos((hour * Math.PI) / 12)) * 22}
            fill={palette.muted}
            fontSize={8}
            textAnchor="middle"
            dominantBaseline="middle"
          >
            {hourLabel(hour)}
          </text>
        ))}
      </svg>
    </div>
  );
}

// The theme's ring colour may not show on a slide's ground, so it takes the slide's text colour.
const FOCUS =
  'outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current';
const LEAD = 'text-lg font-medium sm:text-2xl';
// Full line height: the display face's old-style 3, 5, 7 and 9 hang below the line.
const BIG = 'font-display text-[clamp(5rem,min(15vw,28dvh),15rem)] leading-[1.1]';
const NAME =
  'mt-3 font-display text-[clamp(3rem,min(7vw,18dvh),7.5rem)] leading-[0.95] [overflow-wrap:anywhere]';
const UNIT = 'font-display text-[clamp(2.25rem,min(4.2vw,10dvh),3.75rem)] leading-tight';
const NOTE = 'mt-6 max-w-md text-lg sm:text-xl';

function buildSlides(stats: YearInManga, reduced: boolean, content: ContentKind): Slide[] {
  const w = yearWords(content);
  const units = (n: number) => (n === 1 ? w.unit : w.units);
  const { ink, sea, cyan, paper } = PALETTES;
  const slides: Slide[] = [];
  const monthly = stats.month != null;
  const period = monthly ? 'month' : 'year';
  const when = inPeriod(stats);
  const When = when.charAt(0).toUpperCase() + when.slice(1);
  const kind = readerKindCopy(stats, content);
  const top = stats.topTitles[0];
  const covers = stats.covers;
  const peakHour = stats.hoursOfDay.indexOf(Math.max(...stats.hoursOfDay));
  const busiest = stats.busiestDay
    ? new Date(`${stats.busiestDay.date}T00:00:00`).toLocaleDateString(undefined, {
        month: 'long',
        day: 'numeric',
      })
    : null;

  slides.push({
    id: 'intro',
    label: `Your ${periodLabel(stats)} in ${w.name}`,
    palette: ink,
    art: <Panels titles={covers.all.slice(0, 5)} />,
    body: (
      <>
        <p className={LEAD} style={{ color: ink.accent }}>
          Your {period} in {w.name}
        </p>
        <p className={monthly ? NAME : BIG}>{monthly ? MONTH_NAMES[stats.month!] : stats.year}</p>
        {monthly && (
          <p className={UNIT} style={{ color: ink.muted }}>
            {stats.year}
          </p>
        )}
        <p className={NOTE}>{w.intro} Let&apos;s look back.</p>
      </>
    ),
  });

  const amounts = [
    stats.titles > 0 && `${stats.titles} title${stats.titles === 1 ? '' : 's'}`,
    stats.pages > 0 && `${stats.pages.toLocaleString()} pages`,
    stats.hours > 0 && `${stats.hours} hours`,
  ].filter((part) => part !== false);
  slides.push({
    id: 'chapters',
    label: `${stats.chapters} ${units(stats.chapters)}`,
    palette: cyan,
    // What all those chapters were.
    art: covers.all.length > 1 ? <Wall titles={covers.all} /> : <Panels titles={covers.all} />,
    body: (
      <>
        <p className={LEAD}>
          {When} you {w.done}
        </p>
        <p className={BIG}>
          <CountUp value={stats.chapters} reduced={reduced} />
        </p>
        <p className={UNIT}>{units(stats.chapters)}</p>
        {amounts.length > 0 && (
          <p className={NOTE} style={{ color: cyan.muted }}>
            Across {new Intl.ListFormat('en').format(amounts)}.
          </p>
        )}
      </>
    ),
  });

  if (top) {
    slides.push({
      id: 'top-title',
      label: `Most ${w.done}: ${top.title}`,
      palette: ink,
      art: <Panels titles={[top]} />,
      body: (
        <>
          <p className={LEAD} style={{ color: ink.accent }}>
            Your most {w.done}
          </p>
          {/* Titles run long, so this is smaller than the other names. */}
          <p className="mt-3 line-clamp-4 font-display text-[clamp(2.5rem,min(5vw,13dvh),5.5rem)] leading-none">
            {top.title}
          </p>
          <p className="mt-4 text-xl sm:text-2xl">
            <CountUp value={top.chapters} reduced={reduced} /> {units(top.chapters)}
          </p>
          {stats.topTitles.length > 1 && (
            <ol className="mt-6 max-w-lg space-y-2 sm:mt-10" style={{ color: ink.muted }}>
              {stats.topTitles.slice(1).map((entry, index) => (
                <li key={entry.title} className="flex items-center gap-3 sm:text-lg">
                  <span className="w-4 tabular-nums">{index + 2}</span>
                  <YearCover
                    title={entry}
                    className="hidden aspect-[2/3] w-9 shrink-0 rounded sm:block"
                  />
                  <span className="min-w-0 truncate" style={{ color: ink.fg }}>
                    {entry.title}
                  </span>
                  <span className="ml-auto tabular-nums">{entry.chapters}</span>
                </li>
              ))}
            </ol>
          )}
        </>
      ),
    });
  }

  if (stats.topGenres.length) {
    const [genre, ...others] = stats.topGenres;
    slides.push({
      id: 'genres',
      label: `Top genre: ${genre.genre}`,
      palette: paper,
      art: <Panels titles={(covers.genres[genre.genre] ?? []).slice(0, 3)} />,
      body: (
        <>
          <p className={LEAD} style={{ color: paper.accent }}>
            You kept coming back to
          </p>
          <p className={NAME}>{genre.genre}</p>
          {others.length > 0 && (
            <ol className="mt-6 sm:mt-10" style={{ color: paper.muted }}>
              {others.map((entry, index) => (
                <li
                  key={entry.genre}
                  className="font-display leading-tight"
                  // Each a step smaller than the one before, as their ranks are.
                  style={{ fontSize: `${2.25 - index * 0.3}rem` }}
                >
                  {entry.genre}
                </li>
              ))}
            </ol>
          )}
        </>
      ),
    });
  }

  // The period's shape: a year's months, or a month's days.
  const bars = monthly ? stats.days : stats.months;
  const tallest = bars.indexOf(Math.max(...bars));
  const peakName = monthly ? (busiest ?? '') : MONTH_NAMES[tallest];
  slides.push({
    id: 'months',
    label: `Biggest ${monthly ? 'day' : 'month'}: ${peakName}`,
    palette: sea,
    base: true,
    art: (
      <Bars
        counts={bars}
        peak={tallest}
        palette={sea}
        labelOf={(index) =>
          monthly ? (index + 1) % 5 === 0 && index + 1 : MONTH_NAMES[index].slice(0, 1)
        }
      />
    ),
    body: (
      <div className="flex flex-wrap items-end justify-between gap-x-12 gap-y-8">
        <div>
          <p className={LEAD} style={{ color: sea.accent }}>
            Your biggest {monthly ? 'day' : 'month'}
          </p>
          <p className={NAME}>{peakName}</p>
          <p className="mt-4 text-xl sm:text-2xl" style={{ color: sea.muted }}>
            {bars[tallest]} {units(bars[tallest])}
          </p>
        </div>
        <CoverFan
          titles={(monthly ? covers.busiestDay : covers.biggestMonth).slice(0, 4)}
          className="pl-4 sm:pr-8"
        />
      </div>
    ),
  });

  if (stats.longestStreak > 1) {
    slides.push({
      id: 'streak',
      label: `Longest streak: ${stats.longestStreak} days`,
      palette: cyan,
      art: <StreakDays days={stats.longestStreak} palette={cyan} />,
      body: (
        <>
          <p className={LEAD}>Your longest streak</p>
          <p className={BIG}>
            <CountUp value={stats.longestStreak} reduced={reduced} />
          </p>
          <p className={UNIT}>days in a row</p>
          {/* A month's busiest day has the slide before this one. */}
          {!monthly && busiest && stats.busiestDay && (
            <p className={NOTE} style={{ color: cyan.muted }}>
              Your busiest day was {busiest}: {stats.busiestDay.chapters}{' '}
              {units(stats.busiestDay.chapters)}.
            </p>
          )}
        </>
      ),
    });
  } else if (!monthly && busiest && stats.busiestDay) {
    // A one-day "streak" says nothing; the day itself does.
    slides.push({
      id: 'busiest',
      label: `Busiest day: ${busiest}`,
      palette: cyan,
      art: <Panels titles={covers.busiestDay.slice(0, 4)} />,
      body: (
        <>
          <p className={LEAD}>Your busiest day</p>
          <p className={NAME}>{busiest}</p>
          <p className={NOTE} style={{ color: cyan.muted }}>
            {stats.busiestDay.chapters} {units(stats.busiestDay.chapters)} in a single day.
          </p>
        </>
      ),
    });
  }

  slides.push({
    id: 'hour',
    label: `${w.doing} hour: ${hourLabel(peakHour)}`,
    palette: ink,
    art: <HourClock hours={stats.hoursOfDay} peak={peakHour} palette={ink} />,
    body: (
      <>
        <p className={LEAD} style={{ color: ink.accent }}>
          Your {w.doing.toLowerCase()} hour
        </p>
        <p className={NAME}>{hourLabel(peakHour)}</p>
        <p className={NOTE} style={{ color: ink.muted }}>
          {stats.hoursOfDay[peakHour]} of your {stats.chapters} {units(stats.chapters)} came in that
          hour.
        </p>
      </>
    ),
  });

  slides.push({
    id: 'kind',
    label: kind.name,
    palette: paper,
    art: (
      <div className="absolute inset-0 flex items-end justify-center pt-20 sm:items-center sm:p-8">
        <Image
          src={`/assets/${AYA[stats.kind] ?? (content === 'anime' ? 'peek' : 'reading')}-chibi.png`}
          alt=""
          width={800}
          height={800}
          draggable={false}
          className={cn('h-full max-h-[80dvh] w-full object-contain', RISE)}
        />
      </div>
    ),
    body: (
      <>
        <p className={LEAD} style={{ color: paper.accent }}>
          {When}, you were
        </p>
        <p className={`${NAME} italic`}>{kind.name}</p>
        <p className={NOTE} style={{ color: paper.muted }}>
          {kind.line}
        </p>
      </>
    ),
  });

  if (stats.newTitles > 0) {
    const returning = stats.titles - stats.newTitles;
    slides.push({
      id: 'new',
      label: `${stats.newTitles} new title${stats.newTitles === 1 ? '' : 's'}`,
      palette: sea,
      art: <Panels titles={covers.newTitles.slice(0, 5)} />,
      body: (
        <>
          <p className={LEAD} style={{ color: sea.accent }}>
            New to you {when}
          </p>
          <p className={BIG}>
            <CountUp value={stats.newTitles} reduced={reduced} />
          </p>
          <p className={UNIT}>title{stats.newTitles === 1 ? '' : 's'} discovered</p>
          <p className={NOTE} style={{ color: sea.muted }}>
            {returning > 0
              ? `And ${returning} old favourite${returning === 1 ? '' : 's'} you came back to.`
              : `Every title ${when} was a first.`}
          </p>
        </>
      ),
    });
  }

  if (stats.topSources.length) {
    const [source, ...others] = stats.topSources;
    slides.push({
      id: 'sources',
      label: 'Your top source',
      palette: cyan,
      art: <Panels titles={(covers.sources[source.source] ?? []).slice(0, 4)} />,
      body: (
        <>
          <p className={LEAD}>Where you {w.done} most</p>
          <p className={NAME}>
            <SourceName sourceId={source.source} />
          </p>
          <p className={NOTE} style={{ color: cyan.muted }}>
            {source.chapters} {units(source.chapters)}
            {others.length > 0 && `, out of ${others.length + 1} sources you used`}.
          </p>
        </>
      ),
    });
  }

  slides.push({
    id: 'summary',
    label: `Your ${period}, summed up`,
    palette: ink,
    art: <Panels titles={stats.topTitles} />,
    body: <Summary stats={stats} kind={kind.name} content={content} />,
  });
  return slides;
}

function Summary({
  stats,
  kind,
  content,
}: {
  stats: YearInManga;
  kind: string;
  content: ContentKind;
}) {
  const w = yearWords(content);
  const [saving, setSaving] = useState(false);
  const isBlurred = useCoverBlurCheck();
  const p = PALETTES.ink;
  return (
    <>
      <p className={LEAD} style={{ color: p.accent }}>
        My {periodLabel(stats)} in {w.name}
      </p>
      <p className="mt-2 font-display text-[clamp(2.5rem,min(5vw,12dvh),5rem)] italic leading-none">
        {kind}
      </p>
      <dl className="mt-6 grid max-w-lg grid-cols-2 gap-x-6 gap-y-4 sm:mt-8">
        {[
          [KIND_META[content].units, stats.chapters.toLocaleString()],
          ['Titles', stats.titles.toLocaleString()],
          ['Hours', hoursLabel(stats)],
          ['Best streak', `${stats.longestStreak} day${stats.longestStreak === 1 ? '' : 's'}`],
        ].map(([label, value]) => (
          <div key={label}>
            <dt className="text-sm" style={{ color: p.muted }}>
              {label}
            </dt>
            <dd className="font-display text-3xl tabular-nums sm:text-4xl">{value}</dd>
          </div>
        ))}
      </dl>
      {/* Left off phones, where it would push the save button out of sight. */}
      <div className="mt-8 hidden max-w-lg grid-cols-2 gap-6 sm:grid">
        <div className="min-w-0">
          <p className="text-sm" style={{ color: p.muted }}>
            Most {w.done}
          </p>
          <ol className="mt-1 space-y-1">
            {stats.topTitles.map((entry, index) => (
              <li key={entry.title} className="flex gap-2">
                <span className="tabular-nums" style={{ color: p.accent }}>
                  {index + 1}
                </span>
                <span className="truncate">{entry.title}</span>
              </li>
            ))}
          </ol>
        </div>
        {stats.topGenres.length > 0 && (
          <div>
            <p className="text-sm" style={{ color: p.muted }}>
              Top genres
            </p>
            <ol className="mt-1 space-y-1">
              {stats.topGenres.map((entry) => (
                <li key={entry.genre}>{entry.genre}</li>
              ))}
            </ol>
          </div>
        )}
      </div>
      <button
        type="button"
        disabled={saving}
        onClick={(event) => {
          event.stopPropagation();
          setSaving(true);
          void saveYearCard(stats, { isBlurred, content }).finally(() => setSaving(false));
        }}
        onPointerDown={(event) => event.stopPropagation()}
        className={cn(
          'mt-8 inline-flex h-12 items-center gap-2 self-start rounded-full px-6 text-sm font-semibold disabled:opacity-60',
          FOCUS,
        )}
        style={{ background: p.accent, color: p.bg }}
      >
        <Download className="h-4 w-4" aria-hidden /> {saving ? 'Saving…' : 'Save as image'}
      </button>
    </>
  );
}

export function YearStory({
  stats,
  content = 'manga',
  open,
  onOpenChange,
}: {
  stats: YearInManga;
  /** Manga or anime: the story's wording. */
  content?: ContentKind;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const reduced = useReducedMotion();
  const slides = useMemo(() => buildSlides(stats, reduced, content), [stats, reduced, content]);
  const [index, setIndex] = useState(0);
  const opener = useRef<HTMLElement | null>(null);
  const [paused, setPaused] = useState(false);
  const [held, setHeld] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const last = slides.length - 1;
  const current = Math.min(index, last);
  const slide = slides[current];

  useEffect(() => {
    if (open) {
      setIndex(0);
      setPaused(false);
    }
  }, [open]);
  useEffect(() => setElapsed(0), [current]);

  const go = useCallback(
    (step: number) => setIndex((value) => Math.min(last, Math.max(0, value + step))),
    [last],
  );

  // Moves on by itself, except while paused, held, hidden, or on the last slide.
  const running = open && !paused && !held && current < last;
  const elapsedRef = useRef(0);
  elapsedRef.current = elapsed;
  // The slide the elapsed time belongs to: a new slide starts from zero, or the time left
  // over from the last one would carry over and skip slides in a chain.
  const timedSlide = useRef(current);
  useEffect(() => {
    if (!running) return;
    const resumed = timedSlide.current === current ? elapsedRef.current : 0;
    timedSlide.current = current;
    let startedAt = performance.now() - resumed;
    let frame = 0;
    const tick = (now: number) => {
      if (document.hidden) {
        startedAt = now - elapsedRef.current;
      } else {
        const spent = now - startedAt;
        if (spent >= SLIDE_MS) {
          go(1);
          return;
        }
        setElapsed(spent);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [running, current, go]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    // Space on a button presses that button.
    const onButton = (event.target as HTMLElement).closest('button') !== null;
    if (event.key === 'ArrowRight' || (event.key === ' ' && !onButton)) {
      event.preventDefault();
      go(1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      go(-1);
    } else if (event.key.toLowerCase() === 'p') {
      setPaused((value) => !value);
    }
  };

  const p = slide.palette;
  const control = cn(
    'pointer-events-auto grid h-11 w-11 place-items-center rounded-full transition-opacity hover:opacity-80 disabled:opacity-30',
    FOCUS,
  );
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          aria-describedby={undefined}
          // The story itself takes focus, so the arrow keys work at once and no button
          // opens with a focus ring on it.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            opener.current = document.activeElement as HTMLElement | null;
            (event.currentTarget as HTMLElement | null)?.focus();
          }}
          // Radix gives focus back to its own trigger, and this dialog has none.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            opener.current?.focus();
          }}
          tabIndex={-1}
          data-year-story
          onKeyDown={onKeyDown}
          className="fixed inset-0 z-[95] flex flex-col overflow-hidden outline-none transition-colors duration-700"
          style={{ background: p.bg, color: p.fg }}
        >
          <DialogPrimitive.Title className="sr-only">
            Your {periodLabel(stats)} in {yearWords(content).name}
          </DialogPrimitive.Title>
          {/* Tap the left third to go back, anywhere else to go on; hold to pause. */}
          <div
            className="absolute inset-0 cursor-pointer select-none overflow-y-auto overflow-x-hidden"
            onPointerDown={() => setHeld(true)}
            onPointerUp={() => setHeld(false)}
            onPointerLeave={() => setHeld(false)}
            onClick={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              go(event.clientX - box.left < box.width / 3 ? -1 : 1);
            }}
          >
            <div key={slide.id} className="relative flex min-h-full flex-col">
              <div
                aria-hidden
                className={cn(
                  'absolute inset-x-0 overflow-hidden',
                  slide.base
                    ? 'bottom-0 h-[40dvh] sm:h-[46dvh]'
                    : 'top-0 h-[40dvh] sm:bottom-0 sm:left-1/2 sm:h-auto',
                )}
              >
                {slide.art}
              </div>
              <div
                aria-live="polite"
                className={cn(
                  'relative flex flex-1 flex-col px-6 sm:pl-16',
                  'motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-left-6 motion-safe:duration-500',
                  slide.base
                    ? 'justify-center pb-[42dvh] pt-24 sm:pb-[48dvh] sm:pr-16'
                    : 'pb-24 pt-[43dvh] sm:w-1/2 sm:justify-center sm:pt-24',
                )}
              >
                {slide.body}
              </div>
            </div>
          </div>

          {/* Keeps the progress bars clear of a cover behind them. */}
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 h-32"
            style={{ background: `linear-gradient(${p.bg}, ${p.bg}00)` }}
          />
          <div className="pointer-events-none relative flex items-center gap-1.5 px-4 pt-4 sm:px-8 sm:pt-6">
            {slides.map((item, i) => (
              <div
                key={item.id}
                className="h-1 flex-1 overflow-hidden rounded-full"
                style={{ background: `${p.muted}77` }}
              >
                <div
                  className="h-full rounded-full"
                  style={{
                    background: p.fg,
                    width: `${i < current ? 100 : i > current ? 0 : current === last ? 100 : (elapsed / SLIDE_MS) * 100}%`,
                  }}
                />
              </div>
            ))}
          </div>
          <div className="pointer-events-none relative flex items-center justify-between px-4 pt-3 sm:px-8">
            <span className="text-sm tabular-nums" style={{ color: p.muted }}>
              {current + 1} / {slides.length}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPaused((value) => !value)}
                aria-label={paused ? 'Play' : 'Pause'}
                className={control}
                style={{ background: `${p.bg}cc` }}
              >
                {paused ? <Play className="h-5 w-5" /> : <Pause className="h-5 w-5" />}
              </button>
              <DialogPrimitive.Close
                aria-label="Close"
                className={control}
                style={{ background: `${p.bg}cc` }}
              >
                <X className="h-5 w-5" />
              </DialogPrimitive.Close>
            </div>
          </div>

          <div className="pointer-events-none relative mt-auto flex items-center justify-between px-4 pb-5 sm:px-8">
            <button
              type="button"
              onClick={() => go(-1)}
              disabled={current === 0}
              aria-label="Previous"
              className={control}
              style={{ background: `${p.bg}cc` }}
            >
              <ChevronLeft className="h-6 w-6" />
            </button>
            {current === last ? (
              <button
                type="button"
                onClick={() => setIndex(0)}
                className={cn(control, 'flex w-auto items-center gap-2 px-4 text-sm')}
                style={{ background: `${p.bg}cc` }}
              >
                <RotateCcw className="h-4 w-4" aria-hidden /> Watch again
              </button>
            ) : (
              <span className="sr-only">{slide.label}</span>
            )}
            <button
              type="button"
              onClick={() => go(1)}
              disabled={current === last}
              aria-label="Next"
              className={control}
              style={{ background: `${p.bg}cc` }}
            >
              <ChevronRight className="h-6 w-6" />
            </button>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
