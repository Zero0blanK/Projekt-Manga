'use client';

import { useEffect, useMemo, useState } from 'react';
import { SelectMenu } from '@/components/ui/select-menu';
import { Download, Play, Sparkles } from 'lucide-react';
import { type HistoryEntry } from '@projekt-manga/api-client';
import { EmptyState, PageHeader, PageShell } from '@/components/page-shell';
import { useMangaLibrary } from '@/lib/library-store';
import { LoadError } from '@/components/load-error';
import { historyYears, yearInManga, type YearInManga } from '@/lib/reading-stats';
import { useHistory } from '@/lib/shared-queries';
import { hoursLabel, saveYearCard } from '@/lib/year-card';
import { YearStory } from '@/components/year/year-story';
import { CoverFan, YearCover } from '@/components/year/year-cover';
import { useCoverBlurCheck } from '@/components/discover/cover-privacy-provider';

const MONTHS = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];

const formatDay = (key: string) =>
  new Date(`${key}T00:00:00`).toLocaleDateString(undefined, { month: 'long', day: 'numeric' });

/** "Your year in manga": a yearly summary of the reading history, made on this device. */
export function YearInMangaClient() {
  const { manga: library } = useMangaLibrary();
  const { data, error: historyError, refetch } = useHistory();
  const history: HistoryEntry[] | null = data ?? null;
  const [year, setYear] = useState<number | null>(null);
  const [storyOpen, setStoryOpen] = useState(false);

  const years = useMemo(() => (history ? historyYears(history) : []), [history]);
  const shown = year ?? years[0] ?? new Date().getFullYear();
  const stats = useMemo(() => {
    if (!history) return null;
    const tagsById = new Map(library.map((manga) => [manga.id, manga.tags]));
    const tagsBySlug = new Map(
      library.map((manga) => [`${manga.source}:${manga.slug}`, manga.tags]),
    );
    return yearInManga(
      history,
      shown,
      (entry) =>
        (entry.manga_id && tagsById.get(entry.manga_id)) ||
        tagsBySlug.get(`${(entry as HistoryEntry).source}:${entry.manga_slug}`) ||
        [],
    );
  }, [history, library, shown]);

  const isBlurred = useCoverBlurCheck();
  const save = async () => {
    if (stats) await saveYearCard(stats, { isBlurred });
  };

  return (
    <PageShell>
      <PageHeader
        title={`Your ${shown} in manga`}
        description="Made on this device from your reading history. Nothing is uploaded."
        actions={
          stats && stats.chapters > 0 ? (
            <div className="flex items-center gap-2">
              {years.length > 1 && (
                <SelectMenu
                  label="Year"
                  value={String(shown)}
                  onChange={(option) => setYear(Number(option))}
                  options={years.map((option) => ({
                    value: String(option),
                    label: String(option),
                  }))}
                  className="min-w-24"
                />
              )}
              <button
                type="button"
                onClick={() => void save()}
                className="inline-flex h-9 items-center gap-2 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground"
              >
                <Download className="h-4 w-4" /> Save as image
              </button>
            </div>
          ) : undefined
        }
      />
      {historyError ? (
        <div className="mt-8">
          <LoadError error={historyError} onRetry={() => refetch()}>
            Your reading history didn&apos;t load.
          </LoadError>
        </div>
      ) : !stats ? (
        <p role="status" className="mt-8 text-sm text-muted-foreground">
          Loading…
        </p>
      ) : stats.chapters === 0 ? (
        <div className="mt-8">
          <EmptyState icon={Sparkles}>
            Nothing read in {shown} yet. Your year fills in as you read.
          </EmptyState>
        </div>
      ) : (
        <div className="mt-8 space-y-8">
          {/* The year as a story: one finding per screen, ending on a card to save. */}
          <button
            type="button"
            onClick={() => setStoryOpen(true)}
            className="group flex w-full items-center justify-between gap-6 rounded-2xl border border-border/60 bg-surface/40 px-6 py-6 text-left transition hover:border-border hover:bg-surface/70 sm:px-8 sm:py-8"
          >
            <span className="min-w-0">
              <span className="block text-xs font-semibold uppercase tracking-[0.2em] text-primary">
                Your year in manga
              </span>
              <span className="mt-2 block font-display text-4xl leading-none sm:text-6xl">
                {shown}, as a story
              </span>
              <span className="mt-3 block text-sm text-muted-foreground">
                {stats.chapters.toLocaleString()} chapters · {stats.titles.toLocaleString()} titles
              </span>
            </span>
            <CoverFan
              titles={stats.covers.all.slice(0, 3)}
              size="sm"
              className="ml-auto hidden pr-2 sm:flex"
            />
            <span className="grid h-14 w-14 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground transition group-hover:scale-105">
              <Play className="h-7 w-7 translate-x-0.5" aria-hidden />
              <span className="sr-only">Play</span>
            </span>
          </button>
          <YearStory stats={stats} open={storyOpen} onOpenChange={setStoryOpen} />
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              ['Chapters', stats.chapters],
              ['Titles', stats.titles],
              ['Hours read', hoursLabel(stats)],
              [
                'Longest streak',
                `${stats.longestStreak} day${stats.longestStreak === 1 ? '' : 's'}`,
              ],
            ].map(([label, value]) => (
              <div key={label} className="rounded-2xl border border-border/60 bg-surface/40 p-4">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="mt-1 text-3xl font-semibold tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          <section aria-labelledby="year-months">
            <h2 id="year-months" className="text-sm font-semibold">
              Chapters by month
            </h2>
            {/* Each month's column fills the chart's height, so its bar's percentage has a
                height to be a share of; on a column sized by its content it came out as 0. */}
            <div className="mt-3 flex h-40 gap-2" role="list">
              {stats.months.map((count, index) => {
                const max = Math.max(1, ...stats.months);
                return (
                  <div
                    key={index}
                    role="listitem"
                    aria-label={`${new Date(stats.year, index).toLocaleDateString(undefined, { month: 'long' })}: ${count}`}
                    className="flex h-full min-w-0 flex-1 flex-col items-center gap-1"
                  >
                    <div className="flex min-h-0 w-full flex-1 flex-col items-center justify-end gap-1">
                      {count > 0 && (
                        <span
                          aria-hidden
                          className="text-[10px] tabular-nums text-muted-foreground"
                        >
                          {count}
                        </span>
                      )}
                      <div
                        className="w-full rounded-t bg-primary/80"
                        style={{ height: `${count ? Math.max(4, (count / max) * 85) : 0}%` }}
                      />
                    </div>
                    <span className="text-xs text-muted-foreground">{MONTHS[index]}</span>
                  </div>
                );
              })}
            </div>
          </section>
          <section aria-labelledby="year-titles">
            <h2 id="year-titles" className="text-sm font-semibold">
              Most read
            </h2>
            <ol className="mt-3 grid grid-cols-3 gap-3 sm:grid-cols-5">
              {stats.topTitles.map((entry, index) => (
                <li key={entry.title} className="min-w-0">
                  <div className="relative">
                    <YearCover title={entry} className="aspect-[2/3] w-full" />
                    <span className="absolute left-1.5 top-1.5 grid h-6 w-6 place-items-center rounded-full bg-background/90 text-xs font-semibold tabular-nums">
                      {index + 1}
                    </span>
                  </div>
                  <p className="mt-1.5 truncate text-sm font-medium">{entry.title}</p>
                  <p className="text-xs tabular-nums text-muted-foreground">
                    {entry.chapters} chapter{entry.chapters === 1 ? '' : 's'}
                  </p>
                </li>
              ))}
            </ol>
          </section>
          <div className="grid gap-6 sm:grid-cols-2">
            <section aria-labelledby="year-genres">
              <h2 id="year-genres" className="text-sm font-semibold">
                Top genres
              </h2>
              {stats.topGenres.length === 0 ? (
                <p className="mt-2 text-sm text-muted-foreground">
                  Genres come from library titles; none of this year&apos;s reading has them.
                </p>
              ) : (
                <ol className="mt-2 space-y-1 text-sm">
                  {stats.topGenres.map((entry) => (
                    <li key={entry.genre} className="flex justify-between gap-3">
                      <span className="truncate">{entry.genre}</span>
                      <span className="tabular-nums text-muted-foreground">{entry.chapters}</span>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </div>
          {stats.busiestDay && (
            <p className="text-sm text-muted-foreground">
              Busiest day: {formatDay(stats.busiestDay.date)}, with {stats.busiestDay.chapters}{' '}
              chapter{stats.busiestDay.chapters === 1 ? '' : 's'}.
            </p>
          )}
        </div>
      )}
    </PageShell>
  );
}
