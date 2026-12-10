'use client';

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { SelectMenu } from '@/components/ui/select-menu';
import {
  BookOpen,
  CalendarDays,
  Clock,
  Download,
  Flame,
  Layers,
  Play,
  Sparkles,
  Undo2,
} from 'lucide-react';
import { type HistoryEntry } from '@projekt-manga/api-client';
import { CONTENT_KIND_VALUES, isContentKind, type ContentKind } from '@projekt-manga/types';
import { KIND_META, kindOf, sourceKindOf } from '@/lib/content-kinds';
import { historyEntryKind } from '@/lib/history-navigation';
import { SegmentedTabs, type SegmentedTabOption } from '@/components/media';
import { EmptyState, PageShell } from '@/components/page-shell';
import { useMangaLibrary, useSources } from '@/lib/library-store';
import { LoadError } from '@/components/load-error';
import { historyYears, yearInManga, type YearInManga } from '@/lib/reading-stats';
import { useHistory } from '@/lib/shared-queries';
import { hoursLabel, readerKindCopy, saveYearCard } from '@/lib/year-card';
import { YearStory } from '@/components/year/year-story';
import { CoverFan, YearCover } from '@/components/year/year-cover';
import { ReadingCalendar } from '@/components/year/reading-calendar';
import { useCoverBlurCheck } from '@/components/discover/cover-privacy-provider';
import { cn } from '@/lib/utils';

const monthName = (year: number, month: number) =>
  new Date(year, month).toLocaleDateString(undefined, { month: 'long' });

const formatDay = (key: string) =>
  new Date(`${key}T00:00:00`).toLocaleDateString(undefined, { month: 'long', day: 'numeric' });

/** The whole year, or one month of it (0 = January). */
type Scope = 'year' | number;

function Card({
  title,
  icon: Icon,
  children,
  className,
}: {
  title: string;
  icon: typeof Flame;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      aria-label={title}
      className={cn('rounded-3xl border border-border/60 bg-card/70 p-5 sm:p-6', className)}
    >
      <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
        <span className="grid h-7 w-7 place-items-center rounded-lg bg-primary/15 text-primary">
          <Icon className="h-4 w-4" aria-hidden />
        </span>
        {title}
      </h2>
      <div className="mt-4">{children}</div>
    </section>
  );
}

/** Reading by hour of day as a strip of cells, stronger for busier hours. */
function HourStrip({ hours }: { hours: number[] }) {
  const max = Math.max(1, ...hours);
  const peak = hours.indexOf(Math.max(...hours));
  const hourLabel = (hour: number) =>
    new Date(2000, 0, 1, hour).toLocaleTimeString(undefined, { hour: 'numeric' });
  return (
    <div>
      <div className="grid grid-cols-12 gap-1 sm:grid-cols-24" role="list">
        {hours.map((count, hour) => (
          <div
            key={hour}
            role="listitem"
            aria-label={`${hourLabel(hour)}: ${count}`}
            title={`${hourLabel(hour)}: ${count}`}
            className="aspect-square rounded-md bg-primary"
            style={{ opacity: count ? 0.18 + (count / max) * 0.82 : 0.06 }}
          />
        ))}
      </div>
      <div className="mt-2 hidden justify-between text-[11px] text-muted-foreground sm:flex">
        <span>{hourLabel(0)}</span>
        <span>{hourLabel(12)}</span>
        <span>{hourLabel(23)}</span>
      </div>
      {hours[peak] > 0 && (
        <p className="mt-3 text-sm text-muted-foreground">
          Busiest around <span className="font-medium text-foreground">{hourLabel(peak)}</span>.
        </p>
      )}
    </div>
  );
}

