'use client';

/**
 * The year in manga as a story: full-screen slides, one finding each, that move on by
 * themselves (tap or arrow keys to skip, hold to pause) and end on a card to save.
 *
 * Its colours are fixed per slide rather than the theme's, like the saved picture: each
 * slide is its own poster. Every pairing is light text on a dark ground (or the reverse on
 * the one paper slide) well above 4.5:1.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { ChevronLeft, ChevronRight, Download, Pause, Play, RotateCcw, X } from 'lucide-react';
import type { ContentKind } from '@projekt-manga/types';
import type { YearInManga } from '@/lib/reading-stats';
import { hoursLabel, readerKindCopy, saveYearCard, yearWords } from '@/lib/year-card';
import { KIND_META } from '@/lib/content-kinds';
import { SourceName } from '@/components/manga-detail/source-name';
import { CoverFan, YearCover } from '@/components/year/year-cover';
import { useCoverBlurCheck } from '@/components/discover/cover-privacy-provider';

const SLIDE_MS = 7000;
const MONTH_NAMES = Array.from({ length: 12 }, (_, month) =>
  new Date(2000, month).toLocaleDateString(undefined, { month: 'long' }),
);

type Palette = { bg: string; fg: string; muted: string; accent: string };
type Slide = { id: string; palette: Palette; label: string; body: ReactNode };

const PALETTES = {
  ember: { bg: '#14110f', fg: '#f4f0ea', muted: '#b8afa2', accent: '#e9a25a' },
  navy: { bg: '#172238', fg: '#f3f5fb', muted: '#aab4cc', accent: '#f2c14e' },
  plum: { bg: '#2a1730', fg: '#fbf1f7', muted: '#c9b2c4', accent: '#f6a07e' },
  teal: { bg: '#0d2a27', fg: '#eefaf6', muted: '#a3c7bd', accent: '#8fe3c0' },
  rust: { bg: '#341a12', fg: '#fff3ea', muted: '#d1b3a3', accent: '#ffcf9a' },
  night: { bg: '#0f1024', fg: '#eef0ff', muted: '#a9acd0', accent: '#b9a7ff' },
  paper: { bg: '#f4efe4', fg: '#1d1712', muted: '#5c5245', accent: '#9a3412' },
  forest: { bg: '#15241a', fg: '#f1f8ec', muted: '#aec3a8', accent: '#c8e66a' },
} satisfies Record<string, Palette>;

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

function buildSlides(stats: YearInManga, reduced: boolean, content: ContentKind): Slide[] {
  const w = yearWords(content);
  const units = (n: number) => (n === 1 ? w.unit : w.units);
  const big = 'font-display text-[clamp(4rem,18vw,11rem)] leading-[0.9]';
  const lead = 'text-sm font-semibold uppercase tracking-[0.2em]';
  const slides: Slide[] = [];
  const kind = readerKindCopy(stats, content);
  const top = stats.topTitles[0];
  const biggestMonth = stats.months.indexOf(Math.max(...stats.months));
  const peakHour = stats.hoursOfDay.indexOf(Math.max(...stats.hoursOfDay));
  const busiest = stats.busiestDay
    ? new Date(`${stats.busiestDay.date}T00:00:00`).toLocaleDateString(undefined, {
        month: 'long',
        day: 'numeric',
      })
    : null;

  slides.push({
    id: 'intro',
    label: `Your ${stats.year} in ${w.name}`,
    palette: PALETTES.ember,
    body: (
      <>
        <p className={lead} style={{ color: PALETTES.ember.accent }}>
          Your year in {w.name}
        </p>
        <p className={`${big} mt-4`}>{stats.year}</p>
        <CoverFan titles={stats.covers.all.slice(0, 5)} size="lg" className="mt-8" />
        <p className="mt-8 max-w-md text-xl">{w.intro} Let&apos;s look back.</p>
      </>
    ),
  });

  slides.push({
    id: 'chapters',
    label: `${stats.chapters} ${units(stats.chapters)}`,
    palette: PALETTES.navy,
    body: (
      <>
        <p className={lead} style={{ color: PALETTES.navy.accent }}>
          This year you {w.done}
        </p>
        <p className={`${big} mt-4`}>
          <CountUp value={stats.chapters} reduced={reduced} />
        </p>
        <p className="mt-2 text-3xl">{units(stats.chapters)}</p>
        {/* A wall of the year's covers: what all those chapters were. */}
        {stats.covers.all.length > 1 && (
          <div aria-hidden className="mt-8 grid w-full max-w-lg grid-cols-6 gap-1.5">
            {stats.covers.all.map((title) => (
              <YearCover key={title.title} title={title} className="aspect-[2/3] w-full" />
            ))}
          </div>
        )}
        <p className="mt-6 max-w-md text-lg" style={{ color: PALETTES.navy.muted }}>
          {[
            stats.titles > 0 && `across ${stats.titles} title${stats.titles === 1 ? '' : 's'}`,
            stats.pages > 0 && `${stats.pages.toLocaleString()} pages`,
            stats.hours > 0 && `${stats.hours} hours`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </>
    ),
  });

  if (top) {
    slides.push({
      id: 'top-title',
      label: `Most ${w.done}: ${top.title}`,
      palette: PALETTES.plum,
      body: (
        <div className="flex w-full max-w-3xl flex-col items-center gap-8 text-center sm:flex-row sm:text-left">
          <YearCover title={top} className="aspect-[2/3] w-40 shrink-0 shadow-2xl sm:w-56" />
          <div className="min-w-0 flex-1">
            <p className={lead} style={{ color: PALETTES.plum.accent }}>
              Your most {w.done}
            </p>
            <p className="mt-3 font-display text-5xl leading-tight sm:text-6xl">{top.title}</p>
            <p className="mt-3 text-xl" style={{ color: PALETTES.plum.muted }}>
              <CountUp value={top.chapters} reduced={reduced} /> {units(top.chapters)}
            </p>
            {stats.topTitles.length > 1 && (
              <ol className="mt-6 space-y-2 text-left">
                {stats.topTitles.slice(1).map((entry, index) => (
                  <li key={entry.title} className="flex items-center gap-3">
                    <span
                      className="w-5 text-right tabular-nums"
                      style={{ color: PALETTES.plum.muted }}
                    >
                      {index + 2}
                    </span>
                    <YearCover title={entry} className="aspect-[2/3] w-8 shrink-0" />
                    <span className="min-w-0 truncate">{entry.title}</span>
                    <span className="ml-auto tabular-nums" style={{ color: PALETTES.plum.muted }}>
                      {entry.chapters}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      ),
    });
  }

  if (stats.topGenres.length) {
    slides.push({
      id: 'genres',
      label: `Top genre: ${stats.topGenres[0].genre}`,
      palette: PALETTES.teal,
      body: (
        <>
          <p className={lead} style={{ color: PALETTES.teal.accent }}>
            You kept coming back to
          </p>
          <p className="mt-4 font-display text-[clamp(3.5rem,12vw,8rem)] leading-none">
            {stats.topGenres[0].genre}
          </p>
          <CoverFan titles={stats.covers.genres[stats.topGenres[0].genre] ?? []} className="mt-8" />
          <ol className="mt-10 flex flex-wrap justify-center gap-2">
            {stats.topGenres.slice(1).map((entry) => {
              const cover = stats.covers.genres[entry.genre]?.[0];
              return (
                <li
                  key={entry.genre}
                  className="flex items-center gap-2 rounded-full border py-1 pl-1 pr-4 text-lg"
                  style={{ borderColor: PALETTES.teal.muted }}
                >
                  {cover && <YearCover title={cover} className="aspect-square w-8 rounded-full" />}
                  {entry.genre}
                </li>
              );
            })}
          </ol>
        </>
      ),
    });
  }

  slides.push({
    id: 'months',
    label: `Biggest month: ${MONTH_NAMES[biggestMonth]}`,
    palette: PALETTES.rust,
    body: (
      <>
        <p className={lead} style={{ color: PALETTES.rust.accent }}>
          Your biggest month
        </p>
        <p className="mt-4 font-display text-[clamp(3.5rem,12vw,8rem)] leading-none">
          {MONTH_NAMES[biggestMonth]}
        </p>
        <p className="mt-3 text-xl" style={{ color: PALETTES.rust.muted }}>
          {stats.months[biggestMonth]} {units(stats.months[biggestMonth])}
        </p>
        <CoverFan titles={stats.covers.biggestMonth.slice(0, 4)} size="sm" className="mt-6" />
        <div className="mt-8 flex h-32 w-full max-w-xl items-end gap-2" aria-hidden>
          {stats.months.map((count, month) => (
            <div key={month} className="flex h-full flex-1 flex-col items-center justify-end gap-2">
              <div
                className="w-full rounded-t"
                style={{
                  height: `${Math.max(count ? 6 : 2, (count / Math.max(1, ...stats.months)) * 100)}%`,
                  background: month === biggestMonth ? PALETTES.rust.accent : PALETTES.rust.muted,
                  opacity: month === biggestMonth ? 1 : 0.45,
                }}
              />
              <span className="text-xs" style={{ color: PALETTES.rust.muted }}>
                {MONTH_NAMES[month].charAt(0)}
              </span>
            </div>
          ))}
        </div>
      </>
    ),
  });

  if (stats.longestStreak > 1) {
    slides.push({
      id: 'streak',
      label: `Longest streak: ${stats.longestStreak} days`,
      palette: PALETTES.navy,
      body: (
        <>
          <p className={lead} style={{ color: PALETTES.navy.accent }}>
            Your longest streak
          </p>
          <p className={`${big} mt-4`}>
            <CountUp value={stats.longestStreak} reduced={reduced} />
          </p>
          <p className="mt-2 text-3xl">days in a row</p>
          {busiest && stats.busiestDay && (
            <>
              <p className="mt-8 max-w-md text-lg" style={{ color: PALETTES.navy.muted }}>
                Your busiest day was {busiest}: {stats.busiestDay.chapters}{' '}
                {units(stats.busiestDay.chapters)}.
              </p>
              <CoverFan titles={stats.covers.busiestDay.slice(0, 4)} size="sm" className="mt-6" />
            </>
          )}
        </>
      ),
    });
  } else if (busiest && stats.busiestDay) {
    // A one-day "streak" says nothing; the day itself does.
    slides.push({
      id: 'busiest',
      label: `Busiest day: ${busiest}`,
      palette: PALETTES.navy,
      body: (
        <>
          <p className={lead} style={{ color: PALETTES.navy.accent }}>
            Your busiest day
          </p>
          <p className="mt-4 font-display text-[clamp(3.5rem,12vw,8rem)] leading-none">{busiest}</p>
          <p className="mt-3 text-xl" style={{ color: PALETTES.navy.muted }}>
            {stats.busiestDay.chapters} {units(stats.busiestDay.chapters)} in a single day
          </p>
          <CoverFan titles={stats.covers.busiestDay} className="mt-8" />
        </>
      ),
    });
  }

  slides.push({
    id: 'hour',
    label: `${w.doing} hour: ${hourLabel(peakHour)}`,
    palette: PALETTES.night,
    body: (
      <>
        <p className={lead} style={{ color: PALETTES.night.accent }}>
          Your {w.doing.toLowerCase()} hour
        </p>
        <p className="mt-4 font-display text-[clamp(3.5rem,12vw,8rem)] leading-none">
          {hourLabel(peakHour)}
        </p>
        <div className="mt-10 flex h-24 w-full max-w-xl items-end gap-1" aria-hidden>
          {stats.hoursOfDay.map((count, hour) => (
            <div
              key={hour}
              className="flex-1 rounded-t"
              style={{
                height: `${Math.max(3, (count / Math.max(1, ...stats.hoursOfDay)) * 100)}%`,
                background: hour === peakHour ? PALETTES.night.accent : PALETTES.night.muted,
                opacity: hour === peakHour ? 1 : 0.4,
              }}
            />
          ))}
        </div>
        <div
          className="mt-2 flex w-full max-w-xl justify-between text-xs"
          style={{ color: PALETTES.night.muted }}
        >
          <span>{hourLabel(0)}</span>
          <span>{hourLabel(12)}</span>
          <span>{hourLabel(23)}</span>
        </div>
      </>
    ),
  });

  slides.push({
    id: 'kind',
    label: kind.name,
    palette: PALETTES.paper,
    body: (
      <>
        <p className={lead} style={{ color: PALETTES.paper.accent }}>
          This year, you were
        </p>
        <p className="mt-4 font-display text-[clamp(3.5rem,13vw,9rem)] italic leading-none">
          {kind.name}
        </p>
        <p className="mt-8 max-w-lg text-xl" style={{ color: PALETTES.paper.muted }}>
          {kind.line}
        </p>
        <CoverFan titles={stats.covers.all.slice(0, 3)} className="mt-8" />
      </>
    ),
  });

  if (stats.newTitles > 0) {
    const returning = stats.titles - stats.newTitles;
    slides.push({
      id: 'new',
      label: `${stats.newTitles} new title${stats.newTitles === 1 ? '' : 's'}`,
      palette: PALETTES.forest,
      body: (
        <>
          <p className={lead} style={{ color: PALETTES.forest.accent }}>
            New to you this year
          </p>
          <p className={`${big} mt-4`}>
            <CountUp value={stats.newTitles} reduced={reduced} />
          </p>
          <p className="mt-2 text-3xl">title{stats.newTitles === 1 ? '' : 's'} discovered</p>
          <CoverFan titles={stats.covers.newTitles} className="mt-8" />
          <p className="mt-8 max-w-md text-lg" style={{ color: PALETTES.forest.muted }}>
            {returning > 0
              ? `And ${returning} old favourite${returning === 1 ? '' : 's'} you came back to.`
              : 'Every title this year was a first.'}
          </p>
        </>
      ),
    });
  }

  if (stats.topSources.length) {
    slides.push({
      id: 'sources',
      label: 'Your top source',
      palette: PALETTES.plum,
      body: (
        <>
          <p className={lead} style={{ color: PALETTES.plum.accent }}>
            Where you {w.done} most
          </p>
          <p className="mt-4 font-display text-[clamp(3rem,10vw,7rem)] leading-none">
            <SourceName sourceId={stats.topSources[0].source} />
          </p>
          <p className="mt-3 text-xl" style={{ color: PALETTES.plum.muted }}>
            {stats.topSources[0].chapters} {units(stats.topSources[0].chapters)}
            {stats.topSources.length > 1 && ` · ${stats.topSources.length} sources in all`}
          </p>
          <CoverFan
            titles={stats.covers.sources[stats.topSources[0].source] ?? []}
            className="mt-8"
          />
        </>
      ),
    });
  }

  slides.push({
    id: 'summary',
    label: 'Your year, summed up',
    palette: PALETTES.ember,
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
  const p = PALETTES.ember;
  return (
    <div className="w-full max-w-2xl text-left">
      <p className="text-sm font-semibold uppercase tracking-[0.2em]" style={{ color: p.accent }}>
        My {stats.year} in {w.name}
      </p>
      <p className="mt-2 font-display text-5xl italic sm:text-6xl">{kind}</p>
      <dl className="mt-8 grid grid-cols-2 gap-x-6 gap-y-5 sm:grid-cols-4">
        {[
          [KIND_META[content].units, stats.chapters.toLocaleString()],
          ['Titles', stats.titles.toLocaleString()],
          ['Hours', hoursLabel(stats)],
          ['Best streak', `${stats.longestStreak}d`],
        ].map(([label, value]) => (
          <div key={label}>
            <dt className="text-xs uppercase tracking-wider" style={{ color: p.muted }}>
              {label}
            </dt>
            <dd className="mt-1 text-4xl font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-8 grid gap-6 sm:grid-cols-2">
        <div>
          <p className="text-xs uppercase tracking-wider" style={{ color: p.muted }}>
            Most {w.done}
          </p>
          <ol className="mt-2 grid grid-cols-5 gap-2">
            {stats.topTitles.map((entry, index) => (
              <li key={entry.title} className="relative min-w-0">
                <YearCover title={entry} className="aspect-[2/3] w-full" />
                <span
                  aria-hidden
                  className="absolute left-1 top-1 grid h-5 w-5 place-items-center rounded-full text-[11px] font-bold"
                  style={{ background: p.accent, color: p.bg }}
                >
                  {index + 1}
                </span>
                <span className="mt-1 block truncate text-xs">{entry.title}</span>
              </li>
            ))}
          </ol>
        </div>
        {stats.topGenres.length > 0 && (
          <div>
            <p className="text-xs uppercase tracking-wider" style={{ color: p.muted }}>
              Top genres
            </p>
            <ol className="mt-2 space-y-1">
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
        className="relative z-10 mt-10 inline-flex items-center gap-2 rounded-full px-5 py-3 text-sm font-semibold disabled:opacity-60"
        style={{ background: p.accent, color: p.bg }}
      >
        <Download className="h-4 w-4" /> {saving ? 'Saving…' : 'Save as image'}
      </button>
    </div>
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
    if (event.key === 'ArrowRight' || event.key === ' ') {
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
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          aria-describedby={undefined}
          // The story itself takes focus, so the arrow keys work at once and no button
          // opens with a focus ring on it.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)?.focus();
          }}
          tabIndex={-1}
          onKeyDown={onKeyDown}
          className="fixed inset-0 z-[95] flex flex-col overflow-hidden outline-none transition-colors duration-700"
          style={{ background: p.bg, color: p.fg }}
        >
          <DialogPrimitive.Title className="sr-only">
            Your {stats.year} in {yearWords(content).name}
          </DialogPrimitive.Title>
          {/* The top title's cover, blurred, behind its slide. */}
          {slide.id === 'top-title' && stats.topTitles[0] && (
            <div aria-hidden className="pointer-events-none absolute inset-0 opacity-30 blur-3xl">
              <YearCover title={stats.topTitles[0]} className="h-full w-full" />
            </div>
          )}

          <div className="relative z-20 flex items-center gap-1.5 px-4 pt-4 sm:px-8 sm:pt-6">
            {slides.map((item, i) => (
              <div
                key={item.id}
                className="h-1 flex-1 overflow-hidden rounded-full"
                style={{ background: `${p.muted}55` }}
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
          <div className="relative z-20 flex items-center justify-between px-4 pt-3 sm:px-8">
            <span className="text-sm" style={{ color: p.muted }}>
              {current + 1} / {slides.length}
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setPaused((value) => !value)}
                aria-label={paused ? 'Play' : 'Pause'}
                className="grid h-10 w-10 place-items-center rounded-full hover:bg-white/10"
              >
                {paused ? <Play className="h-5 w-5" /> : <Pause className="h-5 w-5" />}
              </button>
              <DialogPrimitive.Close
                aria-label="Close"
                className="grid h-10 w-10 place-items-center rounded-full hover:bg-white/10"
              >
                <X className="h-5 w-5" />
              </DialogPrimitive.Close>
            </div>
          </div>

          {/* Tap the left third to go back, anywhere else to go on; hold to pause. */}
          <div
            className="relative z-10 flex min-h-0 flex-1 cursor-pointer select-none overflow-y-auto"
            onPointerDown={() => setHeld(true)}
            onPointerUp={() => setHeld(false)}
            onPointerLeave={() => setHeld(false)}
            onClick={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              go(event.clientX - box.left < box.width / 3 ? -1 : 1);
            }}
          >
            <div
              key={slide.id}
              aria-live="polite"
              className="m-auto flex w-full flex-col items-center px-6 py-10 text-center motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-6 motion-safe:duration-700"
            >
              {slide.body}
            </div>
          </div>

          <div className="relative z-20 flex items-center justify-between px-4 pb-5 sm:px-8">
            <button
              type="button"
              onClick={() => go(-1)}
              disabled={current === 0}
              aria-label="Previous"
              className="grid h-11 w-11 place-items-center rounded-full hover:bg-white/10 disabled:opacity-30"
            >
              <ChevronLeft className="h-6 w-6" />
            </button>
            {current === last ? (
              <button
                type="button"
                onClick={() => setIndex(0)}
                className="inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm hover:bg-white/10"
              >
                <RotateCcw className="h-4 w-4" /> Watch again
              </button>
            ) : (
              <span className="sr-only">{slide.label}</span>
            )}
            <button
              type="button"
              onClick={() => go(1)}
              disabled={current === last}
              aria-label="Next"
              className="grid h-11 w-11 place-items-center rounded-full hover:bg-white/10 disabled:opacity-30"
            >
              <ChevronRight className="h-6 w-6" />
            </button>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
