'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { CalendarDays } from 'lucide-react';
import { getReleaseEstimates, type ReleaseEstimate } from '@projekt-manga/api-client';
import { metaOf, titleHref } from '@/lib/content-kinds';
import { Calendar } from '@/components/ui/calendar';
import { Cover } from '@/components/cover';
import { EmptyState, PageHeader, PageShell, RowList } from '@/components/page-shell';
import { RowListSkeleton } from '@/components/skeletons';
import { useMangaLibrary } from '@/lib/library-store';
import { LoadError } from '@/components/load-error';
import { isAborted } from '@/lib/report-error';
import { useScrollBehavior } from '@/lib/scroll';
import { dayKey, groupUpcoming } from '@/lib/upcoming';

const dayLabel = (date: Date | null) =>
  date
    ? date.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
    : 'Overdue';

const cadence = (days: number) =>
  days === 1 ? 'Daily' : days === 7 ? 'Weekly' : `About every ${Math.round(days)} days`;

export function UpcomingPageClient() {
  const {
    manga: library,
    loading: libraryLoading,
    error: libraryError,
    refresh: refreshLibrary,
  } = useMangaLibrary();
  const [estimates, setEstimates] = useState<ReleaseEstimate[] | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const scrollBehavior = useScrollBehavior();

  useEffect(() => {
    const controller = new AbortController();
    setFailure(null);
    getReleaseEstimates(controller.signal)
      .then(setEstimates)
      .catch((error) => {
        // The page explains the failure itself; a toast would say it twice.
        if (!isAborted(error)) setFailure(error);
      });
    return () => controller.abort();
  }, [attempt]);

  // Estimates are matched to library titles, so a library that didn't load leaves
  // nothing to show either way — that must not read as "nothing to predict".
  const loadError = failure ?? (library.length === 0 ? libraryError : null);
  const retry = () => {
    if (failure) setAttempt((n) => n + 1);
    if (libraryError) return refreshLibrary();
  };

  const days = useMemo(
    () => (estimates ? groupUpcoming(library, estimates) : []),
    [library, estimates],
  );
  const expectedDays = days.flatMap((day) => (day.date ? [day.date] : []));

  return (
    <PageShell>
      <PageHeader
        title="Upcoming"
        description="Expected release days, estimated from each title's recent chapters and episodes."
      />

      {loadError ? (
        <div className="mt-8">
          <LoadError error={loadError} onRetry={retry}>
            Release estimates didn&apos;t load. They need the library server, so they aren&apos;t
            available offline.
          </LoadError>
        </div>
      ) : estimates === null || libraryLoading ? (
        <div className="mt-8" role="status" aria-label="Loading upcoming releases">
          <RowListSkeleton count={4} />
        </div>
      ) : days.length === 0 ? (
        <div className="mt-8">
          <EmptyState icon={CalendarDays}>
            Nothing to predict yet. A title needs at least three dated releases before its next
            release can be estimated.
          </EmptyState>
        </div>
      ) : (
        <div className="mt-8 grid gap-6 lg:grid-cols-[auto_1fr]">
          <Calendar
            className="mx-auto h-fit rounded-2xl border border-border/60 bg-surface/40 lg:mx-0"
            modifiers={{ expected: expectedDays }}
            modifiersClassNames={{ expected: 'font-semibold text-primary' }}
            onDayClick={(date) =>
              document
                .getElementById(`upcoming-${dayKey(date)}`)
                ?.scrollIntoView({ behavior: scrollBehavior, block: 'start' })
            }
          />
          <div className="min-w-0 space-y-6">
            {days.map((day) => (
              <section
                key={day.key}
                id={`upcoming-${day.key}`}
                aria-label={dayLabel(day.date)}
                className="scroll-mt-20"
              >
                <h2 className="mb-2 text-sm font-semibold">{dayLabel(day.date)}</h2>
                <RowList>
                  {day.entries.map(({ manga, estimate }) => (
                    <li key={manga.id}>
                      <Link
                        href={titleHref(manga)}
                        className="flex items-center gap-3 p-3 transition hover:bg-accent/40"
                      >
                        <Cover
                          sourceId={manga.source}
                          mangaId={manga.id}
                          src={manga.thumbnailUrl}
                          alt=""
                          className="h-14 w-10 shrink-0"
                        />
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium">{manga.title}</div>
                          <div className="truncate text-xs text-muted-foreground">
                            {cadence(estimate.interval_days)} · last{' '}
                            {metaOf(manga).unit.toLowerCase()}{' '}
                            {new Date(estimate.last_chapter_at).toLocaleDateString()}
                          </div>
                        </div>
                      </Link>
                    </li>
                  ))}
                </RowList>
              </section>
            ))}
          </div>
        </div>
      )}
    </PageShell>
  );
}