/** "Your year in manga / anime": a recap of your history, made on this device. */
export function YearInMangaClient() {
  const router = useRouter();
  const [kind, setKind] = useState<ContentKind>(CONTENT_KIND_VALUES[0]);
  const meta = KIND_META[kind];
  const { manga: library } = useMangaLibrary();
  const { sources } = useSources();
  const { data, error: historyError, refetch } = useHistory();
  const allHistory: HistoryEntry[] | null = data ?? null;
  const [year, setYear] = useState<number | null>(null);
  const [scope, setScope] = useState<Scope>('year');
  const [storyOpen, setStoryOpen] = useState(false);

  const syncKindFromLocation = useCallback(() => {
    if (typeof window === 'undefined') return;
    const raw = new URLSearchParams(window.location.search).get('kind');
    if (isContentKind(raw)) setKind(raw);
  }, []);

  useEffect(() => {
    syncKindFromLocation();
    window.addEventListener('popstate', syncKindFromLocation);
    return () => window.removeEventListener('popstate', syncKindFromLocation);
  }, [syncKindFromLocation]);

  const changeKind = (next: ContentKind) => {
    if (next === kind) return;
    setKind(next);
    setYear(null);
    setScope('year');
    if (typeof window !== 'undefined') {
      const search = new URLSearchParams(window.location.search);
      search.set('kind', next);
      const nextUrl = `${window.location.pathname}?${search.toString()}`;
      if (typeof router.replace === 'function') {
        router.replace(nextUrl, { scroll: false });
      } else {
        window.history.replaceState(null, '', nextUrl);
      }
    }
  };

  const libraryKinds = useMemo(
    () => new Map(library.map((item) => [item.id, kindOf(item)] as const)),
    [library],
  );
  const sourceKinds = useMemo(
    () => new Map(sources.map((source) => [source.id, sourceKindOf(source)] as const)),
    [sources],
  );

  const history = useMemo(() => {
    if (!allHistory) return null;
    return allHistory.filter((entry) => {
      const fallback =
        (entry.manga_id ? libraryKinds.get(entry.manga_id) : undefined) ??
        sourceKinds.get(entry.source);
      return historyEntryKind(entry, fallback) === kind;
    });
  }, [allHistory, libraryKinds, sourceKinds, kind]);

  const kindOptions = useMemo<SegmentedTabOption<ContentKind>[]>(
    () =>
      CONTENT_KIND_VALUES.map((value) => ({
        value,
        label: KIND_META[value].label,
        icon: KIND_META[value].icon,
      })),
    [],
  );

  const years = useMemo(() => (history ? historyYears(history) : []), [history]);
  const shown = year ?? years[0] ?? new Date().getFullYear();
  const scopedLibrary = useMemo(
    () => library.filter((item) => kindOf(item) === kind),
    [library, kind],
  );
  const genresOf = useMemo(() => {
    const tagsById = new Map(scopedLibrary.map((item) => [item.id, item.tags]));
    const tagsBySlug = new Map(
      scopedLibrary.map((item) => [`${item.source}:${item.slug}`, item.tags]),
    );
    return (entry: Parameters<NonNullable<Parameters<typeof yearInManga>[2]>>[0]) =>
      (entry.manga_id && tagsById.get(entry.manga_id)) ||
      tagsBySlug.get(`${(entry as HistoryEntry).source}:${entry.manga_slug}`) ||
      [];
  }, [scopedLibrary]);
  const yearStats = useMemo(
    () => (history ? yearInManga(history, shown, genresOf) : null),
    [history, shown, genresOf],
  );
  const stats = useMemo(
    () => (history && scope !== 'year' ? yearInManga(history, shown, genresOf, scope) : yearStats),
    [history, shown, genresOf, scope, yearStats],
  );

  const isBlurred = useCoverBlurCheck();
  const save = async () => {
    if (yearStats) await saveYearCard(yearStats, { isBlurred, content: kind });
  };

  const kindLower = meta.label.toLowerCase();
  const unitLower = meta.unit.toLowerCase();
  const unitsLower = meta.units.toLowerCase();
  const verbLower = meta.verb.toLowerCase();
  const verbIngLower = meta.verbIng.toLowerCase();
  const pastVerbLower = meta.pastVerb.toLowerCase();
  const periodLabel = scope === 'year' ? String(shown) : `${monthName(shown, scope)} ${shown}`;
  const activeMonths = (yearStats?.months ?? [])
    .map((count, month) => ({ count, month }))
    .filter(({ count }) => count > 0);
  const persona = stats && stats.chapters > 0 ? readerKindCopy(stats, kind) : null;
  const top = stats?.topTitles[0];
  const topMax = Math.max(1, top?.chapters ?? 1);
  const genreMax = Math.max(1, stats?.topGenres[0]?.chapters ?? 1);

  return (
    <PageShell>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedTabs
          label="Recap media type"
          options={kindOptions}
          value={kind}
          onChange={changeKind}
          size="sm"
        />
        {yearStats && yearStats.chapters > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            {years.length > 1 && (
              <SelectMenu
                label="Year"
                value={String(shown)}
                onChange={(option) => {
                  setYear(Number(option));
                  setScope('year');
                }}
                options={years.map((option) => ({
                  value: String(option),
                  label: String(option),
                }))}
                className="min-w-24"
              />
            )}
            <SelectMenu
              label="Period"
              value={String(scope)}
              onChange={(option) => setScope(option === 'year' ? 'year' : Number(option))}
              options={[
                { value: 'year', label: 'Whole year' },
                ...activeMonths.map(({ month }) => ({
                  value: String(month),
                  label: monthName(shown, month),
                })),
              ]}
              className="min-w-36"
            />
          </div>
        )}
      </div>

      {historyError ? (
        <div className="mt-8">
          <LoadError error={historyError} onRetry={() => refetch()}>
            Your {verbIngLower} history didn&apos;t load.
          </LoadError>
        </div>
      ) : !stats ? (
        <p role="status" className="mt-8 text-sm text-muted-foreground">
          Loading…
        </p>
      ) : stats.chapters === 0 ? (
        <div className="mt-8">
          <h1 className="sr-only">
            Your {periodLabel} in {kindLower}
          </h1>
          <EmptyState icon={Sparkles}>
            Nothing {pastVerbLower} in {periodLabel} yet. Your recap fills in as you {verbLower}.
          </EmptyState>
        </div>
      ) : (
        <div className="mt-6 space-y-5">
          {/* The headline: the period, who you were as a reader and the big numbers, over a
              blur of the covers you spent it with. */}
          <section
            aria-label={`Your ${periodLabel} in ${kindLower}`}
            className="relative overflow-hidden rounded-[2rem] border border-border/60 bg-card"
          >
            <div
              aria-hidden
              className="absolute inset-0 grid grid-cols-6 gap-1 opacity-30 blur-2xl"
            >
              {stats.covers.all.slice(0, 6).map((title) => (
                <YearCover key={title.title} title={title} className="h-full w-full" />
              ))}
            </div>
            <div aria-hidden className="absolute inset-0 bg-card/75" />
            <div className="relative grid gap-8 p-6 sm:p-10 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
              <div className="min-w-0">
                <p className="text-xs font-semibold uppercase tracking-[0.25em] text-primary">
                  {scope === 'year' ? meta.yearTitle : `${meta.label} recap`}
                </p>
                <h1 className="mt-3 font-display text-5xl leading-[0.95] text-foreground sm:text-7xl">
                  {scope === 'year' ? `Your ${shown}` : monthName(shown, scope)}
                  {scope !== 'year' && (
                    <span className="ml-3 align-top text-2xl text-muted-foreground sm:text-3xl">
                      {shown}
                    </span>
                  )}
                </h1>
                {persona && (
                  <p className="mt-4 max-w-xl text-base text-muted-foreground">
                    <span className="font-semibold text-foreground">{persona.name}.</span>{' '}
                    {scope === 'year' && persona.line}
                  </p>
                )}
                <dl className="mt-6 grid max-w-2xl grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4">
                  {[
                    [meta.units, stats.chapters.toLocaleString()],
                    ['Titles', stats.titles.toLocaleString()],
                    ['Hours', hoursLabel(stats)],
                    [
                      'Best streak',
                      `${stats.longestStreak} day${stats.longestStreak === 1 ? '' : 's'}`,
                    ],
                  ].map(([label, value]) => (
                    <div key={label}>
                      <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                        {label}
                      </dt>
                      <dd className="mt-1 font-display text-3xl tabular-nums text-foreground sm:text-4xl">
                        {value}
                      </dd>
                    </div>
                  ))}
                </dl>
                {scope === 'year' && (
                  <div className="mt-7 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => setStoryOpen(true)}
                      className="inline-flex h-11 items-center gap-2 rounded-full bg-primary px-5 text-sm font-semibold text-primary-foreground transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
                    >
                      <Play className="h-4 w-4 fill-current" aria-hidden /> Play your story
                    </button>
                    <button
                      type="button"
                      onClick={() => void save()}
                      className="inline-flex h-11 items-center gap-2 rounded-full border border-border/70 bg-background/60 px-5 text-sm font-medium text-foreground transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    >
                      <Download className="h-4 w-4" aria-hidden /> Save as image
                    </button>
                  </div>
                )}
              </div>
              <CoverFan
                titles={stats.covers.all.slice(0, 5)}
                size="lg"
                className="hidden lg:flex"
              />
            </div>
          </section>
          {yearStats && (
            <YearStory
              stats={yearStats}
              content={kind}
              open={storyOpen}
              onOpenChange={setStoryOpen}
            />
          )}

          <div className="grid gap-5 lg:grid-cols-3">
            <Card
              title={`${meta.verbIng} calendar`}
              icon={CalendarDays}
              // A year's 53 weeks need the full width; a month fits beside Highlights.
              className={scope === 'year' ? 'min-w-0 lg:col-span-3' : 'min-w-0 lg:col-span-2'}
            >
              <ReadingCalendar
                stats={stats}
                unitsLower={unitsLower}
                unitShort={meta.unitShort}
                onPickMonth={setScope}
              />
              {scope === 'year' && (
                <p className="mt-3 text-xs text-muted-foreground">
                  Hover a day to see what you read and when. Pick a month or a day to open that
                  month.
                </p>
              )}
            </Card>

            <Card title="Highlights" icon={Flame}>
              <ul className="space-y-4 text-sm">
                {stats.busiestDay && (
                  <li>
                    <p className="text-xs text-muted-foreground">Busiest day</p>
                    <p className="mt-0.5 font-medium text-foreground">
                      {formatDay(stats.busiestDay.date)} ·{' '}
                      <span className="tabular-nums">
                        {stats.busiestDay.chapters}{' '}
                        {stats.busiestDay.chapters === 1 ? unitLower : unitsLower}
                      </span>
                    </p>
                  </li>
                )}
                <li>
                  <p className="text-xs text-muted-foreground">Days with a {unitLower}</p>
                  <p className="mt-0.5 font-medium tabular-nums text-foreground">
                    {stats.readingDays}
                  </p>
                </li>
                <li>
                  <p className="text-xs text-muted-foreground">New to you</p>
                  <p className="mt-0.5 font-medium tabular-nums text-foreground">
                    {stats.newTitles} of {stats.titles} titles
                  </p>
                </li>
                {stats.pages > 0 && (
                  <li>
                    <p className="text-xs text-muted-foreground">Pages turned</p>
                    <p className="mt-0.5 font-medium tabular-nums text-foreground">
                      {stats.pages.toLocaleString()}
                    </p>
                  </li>
                )}
              </ul>
            </Card>

            <Card title={`Most ${pastVerbLower}`} icon={BookOpen} className="lg:col-span-2">
              <div className="grid gap-5 sm:grid-cols-[9rem_minmax(0,1fr)]">
                {top && (
                  <div className="min-w-0">
                    <div className="relative">
                      <YearCover title={top} className="aspect-[2/3] w-full shadow-xl" />
                      <span className="absolute left-2 top-2 rounded-full bg-primary px-2 py-0.5 text-xs font-bold text-primary-foreground">
                        #1
                      </span>
                    </div>
                    <p className="mt-2 line-clamp-2 text-sm font-semibold">{top.title}</p>
                    <p className="text-xs tabular-nums text-muted-foreground">
                      {top.chapters} {top.chapters === 1 ? unitLower : unitsLower}
                    </p>
                  </div>
                )}
                <ol className="space-y-3 self-start">
                  {stats.topTitles.slice(1).map((entry, index) => (
                    <li key={entry.title} className="flex items-center gap-3">
                      <span className="w-5 shrink-0 text-right text-sm font-semibold tabular-nums text-muted-foreground">
                        {index + 2}
                      </span>
                      <YearCover title={entry} className="aspect-[2/3] w-10 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">{entry.title}</p>
                        <div className="mt-1.5 flex items-center gap-2">
                          <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                            <span
                              className="block h-full rounded-full bg-primary/70"
                              style={{ width: `${(entry.chapters / topMax) * 100}%` }}
                            />
                          </span>
                          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                            {entry.chapters}
                          </span>
                        </div>
                      </div>
                    </li>
                  ))}
                </ol>
              </div>
            </Card>

            <Card title="Top genres" icon={Layers}>
              {stats.topGenres.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  Genres come from library titles; none of this period&apos;s {verbIngLower} has
                  them.
                </p>
              ) : (
                <ol className="space-y-3">
                  {stats.topGenres.map((entry) => (
                    <li key={entry.genre}>
                      <div className="flex justify-between gap-3 text-sm">
                        <span className="truncate font-medium">{entry.genre}</span>
                        <span className="tabular-nums text-muted-foreground">{entry.chapters}</span>
                      </div>
                      <span className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-muted">
                        <span
                          className="block h-full rounded-full bg-primary/70"
                          style={{ width: `${(entry.chapters / genreMax) * 100}%` }}
                        />
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </Card>

            <Card title={`When you ${verbLower}`} icon={Clock} className="lg:col-span-3">
              <HourStrip hours={stats.hoursOfDay} />
            </Card>
          </div>

          {scope !== 'year' && (
            <button
              type="button"
              onClick={() => setScope('year')}
              className="inline-flex items-center gap-2 text-sm font-medium text-primary hover:underline"
            >
              <Undo2 className="h-4 w-4" aria-hidden /> Back to all of {shown}
            </button>
          )}
        </div>
      )}
    </PageShell>
  );
}
