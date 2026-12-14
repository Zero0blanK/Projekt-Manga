'use client';

import { useState } from 'react';
import Link from 'next/link';
import { BellOff, Check, CheckCheck, Circle, CircleCheck } from 'lucide-react';
import { buildApiUrl } from '@projekt-manga/api-client';
import { CONTENT_KIND_VALUES, type ContentKind } from '@projekt-manga/types';
import { KIND_META } from '@/lib/content-kinds';
import { formatRelative } from '@/lib/manga-data';
import { useLibraryState, libraryActions, applyLibraryAction } from '@/lib/library-store';
import {
  useRecentChapters,
  groupChaptersByManga,
  groupUpdatesByDay,
  newUnitHref,
  newUnitsLabel,
  nextUnit,
  type MangaUpdate,
} from '@/lib/notifications-store';
import { cn } from '@/lib/utils';
import { Cover } from '@/components/cover';
import { SegmentedTabs } from '@/components/media';
import { EmptyState, RowList } from '@/components/page-shell';
import { LoadError } from '@/components/load-error';
import { RowListSkeleton } from '@/components/skeletons';

/** Chapters shown on a row before the rest go behind a "+12" button. */
const VISIBLE_UNITS = 8;

/** Marking it seen is incidental to following the link, so it stays fire-and-forget — but it
 * still routes through `applyLibraryAction` so a failed write rolls back and says so,
 * instead of becoming an unhandled rejection as the route changes underneath it. */
const markSeen = (mangaId: string) =>
  applyLibraryAction(
    libraryActions.markNotificationRead(mangaId),
    "Couldn't mark this update as seen.",
  );

