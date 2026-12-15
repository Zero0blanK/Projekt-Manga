'use client';

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { SelectMenu } from '@/components/ui/select-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { Download, Play, Sparkles } from 'lucide-react';
import { type HistoryEntry } from '@projekt-manga/api-client';
import { CONTENT_KIND_VALUES, isContentKind, type ContentKind } from '@projekt-manga/types';
import { KIND_META, kindOf, sourceKindOf } from '@/lib/content-kinds';
import { historyEntryKind } from '@/lib/history-navigation';
import { SegmentedTabs, type SegmentedTabOption } from '@/components/media';
import { EmptyState, PageShell } from '@/components/page-shell';
import { useMangaLibrary, useSources } from '@/lib/library-store';
import { LoadError } from '@/components/load-error';
import { historyYears, yearInManga, type YearTitle } from '@/lib/reading-stats';
import { useHistory } from '@/lib/shared-queries';
import { hoursLabel, periodLabel, readerKindCopy, saveYearCard } from '@/lib/year-card';
import { YearStory } from '@/components/year/year-story';
import { CoverFan, YearCover } from '@/components/year/year-cover';
import { PeriodTimeline, type Scope } from '@/components/year/period-timeline';
import { ReadingCalendar } from '@/components/year/reading-calendar';
import { useCoverBlurCheck } from '@/components/discover/cover-privacy-provider';
import { toast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';

const monthName = (year: number, month: number) =>
  new Date(year, month).toLocaleDateString(undefined, { month: 'long' });

const formatDay = (key: string) =>
  new Date(`${key}T00:00:00`).toLocaleDateString(undefined, { month: 'long', day: 'numeric' });

function Card({
  title,
  children,
  className,
}: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      aria-label={title}
      className={cn('min-w-0 rounded-3xl border border-border/60 bg-card/70 p-5 sm:p-6', className)}
    >
      <h2 className="font-display text-2xl text-foreground">{title}</h2>
      <div className="mt-4">{children}</div>
    </section>
  );
}

/** One line of the highlights; with `onOpen`, a way into the month it is about. */
function Fact({ label, value, onOpen }: { label: string; value: ReactNode; onOpen?: () => void }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 font-medium tabular-nums text-foreground">
        {onOpen ? (
          <button
            type="button"
            onClick={onOpen}
            className="rounded text-left underline decoration-primary/50 underline-offset-4 transition hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            {value}
          </button>
        ) : (
          value
        )}
      </dd>
    </div>
  );
}

/** Reading by hour of day, a bar an hour. */
function HourBars({ hours }: { hours: number[] }) {
  const max = Math.max(1, ...hours);
  const peak = hours.indexOf(Math.max(...hours));
  const hourLabel = (hour: number) =>
    new Date(2000, 0, 1, hour).toLocaleTimeString(undefined, { hour: 'numeric' });
  return (
    <div>
      <p className="text-sm text-muted-foreground">
        Busiest around <span className="font-medium text-foreground">{hourLabel(peak)}</span>
      </p>
      <div className="mt-4 flex h-24 items-end gap-[3px]" role="list">
        {hours.map((count, hour) => (
          <div
            key={hour}
            role="listitem"
            aria-label={`${hourLabel(hour)}: ${count}`}
            title={`${hourLabel(hour)}: ${count}`}
            className="flex h-full flex-1 items-end"
          >
            <span
              className={cn(
                'block w-full rounded-t-sm',
                !count ? 'bg-muted-foreground/30' : hour === peak ? 'bg-primary' : 'bg-primary/45',
              )}
              style={{ height: count ? `${Math.max(6, (count / max) * 100)}%` : 2 }}
            />
          </div>
        ))}
      </div>
      <div aria-hidden className="mt-2 grid grid-cols-4 text-[11px] text-muted-foreground">
        {[0, 6, 12, 18].map((hour) => (
          <span key={hour}>{hourLabel(hour)}</span>
        ))}
      </div>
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
  const [saving, setSaving] = useState(false);

  // The kind and period live in the address, so a reload or a shared link opens the same recap.
  const syncFromLocation = useCallback(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const raw = params.get('kind');
    setKind(isContentKind(raw) ? raw : CONTENT_KIND_VALUES[0]);
    const month = Number(params.get('month'));
    setYear(Number(params.get('year')) || null);
    setScope(Number.isInteger(month) && month >= 1 && month <= 12 ? month - 1 : 'year');
  }, []);

  useEffect(() => {
    syncFromLocation();
    window.addEventListener('popstate', syncFromLocation);
    return () => window.removeEventListener('popstate', syncFromLocation);
  }, [syncFromLocation]);

  const openPeriod = (nextYear: number, nextScope: Scope) => {
    setYear(nextYear);
    setScope(nextScope);
    const search = new URLSearchParams(window.location.search);
    search.set('year', String(nextYear));
    if (nextScope === 'year') search.delete('month');
    else search.set('month', String(nextScope + 1));
    window.history.replaceState(null, '', `${window.location.pathname}?${search.toString()}`);
  };

  const changeKind = (next: ContentKind) => {
    if (next === kind) return;
    setKind(next);
    setYear(null);
    setScope('year');
    if (typeof window !== 'undefined') {
      const search = new URLSearchParams(window.location.search);
      search.set('kind', next);
      search.delete('year');
      search.delete('month');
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
  const shown =
    (year !== null && years.includes(year) ? year : years[0]) ?? new Date().getFullYear();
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
  // A month the address names but nothing was read in falls back to its year.
  const period: Scope = scope !== 'year' && yearStats?.months[scope] ? scope : 'year';
  const stats = useMemo(
    () =>
      history && period !== 'year' ? yearInManga(history, shown, genresOf, period) : yearStats,
    [history, shown, genresOf, period, yearStats],
  );

  const isBlurred = useCoverBlurCheck();
  const save = () => {
    if (!stats) return;
    setSaving(true);
    void saveYearCard(stats, { isBlurred, content: kind })
      .catch(() =>
        toast({
          variant: 'destructive',
          description: "Couldn't save the recap image — try again.",
        }),
      )
      .finally(() => setSaving(false));
  };

  const shelf = period === 'year';
  const kindLower = meta.label.toLowerCase();
  const unitLower = meta.unit.toLowerCase();
  const unitsLower = meta.units.toLowerCase();
  const verbLower = meta.verb.toLowerCase();
  const verbIngLower = meta.verbIng.toLowerCase();
  const pastVerbLower = meta.pastVerb.toLowerCase();
  const units = (count: number) =>
    `${count.toLocaleString()} ${count === 1 ? unitLower : unitsLower}`;
  const label = stats ? periodLabel(stats) : String(shown);
  const pickMonth = (month: number) => {
    if (yearStats?.months[month]) openPeriod(shown, month);
  };
  const persona = stats && stats.chapters > 0 ? readerKindCopy(stats, kind) : null;
  const genreMax = Math.max(1, stats?.topGenres[0]?.chapters ?? 1);
  const months = yearStats?.months ?? [];
  const biggestMonth = months.indexOf(Math.max(...months));
  // A month still going isn't compared: it would always come out behind.
  const today = new Date();
  const ongoing = shown === today.getFullYear() && period === today.getMonth();
  const before = period !== 'year' && period > 0 && !ongoing ? months[period - 1] : 0;
  const change = before && stats ? stats.chapters - before : 0;
  const titleHref = (title: YearTitle) =>
    title.manga_id && libraryKinds.has(title.manga_id) ? meta.detailHref(title.manga_id) : null;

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
        {years.length > 1 && (
          <SelectMenu
            label="Year"
            value={String(shown)}
            onChange={(option) => openPeriod(Number(option), 'year')}
            options={years.map((option) => ({ value: String(option), label: String(option) }))}
            className="min-w-24"
          />
        )}
      </div>

      {historyError ? (
        <div className="mt-8">
          <LoadError error={historyError} onRetry={() => refetch()}>
            Your {verbIngLower} history didn&apos;t load.
          </LoadError>
        </div>
      ) : !stats ? (
        <div role="status" className="mt-6 space-y-5">
          <span className="sr-only">Loading…</span>
          <Skeleton className="h-[30rem] rounded-[2rem]" />
          <Skeleton className="h-60 rounded-3xl" />
        </div>
      ) : stats.chapters === 0 ? (
        <div className="mt-8">
          <h1 className="sr-only">
            Your {label} in {kindLower}
          </h1>
          <EmptyState icon={Sparkles}>
            Nothing {pastVerbLower} in {label} yet. Your recap fills in as you {verbLower}.
          </EmptyState>
        </div>
      ) : (
        <div className="mt-6 space-y-5">
          {/* The headline: the period, who you were as a reader and the big numbers, over a
              blur of the covers you spent it with. */}
          <section
            aria-label={`Your ${label} in ${kindLower}`}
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
            <div
              key={label}
              className="relative grid gap-8 p-6 pb-0 motion-safe:animate-in motion-safe:fade-in motion-safe:duration-300 sm:p-10 sm:pb-0 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center"
            >
              <div className="min-w-0">
                <h1 className="font-display text-5xl leading-none text-foreground sm:text-7xl">
                  {period === 'year' ? (
                    `Your ${shown}`
                  ) : (
                    <>
                      {monthName(shown, period)}{' '}
                      <span className="text-muted-foreground">{shown}</span>
                    </>
                  )}
                  <span className="sr-only"> in {kindLower}</span>
                </h1>
                {persona && (
                  <p className="mt-4 max-w-xl text-base text-muted-foreground sm:min-h-12">
                    <span className="font-semibold text-foreground">{persona.name}.</span>{' '}
                    {persona.line}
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
                  ].map(([name, value]) => (
                    <div key={name}>
                      <dt className="text-sm text-muted-foreground">{name}</dt>
                      <dd className="mt-1 font-display text-3xl tabular-nums text-foreground sm:text-4xl">
                        {value}
                      </dd>
                    </div>
                  ))}
                </dl>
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
                    onClick={save}
                    disabled={saving}
                    className="inline-flex h-11 items-center gap-2 rounded-full border border-border/70 bg-background/60 px-5 text-sm font-medium text-foreground transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-60"
                  >
                    <Download className="h-4 w-4" aria-hidden />{' '}
                    {saving ? 'Saving…' : 'Save as image'}
                  </button>
                </div>
              </div>
              <CoverFan
                titles={stats.covers.all.slice(0, 5)}
                size="lg"
                className="hidden lg:flex"
              />
            </div>
            <div className="relative p-6 pt-5 sm:px-10 sm:pb-7">
              <PeriodTimeline
                months={months}
                year={shown}
                scope={period}
                onChange={(next) => openPeriod(shown, next)}
                unitLower={unitLower}
                unitsLower={unitsLower}
              />
            </div>
          </section>
          <YearStory stats={stats} content={kind} open={storyOpen} onOpenChange={setStoryOpen} />

          <section aria-label="Highlights" className="px-6 py-2 sm:px-10">
            <dl className="grid grid-cols-2 gap-x-6 gap-y-5 text-sm sm:grid-cols-3 lg:grid-cols-5">
              {period === 'year' ? (
                <Fact
                  label="Biggest month"
                  value={`${monthName(shown, biggestMonth)}, ${units(months[biggestMonth])}`}
                  onOpen={() => pickMonth(biggestMonth)}
                />
              ) : (
                before > 0 && (
                  <Fact
                    label={`Compared with ${monthName(shown, period - 1)}`}
                    value={
                      change === 0
                        ? `The same, ${units(before)}`
                        : `${units(Math.abs(change))} ${change > 0 ? 'more' : 'fewer'}`
                    }
                  />
                )
              )}
              {stats.busiestDay && (
                <Fact
                  label="Busiest day"
                  value={`${formatDay(stats.busiestDay.date)}, ${units(stats.busiestDay.chapters)}`}
                  onOpen={
                    period === 'year'
                      ? () => pickMonth(Number(stats.busiestDay!.date.slice(5, 7)) - 1)
                      : undefined
                  }
                />
              )}
              <Fact label={`Days you ${pastVerbLower}`} value={stats.readingDays} />
              <Fact label="New to you" value={`${stats.newTitles} of ${stats.titles} titles`} />
              {stats.pages > 0 && (
                <Fact label="Pages turned" value={stats.pages.toLocaleString()} />
              )}
            </dl>
          </section>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
            <Card
              title={`${meta.verbIng} calendar`}
              // A year's 53 weeks need the full width; a month leaves room beside it.
              className={period === 'year' ? 'lg:col-span-3' : 'lg:col-span-2'}
            >
              <ReadingCalendar
                stats={stats}
                unitLower={unitLower}
                unitsLower={unitsLower}
                unitShort={meta.unitShort}
                doneLower={pastVerbLower}
                onPickMonth={pickMonth}
              />
            </Card>

            <Card title={`Most ${pastVerbLower}`} className={shelf ? 'lg:col-span-2' : undefined}>
              {/* A shelf with the favourite standing tallest; a list on a phone and beside a month. */}
              <ol
                className={cn(
                  'flex flex-col gap-4',
                  shelf && 'sm:grid sm:grid-cols-[1.5fr_repeat(4,1fr)] sm:items-end sm:gap-5',
                )}
              >
                {stats.topTitles.map((entry, index) => {
                  const href = titleHref(entry);
                  return (
                    <li
                      key={entry.title}
                      className={cn(
                        'relative flex min-w-0 items-center gap-4',
                        shelf && 'sm:block',
                      )}
                    >
                      <YearCover
                        title={entry}
                        className={cn(
                          'aspect-[2/3] shrink-0 shadow-lg',
                          index === 0 ? 'w-24' : 'w-14',
                          shelf && 'sm:w-full',
                        )}
                      />
                      <div className={cn('min-w-0 flex-1', shelf && 'sm:mt-3')}>
                        {/* Two lines kept for every name, so the covers share a base line. */}
                        <p
                          className={cn('line-clamp-2 text-sm font-medium', shelf && 'sm:min-h-10')}
                        >
                          <span className="tabular-nums text-muted-foreground">{index + 1}.</span>{' '}
                          {href ? (
                            <Link
                              href={href}
                              className="after:absolute after:inset-0 hover:underline focus-visible:outline-none focus-visible:after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-primary"
                            >
                              {entry.title}
                            </Link>
                          ) : (
                            entry.title
                          )}
                        </p>
                        <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                          {units(entry.chapters)}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ol>
            </Card>

            <div
              className={cn(
                'grid min-w-0 grid-cols-1 gap-5',
                shelf ? 'content-start' : 'lg:col-span-3 lg:grid-cols-3',
              )}
            >
              <Card title="Top genres">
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
                          <span className="tabular-nums text-muted-foreground">
                            {entry.chapters}
                          </span>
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
              <Card title={`When you ${verbLower}`} className={shelf ? undefined : 'lg:col-span-2'}>
                <HourBars hours={stats.hoursOfDay} />
              </Card>
            </div>
          </div>
        </div>
      )}
    </PageShell>
  );
}