/** One title's worth of new chapters, each of them a link, oldest first. */
function UpdateRow({ update, unseen }: { update: MangaUpdate; unseen: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const meta = KIND_META[update.kind];
  const next = nextUnit(update);
  const units = [...update.chapters].reverse();
  const shown = showAll ? units : units.slice(0, VISIBLE_UNITS);
  const hidden = units.length - shown.length;
  const toggleLabel = unseen ? 'Mark as seen' : 'Mark as not seen';

  return (
    <li
      className={cn(
        'grid grid-cols-[3.5rem_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-3 p-4 transition hover:bg-accent/30 lg:grid-cols-[3.5rem_minmax(0,1fr)_minmax(0,1.2fr)_9rem_auto]',
        unseen && 'bg-primary/[0.05]',
      )}
    >
      <Cover
        sourceId={update.sourceId}
        mangaId={update.mangaId}
        src={buildApiUrl(`/cache/thumbnail/${encodeURIComponent(update.mangaId)}`)}
        alt=""
        className="h-20 w-14"
      />

      <div className="min-w-0">
        <Link
          href={meta.detailHref(update.mangaId)}
          onClick={() => markSeen(update.mangaId)}
          className={cn(
            'line-clamp-2 text-sm hover:text-primary',
            unseen ? 'font-semibold text-foreground' : 'font-medium text-muted-foreground',
          )}
        >
          {unseen && (
            <span className="mr-2 inline-block h-2 w-2 rounded-full bg-primary align-middle">
              <span className="sr-only">New: </span>
            </span>
          )}
          {update.title}
        </Link>
        <p className="mt-1 truncate text-xs text-muted-foreground">
          {newUnitsLabel(update)}
          {update.fetchedAt ? `, ${formatRelative(update.fetchedAt)}` : ''}
        </p>
      </div>

      {/* On a phone the chapters and the button share a second line; wide screens give each
          its own column, so they line up down the list. */}
      <div className="col-span-3 flex items-end justify-between gap-3 lg:contents">
        {/* One new chapter is the button beside it; the list keeps its column, unseen. */}
        <ul
          aria-label={`New ${meta.units.toLowerCase()}`}
          className={cn(
            'flex min-w-0 flex-wrap gap-1.5',
            shown.length === 1 && hidden === 0 && 'invisible',
          )}
        >
          {shown.map((chapter) => {
            const label = `${meta.unit} ${chapter.chapter_number}`;
            const name = chapter.name && chapter.name !== label ? chapter.name : null;
            return (
              <li key={chapter.id} className="min-w-0 max-w-full">
                <Link
                  href={newUnitHref(update, chapter)}
                  onClick={() => markSeen(update.mangaId)}
                  title={name ? `${label}: ${name}` : label}
                  aria-label={`${label}${chapter.is_read ? `, ${meta.pastVerb.toLowerCase()}` : ''}`}
                  className={cn(
                    'flex h-8 min-w-9 items-center justify-center gap-1 rounded-md border px-2 text-xs tabular-nums transition hover:border-primary hover:text-primary pointer-coarse:h-11 pointer-coarse:min-w-11',
                    chapter.is_read
                      ? 'border-transparent text-muted-foreground'
                      : 'border-border bg-background/60 font-medium text-foreground',
                  )}
                >
                  {chapter.is_read && <Check className="h-3 w-3 shrink-0" aria-hidden />}
                  {chapter.chapter_number}
                </Link>
              </li>
            );
          })}
          {hidden > 0 && (
            <li>
              <button
                type="button"
                onClick={() => setShowAll(true)}
                aria-label={`Show ${hidden} more ${meta.units.toLowerCase()}`}
                className="h-8 min-w-9 rounded-md px-2 text-xs font-medium tabular-nums text-primary transition hover:bg-accent pointer-coarse:h-11 pointer-coarse:min-w-11"
              >
                +{hidden}
              </button>
            </li>
          )}
        </ul>

        <Link
          href={newUnitHref(update, next)}
          onClick={() => markSeen(update.mangaId)}
          className={cn(
            'flex h-9 shrink-0 items-center justify-center whitespace-nowrap rounded-full px-4 text-xs font-semibold transition pointer-coarse:h-11',
            next.is_read
              ? 'border border-border text-muted-foreground hover:text-foreground'
              : 'bg-primary/15 text-primary hover:bg-primary/25',
          )}
        >
          {meta.verb} {meta.unitShort} {next.chapter_number}
        </Link>
      </div>

      <button
        type="button"
        onClick={() =>
          unseen
            ? markSeen(update.mangaId)
            : applyLibraryAction(
                libraryActions.markNotificationUnread(update.mangaId),
                "Couldn't mark this update as not seen.",
              )
        }
        aria-label={`${toggleLabel}: ${update.title}`}
        title={toggleLabel}
        className="col-start-3 row-start-1 grid h-9 w-9 place-items-center self-start rounded-lg text-muted-foreground transition hover:bg-accent hover:text-foreground pointer-coarse:size-11 lg:col-start-5 lg:self-center"
      >
        {unseen ? <Circle className="h-4 w-4" /> : <CircleCheck className="h-4 w-4" />}
      </button>
    </li>
  );
}

/**
 * New chapters, bucketed by when the update run fetched them. `fetched_at` is the useful
 * axis here — it's "when this became new to you", whereas a chapter's own release date can
 * be years old the first time a source is scraped.
 */
export function ChapterUpdates() {
  const { chapters, loading, error, refresh } = useRecentChapters();
  const { readNotifications } = useLibraryState();
  const [show, setShow] = useState<'all' | 'unseen'>('all');
  const [kind, setKind] = useState<'all' | ContentKind>('all');

  const updates = groupChaptersByManga(chapters);

  if (updates.length === 0) {
    if (loading) return <RowListSkeleton count={6} />;
    if (error) {
      return (
        <LoadError error={error} onRetry={refresh}>
          New chapters didn&apos;t load.
        </LoadError>
      );
    }
    return (
      <EmptyState icon={BellOff}>
        No new chapters yet. Use the update button above to check your sources.
      </EmptyState>
    );
  }

  const kinds = CONTENT_KIND_VALUES.filter((k) => updates.some((u) => u.kind === k));
  const inKind =
    kinds.length > 1 && kind !== 'all' ? updates.filter((u) => u.kind === kind) : updates;
  const isUnseen = (update: MangaUpdate) => !readNotifications.includes(update.mangaId);
  const unseen = inKind.filter(isUnseen);
  const days = groupUpdatesByDay(show === 'unseen' ? unseen : inKind);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedTabs<'all' | 'unseen'>
          label="Show"
          size="sm"
          value={show}
          onChange={setShow}
          options={[
            { value: 'all', label: 'All', count: inKind.length },
            { value: 'unseen', label: 'Not seen', count: unseen.length },
          ]}
        />
        {kinds.length > 1 && (
          <SegmentedTabs<'all' | ContentKind>
            label="Type"
            size="sm"
            className="max-sm:order-last"
            value={kind}
            onChange={setKind}
            options={[
              { value: 'all', label: 'Everything' },
              ...kinds.map((k) => ({
                value: k,
                label: KIND_META[k].label,
                icon: KIND_META[k].icon,
              })),
            ]}
          />
        )}
        {unseen.length > 0 && (
          <button
            type="button"
            onClick={() =>
              applyLibraryAction(
                libraryActions.markAllNotificationsRead(unseen.map((u) => u.mangaId)),
                "Couldn't mark every update as seen.",
              )
            }
            className="ml-auto flex h-9 items-center gap-2 rounded-lg px-3 text-xs font-medium text-muted-foreground transition hover:bg-accent hover:text-foreground pointer-coarse:h-11"
          >
            <CheckCheck className="h-4 w-4" /> Mark all as seen
          </button>
        )}
      </div>

      {days.length === 0 && (
        <EmptyState icon={CheckCheck}>
          You&apos;re up to date.
          <button
            type="button"
            onClick={() => setShow('all')}
            className="mt-3 block w-full text-xs text-primary hover:opacity-80"
          >
            Show all updates
          </button>
        </EmptyState>
      )}

      {days.map((day) => (
        <section
          key={day.label}
          className="space-y-3 lg:grid lg:grid-cols-[9rem_minmax(0,1fr)] lg:gap-6 lg:space-y-0"
        >
          <div className="flex items-baseline gap-2 lg:sticky lg:top-24 lg:block lg:self-start lg:pt-4">
            <h2 className="text-sm font-semibold text-foreground">{day.label}</h2>
            <p className="text-xs text-muted-foreground lg:mt-1">
              {day.updates.length} title{day.updates.length === 1 ? '' : 's'}
            </p>
          </div>
          <RowList>
            {day.updates.map((update) => (
              <UpdateRow key={update.mangaId} update={update} unseen={isUnseen(update)} />
            ))}
          </RowList>
        </section>
      ))}
    </div>
  );
}
