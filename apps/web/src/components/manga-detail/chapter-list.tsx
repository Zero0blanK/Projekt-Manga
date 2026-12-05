'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { formatPlaybackTime } from '@/lib/watch';
import { metaOf } from '@/lib/content-kinds';
import { toast } from '@/hooks/use-toast';
import { toastWithUndo } from '@/lib/undo-toast';
import { useChapterMarking } from '@/lib/chapter-marking';
import {
  getMangaChapters,
  markChapterAsRead,
  markChapterAsUnread,
  markPreviousChaptersAsRead,
  markPreviousChaptersAsUnread,
  initiateDownload,
  type MangaChapterRecord,
  type ChapterBulkPayload,
  type PublicUser,
} from '@projekt-manga/api-client';
import { invalidateSavedReadingProgress, queryClient, queryKeys } from '@/lib/query-client';
import { useCoarsePointer } from '@/lib/use-coarse-pointer';
import {
  formatRelative,
  knownGroup,
  passesChapterStatusFilter,
  type Manga,
} from '@/lib/manga-data';
import { SortDirectionIcon, type SortDirection } from '@/components/sort-direction-toggle';
import { ChapterListSkeleton } from '@/components/skeletons';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Play,
  Download,
  Eye,
  EyeOff,
  Check,
  CheckCheck,
  CheckCircle2,
  ListX,
  Link2,
  Search,
  X,
  ChevronDown,
  ArrowUpDown,
  RefreshCw,
  List,
  LayoutGrid,
} from 'lucide-react';
import { refreshDownloads } from '@/components/downloads/row-data';
import {
  useChapterListVersion,
  useMangaUpdateCheck,
  useCheckOnManualReload,
} from '@/lib/manga-updates';
import { reportError } from '@/lib/report-error';
import { copySourceChapterLink } from '@/lib/source-url';
import { useHoldToSelect } from '@/hooks/use-hold-to-select';
import { useChapterWindow } from '@/lib/chapter-window';
import { afterChapterRead } from '@/lib/auto-downloads';
import { useSetting } from '@/lib/app-store';
import { useProfilePreference } from '@/lib/profile-preferences';
import { DEFAULT_CHAPTER_FILTER, chapterFilterKey, parseChapterFilter } from '@/lib/chapter-filter';
import { parseChapterListView } from '@/lib/chapter-list-view';
import {
  SHOW_CHAPTER_GAPS,
  bulkPayload,
  markDuplicatesRead,
  missingBefore,
} from '@/lib/chapter-gaps';
import { useChapterBookmarks } from '@/lib/chapter-bookmarks';
import { useChapterFilterScroll } from '@/lib/chapter-filter-scroll';
import { useCurrentUser } from '@/lib/session-resource';
import { useNewSinceLastVisit } from '@/lib/chapter-visits';
import { applyExternalChapterState } from '@/lib/external-backup/extras';
import { useDownloads } from '@/lib/shared-queries';
import { CHAPTER_CONTROLS_CLASS, CHAPTER_TOOLBAR_CLASS, stripNumberPrefix } from './chapter-row';
import { ChapterRowText } from './chapter-row-text';
import {
  ChapterSearch,
  STATUS_FILTERS,
  StatusFilterButtons,
  ViewModeToggle,
} from './chapter-controls';
import { UnitProgress } from './unit-progress';

const EMPTY_RECORDS: MangaChapterRecord[] = [];
const GRID_PAGE_SIZE = 200;

type ChapterRow = {
  /** The stored row's id: reader links, downloads and bookmarks look it up. */
  id: string;
  /** The source's id for the chapter, which every write names it by. */
  key: string;
  n: number;
  title: string;
  read: boolean;
  date: string;
  group: string;
  /** Last page read, when partway through — the reader link jumps straight there. */
  lastPage: number;
  /** Real page total, or 0 when the source never reported one. */
  pageCount: number;
  /** Episodes only: where playback was left off, in seconds. */
  positionSec: number;
  /** Episodes only: the episode's length in seconds, when the player has seen it. */
  durationSec?: number;
  /** The chapter's address on the source site; may be site-relative. */
  url: string;
};

interface ChapterItemProps {
  manga: Manga;
  chapter: ChapterRow;
  /** Whole chapter numbers missing just before this one (Settings › Reader › gaps). */
  missing?: number;
  downloaded: boolean;
  /** Arrived since the last time this title was opened. */
  isNew: boolean;
  onToggleRead: (chapter: ChapterRow) => void;
  onMarkPrevious: (chapter: ChapterRow, read: boolean) => void;
  /** The "mark this and those below it" menu items, worded for the list's order. */
  markBelowLabels: { done: string; undone: string };
  selected: boolean;
  onSelect: () => void;
  bookmarked: boolean;
  onBookmark: () => void;
  selectionMode: boolean;
  onDownload: () => void;
  onNavigate?: (event: React.KeyboardEvent<HTMLElement>, index: number) => void;
  index: number;
  total: number;
}

function ChapterContextMenuBody({
  manga,
  chapter,
  selected,
  selectionMode,
  onToggleRead,
  onMarkPrevious,
  markBelowLabels,
  onDownload,
}: {
  manga: Manga;
  chapter: ChapterRow;
  selected: boolean;
  selectionMode: boolean;
  onToggleRead: (chapter: ChapterRow) => void;
  onMarkPrevious: (chapter: ChapterRow, read: boolean) => void;
  /** The "mark this and those below it" menu items, worded for the list's order. */
  markBelowLabels: { done: string; undone: string };
  onDownload: () => void;
}) {
  const meta = metaOf(manga);
  const unitLower = meta.unit.toLowerCase();
  const unitsLower = meta.units.toLowerCase();

  return (
    <ContextMenuContent>
      {chapter.read ? (
        <ContextMenuItem onSelect={() => onToggleRead(chapter)}>
          <EyeOff className="mr-2 h-3.5 w-3.5" /> {meta.markUndoneLabel}
        </ContextMenuItem>
      ) : (
        <ContextMenuItem onSelect={() => onToggleRead(chapter)}>
          <Eye className="mr-2 h-3.5 w-3.5" /> {meta.markDoneLabel}
        </ContextMenuItem>
      )}
      <ContextMenuItem onSelect={() => onMarkPrevious(chapter, true)}>
        <CheckCheck className="mr-2 h-3.5 w-3.5" /> {markBelowLabels.done}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => onMarkPrevious(chapter, false)}>
        <ListX className="mr-2 h-3.5 w-3.5" /> {markBelowLabels.undone}
      </ContextMenuItem>
      <ContextMenuSeparator />
      {meta.supportsChapterDownloads && (
        <ContextMenuItem onSelect={onDownload}>
          <Download className="mr-2 h-3.5 w-3.5" /> Download{' '}
          {selected && selectionMode ? `selected ${unitsLower}` : unitLower}
        </ContextMenuItem>
      )}
      <ContextMenuItem
        onSelect={() =>
          void copySourceChapterLink({ url: chapter.url, chapterNumber: chapter.n }, manga.source)
        }
      >
        <Link2 className="mr-2 h-3.5 w-3.5" /> Copy link
      </ContextMenuItem>
    </ContextMenuContent>
  );
}

function ChapterListItem({
  manga,
  chapter,
  downloaded,
  isNew,
  onToggleRead,
  onMarkPrevious,
  markBelowLabels,
  selected,
  onSelect,
  bookmarked,
  onBookmark,
  selectionMode,
  onDownload,
  onNavigate,
  index,
  total,
  missing = 0,
}: ChapterItemProps) {
  const c = chapter;
  const meta = metaOf(manga);
  const unit = meta.unit;
  const unitLower = meta.unit.toLowerCase();
  const progress = chapterProgressLabel(c);
  const hold = useHoldToSelect({ onSelect });

  return (
    <ContextMenu modal={false}>
      <ContextMenuTrigger asChild>
        <li
          aria-setsize={total}
          aria-posinset={index + 1}
          className={`relative flex h-12 items-center ${selected ? 'bg-primary/15 ring-1 ring-inset ring-primary/40' : 'transition-colors hover:bg-accent'}`}
        >
          {!c.read &&
            meta.progressMode === 'playback' &&
            c.positionSec > 0 &&
            (c.durationSec ?? 0) > 0 && (
              <span
                aria-hidden
                data-testid="episode-progress"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 bg-primary/15"
              >
                <span
                  className="block h-full bg-primary"
                  style={{ width: `${Math.min(100, (c.positionSec / c.durationSec!) * 100)}%` }}
                />
              </span>
            )}
          <button
            type="button"
            aria-label={`${bookmarked ? 'Unbookmark' : 'Bookmark'} ${unitLower} ${c.n}${c.group ? ` ${c.group}` : ''}`}
            aria-pressed={bookmarked}
            onClick={onBookmark}
            // 36px tap target; the bare star glyph is too small to press reliably.
            className="ml-1.5 grid h-9 w-9 shrink-0 place-items-center rounded-lg text-sm text-primary hover:bg-accent focus-visible:outline-2 focus-visible:outline-primary"
          >
            {bookmarked ? '★' : '☆'}
          </button>
          <Link
            {...hold}
            href={meta.openUnit(manga.id, {
              id: c.id,
              number: c.n,
              read: c.read,
              lastPage: c.lastPage,
            })}
            data-chapter-index={index}
            // The visible title (and group) belong in the name too: "Chapter 3" alone hid
            // which release a screen-reader user was about to open.
            aria-label={`${unit} ${c.n}${c.title && c.title !== `${unit} ${c.n}` ? `: ${c.title}` : ''}${c.group ? `, ${c.group}` : ''}${isNew ? ', new' : ''}${c.read ? `, ${meta.pastVerb.toLowerCase()}` : ''}${progress ? `, ${progress}` : ''}${selectionMode ? (selected ? ', selected' : ', select') : ', hold or press Space to select'}`}
            onKeyDown={(event) => {
              hold.onKeyDown(event);
              onNavigate?.(event, index);
            }}
            onClick={(event) => {
              if (selectionMode) {
                event.preventDefault();
                onSelect();
              }
            }}
            className={`flex h-full min-w-0 flex-1 items-center gap-3 py-1 pl-2 pr-4 ${selected ? '' : 'group'}`}
          >
            <ChapterRowText
              number={c.n}
              title={c.title}
              date={c.date}
              group={c.group}
              read={c.read}
              unitShort={meta.unitShort}
              showGroup={meta.showMangaCredits}
              progressTextOverride={
                !c.read && meta.progressMode === 'playback' && c.positionSec > 0
                  ? formatPlaybackTime(c.positionSec)
                  : null
              }
              progress={
                c.read || c.lastPage <= 0 || meta.progressMode === 'playback'
                  ? null
                  : { page: c.lastPage, total: c.pageCount }
              }
            >
              {isNew && !c.read && (
                <span
                  title="New since your last visit"
                  className="shrink-0 rounded-full bg-primary px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-primary-foreground"
                >
                  New
                </span>
              )}
            </ChapterRowText>
            {missing > 0 && (
              <span
                title={
                  missing === 1
                    ? `${meta.unit} ${Math.floor(c.n) - 1} is missing`
                    : `${meta.units} ${Math.floor(c.n) - missing}–${Math.floor(c.n) - 1} are missing`
                }
                className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
              >
                {missing} missing before
              </span>
            )}
            {downloaded && meta.supportsChapterDownloads && (
              <span
                title={`Downloaded for offline ${meta.verbIng.toLowerCase()}`}
                className="flex shrink-0 items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary"
              >
                <CheckCircle2 className="h-3 w-3" /> Offline
              </span>
            )}
            <Play className="h-4 w-4 shrink-0 text-muted-foreground opacity-0 transition group-hover:text-primary group-hover:opacity-100" />
          </Link>
        </li>
      </ContextMenuTrigger>
      <ChapterContextMenuBody
        manga={manga}
        chapter={c}
        selected={selected}
        selectionMode={selectionMode}
        onToggleRead={onToggleRead}
        onMarkPrevious={onMarkPrevious}
        markBelowLabels={markBelowLabels}
        onDownload={onDownload}
      />
    </ContextMenu>
  );
}

function ChapterGridCard({
  manga,
  chapter,
  downloaded,
  isNew,
  onToggleRead,
  onMarkPrevious,
  markBelowLabels,
  selected,
  onSelect,
  bookmarked,
  onBookmark,
  selectionMode,
  onDownload,
  index,
  total,
  missing = 0,
}: ChapterItemProps) {
  const c = chapter;
  const meta = metaOf(manga);
  const unit = meta.unit;
  const unitLower = meta.unit.toLowerCase();
  const progress = chapterProgressLabel(c);
  const hold = useHoldToSelect({ onSelect });

  const metaParts = [meta.showMangaCredits && c.group ? c.group : null, c.date || null].filter(
    (part): part is string => Boolean(part),
  );

  const hasBadges =
    (isNew && !c.read) || missing > 0 || (downloaded && meta.supportsChapterDownloads);

  return (
    <ContextMenu modal={false}>
      <ContextMenuTrigger asChild>
        <li
          aria-setsize={total}
          aria-posinset={index + 1}
          className={`flex items-center gap-1 rounded-2xl border p-2.5 transition ${
            selected
              ? 'border-primary/60 bg-primary/15 ring-1 ring-inset ring-primary/40'
              : 'border-border/50 bg-card/40 hover:border-primary/50 hover:bg-accent'
          } ${c.read && !selected ? 'opacity-75 hover:opacity-100' : ''}`}
        >
          <Link
            {...hold}
            href={meta.openUnit(manga.id, {
              id: c.id,
              number: c.n,
              read: c.read,
              lastPage: c.lastPage,
            })}
            data-chapter-index={index}
            aria-label={`${unit} ${c.n}${c.title && c.title !== `${unit} ${c.n}` ? `: ${c.title}` : ''}${c.group ? `, ${c.group}` : ''}${isNew ? ', new' : ''}${c.read ? `, ${meta.pastVerb.toLowerCase()}` : ''}${progress ? `, ${progress}` : ''}${selectionMode ? (selected ? ', selected' : ', select') : ', hold or press Space to select'}`}
            onKeyDown={(event) => hold.onKeyDown(event)}
            onClick={(event) => {
              if (selectionMode) {
                event.preventDefault();
                onSelect();
              }
            }}
            className={`flex min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-2 focus-visible:outline-primary ${
              selected ? '' : 'group'
            }`}
          >
            <span
              className={`relative grid h-12 w-12 shrink-0 place-items-center rounded-xl text-sm font-semibold tabular-nums transition ${
                c.read
                  ? 'bg-muted/70 text-muted-foreground/80'
                  : 'bg-muted text-foreground group-hover:bg-primary/15'
              }`}
            >
              <span className="transition group-hover:opacity-0">{c.n}</span>
              <Play
                className="absolute h-5 w-5 fill-current text-primary opacity-0 transition group-hover:opacity-100"
                aria-hidden="true"
              />
              {c.read ? (
                <span
                  aria-hidden="true"
                  className="absolute -bottom-0.5 -right-0.5 grid h-4 w-4 place-items-center rounded-full bg-background ring-1 ring-border"
                >
                  <Check className="h-2.5 w-2.5 text-muted-foreground" strokeWidth={3} />
                </span>
              ) : (
                <span
                  aria-hidden="true"
                  className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-primary"
                />
              )}
            </span>

            <span className="min-w-0 flex-1 space-y-0.5">
              <span
                className={`block truncate text-sm transition group-hover:text-primary ${
                  c.read ? 'text-muted-foreground' : 'font-medium text-foreground'
                }`}
              >
                {/* The badge already shows the number. */}
                {stripNumberPrefix(c.title, c.n) || c.title}
              </span>

              {(progress || metaParts.length > 0) && (
                <span className="block truncate text-xs tabular-nums text-muted-foreground">
                  {progress && <span className="font-medium text-primary">{progress}</span>}
                  {progress && metaParts.length > 0 ? ' · ' : ''}
                  {metaParts.join(' · ')}
                </span>
              )}

              {hasBadges && (
                <span className="flex flex-wrap items-center gap-1 pt-0.5">
                  {isNew && !c.read && (
                    <span
                      title="New since your last visit"
                      className="rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-primary-foreground"
                    >
                      New
                    </span>
                  )}
                  {downloaded && meta.supportsChapterDownloads && (
                    <span
                      title={`Downloaded for offline ${meta.verbIng.toLowerCase()}`}
                      className="inline-flex items-center gap-0.5 rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary"
                    >
                      <CheckCircle2 className="h-2.5 w-2.5" aria-hidden="true" /> Offline
                    </span>
                  )}
                  {missing > 0 && (
                    <span
                      title={
                        missing === 1
                          ? `${meta.unit} ${Math.floor(c.n) - 1} is missing`
                          : `${meta.units} ${Math.floor(c.n) - missing}–${Math.floor(c.n) - 1} are missing`
                      }
                      className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
                    >
                      {missing} missing before
                    </span>
                  )}
                </span>
              )}
            </span>
          </Link>

          <button
            type="button"
            aria-label={`${bookmarked ? 'Unbookmark' : 'Bookmark'} ${unitLower} ${c.n}${c.group ? ` ${c.group}` : ''}`}
            aria-pressed={bookmarked}
            onClick={onBookmark}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-sm text-primary hover:bg-background/60 focus-visible:outline-2 focus-visible:outline-primary"
          >
            {bookmarked ? '★' : '☆'}
          </button>
        </li>
      </ContextMenuTrigger>
      <ChapterContextMenuBody
        manga={manga}
        chapter={c}
        selected={selected}
        selectionMode={selectionMode}
        onToggleRead={onToggleRead}
        onMarkPrevious={onMarkPrevious}
        markBelowLabels={markBelowLabels}
        onDownload={onDownload}
      />
    </ContextMenu>
  );
}

const SORTS = [
  { value: 'latest', label: 'Latest first' },
  { value: 'chronological', label: 'Chronological' },
  { value: 'scanlation', label: 'Scanlation order' },
] as const;
type SortMode = (typeof SORTS)[number]['value'];

function toRow(c: MangaChapterRecord, unit = 'Chapter'): ChapterRow {
  return {
    id: c.id,
    key: c.source_chapter_key,
    n: c.chapter_number,
    title: c.name || `${unit} ${c.chapter_number}`,
    read: c.is_read,
    date: formatRelative(c.release_date ?? c.fetched_at ?? c.created_at),
    group: knownGroup(c.scanlator),
    lastPage: c.last_page_read,
    pageCount: c.page_count ?? 0,
    positionSec: c.last_position_sec ?? 0,
    durationSec: c.duration_sec ?? 0,
    url: c.url,
  };
}

/**
 * A record with its read state changed. Marking a chapter unread also forgets the page it
 * was left on, as the server does, so it reads as not started rather than "Page 20 of 20".
 */
function withRead(record: MangaChapterRecord, read: boolean): MangaChapterRecord {
  return read ? { ...record, is_read: true } : { ...record, is_read: false, last_page_read: 0 };
}

/** Keep a saved position visible even when a pre-library placeholder lacked page count. */
function chapterProgressLabel(c: ChapterRow): string | null {
  if (!c.read && c.positionSec > 0) return formatPlaybackTime(c.positionSec);
  if (c.read || c.lastPage <= 0) return null;
  return c.pageCount >= c.lastPage ? `${c.lastPage} / ${c.pageCount}` : `Page ${c.lastPage}`;
}

/** What one unit of this title is called. */
const unitOf = (manga: Manga) => metaOf(manga).unit;

export function ChapterList({ manga }: { manga: Manga }) {
  const meta = metaOf(manga);
  const unitLower = meta.unit.toLowerCase();
  const unitsLower = meta.units.toLowerCase();
  const pastVerbLower = meta.pastVerb.toLowerCase();
  const unreadLower = meta.unreadLabel.toLowerCase();
  const coarsePointer = useCoarsePointer();
  const { user, loading: sessionLoading } = useCurrentUser();
  const owner = user?.id ?? 'anonymous';
  const generation = useRef(0);
  useEffect(() => {
    generation.current += 1;
    setSelected([]);
    setBatchBusy(false);
    return () => {
      generation.current += 1;
    };
  }, [owner, manga.id]);

  // Bumped by a per-title update check that actually found chapters — re-reading on that
  // signal beats polling for a change that is usually not there.
  const updateVersion = useChapterListVersion(manga.id);
  const { checking } = useMangaUpdateCheck(manga);

  const chaptersQueryKey = useMemo(
    () => [...queryKeys.mangaChapters(manga.id), owner] as const,
    [manga.id, owner],
  );

  const chaptersQuery = useQuery<MangaChapterRecord[]>(
    {
      queryKey: chaptersQueryKey,
      queryFn: async ({ signal }) => {
        const rows = await getMangaChapters(manga.id, manga.slug, manga.source, signal);
        try {
          const marked = await applyExternalChapterState(
            owner,
            { id: manga.id, slug: manga.slug, source: manga.source },
            rows,
          );
          return marked ?? rows;
        } catch (error) {
          reportError(error, "Couldn't apply imported read state.");
          return rows;
        }
      },
      enabled: !sessionLoading,
      staleTime: 60_000,
      retry: false,
    },
    queryClient,
  );

  // Refetch in place when a live update check finds new chapters — existing rows stay visible.
  const prevUpdateVersion = useRef(updateVersion);
  useEffect(() => {
    if (prevUpdateVersion.current === updateVersion) return;
    prevUpdateVersion.current = updateVersion;
    if (!sessionLoading) {
      void queryClient.invalidateQueries({ queryKey: chaptersQueryKey });
    }
  }, [updateVersion, sessionLoading, chaptersQueryKey]);

  const reportedErrorAt = useRef(0);
  useEffect(() => {
    if (chaptersQuery.isError && chaptersQuery.errorUpdatedAt !== reportedErrorAt.current) {
      reportedErrorAt.current = chaptersQuery.errorUpdatedAt;
      reportError(chaptersQuery.error, `Couldn't load ${unitsLower} for this title.`);
    }
  }, [chaptersQuery.isError, chaptersQuery.error, chaptersQuery.errorUpdatedAt, unitsLower]);

  const [records, setRecordsState] = useState<MangaChapterRecord[]>(
    () => chaptersQuery.data ?? EMPTY_RECORDS,
  );
  const recordsRef = useRef<MangaChapterRecord[]>(records);
  recordsRef.current = records;

  // Keep local state synchronized whenever TanStack Query delivers fresh or cached data
  // (e.g. initial fetch, owner/title change, or updateVersion refetch).
  useEffect(() => {
    if (chaptersQuery.data !== undefined) {
      recordsRef.current = chaptersQuery.data;
      setRecordsState(chaptersQuery.data);
    } else {
      recordsRef.current = EMPTY_RECORDS;
      setRecordsState(EMPTY_RECORDS);
    }
  }, [chaptersQuery.data, chaptersQueryKey]);

  const setRecords = useCallback(
    (updater: (prev: MangaChapterRecord[]) => MangaChapterRecord[]) => {
      const next = updater(recordsRef.current);
      recordsRef.current = next;
      setRecordsState(next);
      queryClient.setQueryData<MangaChapterRecord[]>(chaptersQueryKey, next);
    },
    [chaptersQueryKey],
  );

  const loading = sessionLoading || (chaptersQuery.isPending && chaptersQuery.data === undefined);
  const chapterError = !sessionLoading && chaptersQuery.isError && chaptersQuery.data === undefined;

  /** Chapter ids with a completed download, for the "Offline" badge. */
  // One list rather than a per-chapter "is downloaded?" check, which would be an N+1
  // against a chapter list that can run to hundreds of rows.
  const { data: allDownloads, isSuccess: downloadsAvailable } = useDownloads();
  const downloadedIds = useMemo(
    () =>
      new Set(
        (allDownloads ?? [])
          .filter((d) => d.status === 'COMPLETED' && d.chapter_id)
          .map((d) => d.chapter_id),
      ),
    [allDownloads],
  );
  const queuedDownloadIds = useRef(new Set<string>());
  const excludedDownloadIds = useMemo(
    () =>
      new Set(
        (allDownloads ?? [])
          .filter((download) => download.status !== 'FAILED')
          .map((download) => download.chapter_id),
      ),
    [allDownloads],
  );
  const [selected, setSelected] = useState<string[]>([]);
  // Bookmarks are kept under the source's key, the one name a chapter has both here and on
  // its source preview.
  const bookmarkTargets = useMemo(
    () => records.map((r) => ({ id: r.source_chapter_key, is_bookmark: r.is_bookmark })),
    [records],
  );
  const { isBookmarked, toggle: toggleBookmark } = useChapterBookmarks(bookmarkTargets);
  const [query, setQuery] = useState('');
  const [viewMode, setViewMode] = useProfilePreference(
    'chapterListView',
    parseChapterListView,
    'list',
  );
  // Kept per title: it survives leaving the page, and the reader can skip what it hides
  // (Settings › Reader › Skip filtered chapters).
  const [listFilter, setListFilter] = useProfilePreference(
    chapterFilterKey(manga.id),
    parseChapterFilter,
    DEFAULT_CHAPTER_FILTER,
  );
  const { status, group, hiddenGroups } = listFilter;
  const setStatus = (next: (typeof STATUS_FILTERS)[number]) =>
    setListFilter((current) => ({ ...current, status: next }));
  const setGroup = (next: string) => setListFilter((current) => ({ ...current, group: next }));
  const toggleHiddenGroup = (name: string) =>
    setListFilter((current) => ({
      ...current,
      hiddenGroups: current.hiddenGroups.includes(name)
        ? current.hiddenGroups.filter((entry) => entry !== name)
        : [...current.hiddenGroups, name],
      group: current.group === name ? 'All' : current.group,
    }));
  const [sort, setSort] = useState<SortMode>('latest');
  const [sortDir, setSortDir] = useState<SortDirection>('desc');
  const [batchBusy, setBatchBusy] = useState(false);
  useEffect(() => {
    const clear = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !batchBusy) setSelected([]);
    };
    window.addEventListener('keydown', clear);
    return () => window.removeEventListener('keydown', clear);
  }, [batchBusy]);

  // Reloading a title's page checks its source for new chapters. It's the chapter list
  // that changes as a result, so the status lives here — and it says something either
  // way, because a silent multi-second scrape that finds nothing is indistinguishable
  // from the reload having done nothing at all.
  useCheckOnManualReload(manga, {
    enabled: manga.inLibrary,
    onResult: (found, error) =>
      toast(
        error
          ? {
              variant: 'destructive',
              description: `Couldn't check ${manga.title} for new ${unitsLower}.`,
            }
          : found > 0
            ? {
                title: `${found} new ${found === 1 ? unitLower : unitsLower}`,
                description: `Added to ${manga.title}.`,
              }
            : {
                description: `${manga.title} checked — no new ${unitsLower}. If the source was unreachable, the reason is in Notifications › Update log.`,
              },
      ),
  });

  const chapters: ChapterRow[] = !sessionLoading
    ? records.map((record) => toRow(record, unitOf(manga)))
    : [];
  const newIds = useNewSinceLastVisit(
    owner,
    manga.id,
    chapters.map((c) => c.id),
    // Only library titles have a stable chapter list worth comparing between visits.
    manga.inLibrary && !loading && !chapterError,
  );
  const newUnread = chapters.filter((c) => newIds.has(c.id) && !c.read).length;

  // The marking flow itself (optimistic state, what a failure puts back, the undo) is
  // shared with the source list: lib/chapter-marking.ts. This is what differs here: read
  // state lives on the stored rows, and a mark sets off the library's own follow-ups.
  const bulkMeta = { manga_id: manga.id, title: manga.title };
  const currentRecords = () => recordsRef.current;
  const marking = useChapterMarking<MangaChapterRecord>({
    begin: () => {
      if (
        batchBusy ||
        sessionLoading ||
        (queryClient.getQueryData<PublicUser | null>(queryKeys.session)?.id ?? 'anonymous') !==
          owner
      )
        return null;
      const requestGeneration = generation.current;
      return () => generation.current === requestGeneration;
    },
    rows: currentRecords,
    id: (r) => r.id,
    sourceKey: (r) => r.source_chapter_key,
    chapterNumber: (r) => r.chapter_number,
    isRead: (r) => r.is_read,
    setRead: (changes) =>
      setRecords((prev) =>
        prev.map((r) => (changes.has(r.id) ? withRead(r, changes.get(r.id)!) : r)),
      ),
    mark: (r, read) =>
      (read ? markChapterAsRead : markChapterAsUnread)(manga.slug, r.source_chapter_key, {
        source: manga.source,
      }),
    onMarked: (r, read, still) => {
      invalidateSavedReadingProgress();
      if (!read) return;
      const latest = currentRecords();
      // Settings > Downloads > Delete after reading. Best effort.
      const numbers = [...new Set(latest.map((row) => row.chapter_number))].sort((a, b) => a - b);
      void afterChapterRead(manga, r.chapter_number, numbers, (number) =>
        latest.find((row) => row.chapter_number === number),
      ).catch(() => undefined);
      // Settings > Reader > Mark duplicates read: the other groups' releases go too.
      void markDuplicatesRead(manga, latest, r.chapter_number, r.id)
        .then((marked) => {
          if (marked.length === 0 || !still()) return;
          const ids = new Set(marked);
          setRecords((prev) =>
            prev.map((row) => (ids.has(row.id) ? { ...row, is_read: true } : row)),
          );
        })
        .catch(() => undefined);
    },
    // Only the fields the server needs to create the row if it doesn't exist yet
    // (ensureChapterExists) plus `source`; the read state itself is which endpoint is called.
    markMany: (targets, read) =>
      (read ? markPreviousChaptersAsRead : markPreviousChaptersAsUnread)(
        manga.slug,
        targets.map((r): ChapterBulkPayload => bulkPayload(r, manga.source)),
        bulkMeta,
      ),
    onManyMarked: invalidateSavedReadingProgress,
    undoMany: async (targets, read, still) => {
      await (read ? markPreviousChaptersAsUnread : markPreviousChaptersAsRead)(
        manga.slug,
        targets.map((r): ChapterBulkPayload => bulkPayload(r, manga.source)),
        bulkMeta,
      );
      if (!still()) return;
      const changed = new Set(targets.map((target) => target.id));
      setRecords((current) =>
        current.map((row) => (changed.has(row.id) ? withRead(row, !read) : row)),
      );
      invalidateSavedReadingProgress();
    },
    labels: {
      unit: unitLower,
      units: unitsLower,
      pastVerb: pastVerbLower,
      unreadLabel: unreadLower,
    },
  });
  // Rows are a view of the stored records; marks are made on the record behind one.
  const recordOf = (c: ChapterRow) => records.find((r) => r.id === c.id);
  const onToggleRead = (c: ChapterRow) => {
    const record = recordOf(c);
    if (record) void marking.toggleRead(record);
  };
  // "Mark previous" covers the rows below the one picked, so in an oldest-first list it runs
  // toward newer chapters. Chronological ascends unless flipped; the others descend.
  const oldestFirst = sort === 'chronological' ? sortDir === 'desc' : sortDir === 'asc';
  const markBelowLabels = oldestFirst
    ? {
        done: `Mark this and below as ${pastVerbLower}`,
        undone: `Mark this and below as ${unreadLower}`,
      }
    : { done: meta.markPreviousDoneLabel, undone: meta.markPreviousUndoneLabel };
  const onMarkPrevious = (c: ChapterRow, read: boolean) => {
    const record = recordOf(c);
    if (record) marking.markPrevious(record, read, oldestFirst ? 'newer' : 'older');
  };

  const allGroups = Array.from(new Set(chapters.map((c) => c.group).filter(Boolean))).sort();

  const q = query.trim().toLowerCase();
  const filtered = chapters.filter((c) => {
    if (
      status === 'Downloaded'
        ? !downloadedIds.has(c.id)
        : status === 'Bookmarked'
          ? !isBookmarked(c.key)
          : !passesChapterStatusFilter(c.read, status)
    )
      return false;
    if (group !== 'All' && c.group !== group) return false;
    if (hiddenGroups.includes(c.group)) return false;
    if (q && !String(c.n).includes(q) && !c.title.toLowerCase().includes(q)) return false;
    return true;
  });

  const compare = (a: ChapterRow, b: ChapterRow) => {
    if (sort === 'chronological') return a.n - b.n;
    if (sort === 'scanlation') {
      return a.group === b.group ? b.n - a.n : a.group.localeCompare(b.group);
    }
    return b.n - a.n;
  };
  const flip = sortDir === 'asc' ? -1 : 1;
  const showGaps = useSetting(SHOW_CHAPTER_GAPS, true) as boolean;
  // Grouped by scanlator, neighbouring rows aren't consecutive chapters, so a gap marker
  // would point at the wrong place.
  const gaps = useMemo(
    () =>
      showGaps && sort !== 'scanlation'
        ? missingBefore(records.map((r) => r.chapter_number))
        : new Map<number, number>(),
    [records, showGaps, sort],
  );
  const sorted = [...filtered].sort((a, b) => flip * compare(a, b));
  const filterKey = JSON.stringify([q, status, group, hiddenGroups, sort, sortDir]);
  useChapterFilterScroll(filterKey);
  const chapterWindow = useChapterWindow(
    sorted.length,
    filterKey + (selected.length ? ':selection' : ':browse'),
  );
  const visibleChapters = sorted.slice(chapterWindow.start, chapterWindow.end);

  const [gridLimit, setGridLimit] = useState(GRID_PAGE_SIZE);
  useEffect(() => {
    setGridLimit(GRID_PAGE_SIZE);
  }, [filterKey]);
  const gridChapters = viewMode === 'grid' ? sorted.slice(0, gridLimit) : [];

  const batch = async (action: 'download' | 'read' | 'unread', fallback?: ChapterRow) => {
    if (batchBusy || sessionLoading) return;
    const version = generation.current;
    const current = () =>
      generation.current === version &&
      (queryClient.getQueryData<PublicUser | null>(queryKeys.session)?.id ?? 'anonymous') === owner;
    if (!current()) return;
    const ids = new Set(
      fallback && !selected.includes(fallback.id) ? [fallback.id] : selected.length ? selected : [],
    );
    const targets = chapters.filter((c) => ids.has(c.id));
    if (!targets.length) return;
    // Taken now: the rows change as each one is marked.
    const changing = targets.filter((c) => c.read !== (action === 'read'));
    setBatchBusy(true);
    const failed: string[] = [];
    try {
      for (const c of targets) {
        if (!current()) return;
        try {
          if (action === 'download') {
            if (!downloadsAvailable) {
              failed.push(c.id);
              continue;
            }
            if (excludedDownloadIds.has(c.id) || queuedDownloadIds.current.has(c.id)) continue;
            await initiateDownload({
              sourceId: manga.source,
              mangaSlug: manga.slug,
              mangaTitle: manga.title,
              chapter: { id: c.key, name: c.title, chapter_number: c.n },
            });
            if (current()) queuedDownloadIds.current.add(c.id);
          } else {
            const read = action === 'read';
            await (read ? markChapterAsRead : markChapterAsUnread)(manga.slug, c.key, {
              source: manga.source,
            });
            if (current())
              setRecords((existing) =>
                existing.map((row) => (row.id === c.id ? withRead(row, read) : row)),
              );
          }
        } catch {
          failed.push(c.id);
        }
      }
      if (current()) {
        setSelected(failed);
        refreshDownloads();
        invalidateSavedReadingProgress();
        if (action !== 'download' && !failed.length && changing.length) {
          const read = action === 'read';
          toastWithUndo(
            `Marked ${changing.length} ${changing.length === 1 ? unitLower : unitsLower} as ${read ? pastVerbLower : unreadLower}`,
            async () => {
              const mark = read ? markChapterAsUnread : markChapterAsRead;
              for (const c of changing) await mark(manga.slug, c.key, { source: manga.source });
              if (!current()) return;
              const changed = new Set(changing.map((c) => c.id));
              setRecords((existing) =>
                existing.map((row) => (changed.has(row.id) ? withRead(row, !read) : row)),
              );
              invalidateSavedReadingProgress();
            },
          );
          return;
        }
        toast({
          description: failed.length
            ? `${failed.length} ${failed.length === 1 ? unitLower : unitsLower} could not be processed. ${failed.length === 1 ? 'It remains' : 'They remain'} selected for retry.`
            : action === 'download'
              ? `Selected ${unitsLower} queued for download.`
              : `Selected ${unitsLower} updated.`,
        });
      }
    } finally {
      if (current()) setBatchBusy(false);
    }
  };

  const findUnitLabel = `Find ${/^[aeiou]/i.test(unitLower) ? 'an' : 'a'} ${unitLower}`;
  const visibleStatusFilters = STATUS_FILTERS.filter(
    (s) => s !== 'Downloaded' || meta.supportsChapterDownloads,
  );
  const statusFilterLabel = (s: (typeof STATUS_FILTERS)[number]) => {
    if (s === 'Unread') return meta.unreadLabel;
    if (s === 'Read') return meta.pastVerb;
    return s;
  };
  const visibleSorts = meta.showMangaCredits
    ? SORTS
    : SORTS.filter((s) => s.value !== 'scanlation');

  const toggleSelect = (id: string) => {
    if (batchBusy) return;
    setSelected((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
    );
  };

  return (
    <div className="mt-12">
      {/* Stays under the floating top nav while the list scrolls, so search, filters and
          sort (and the selection actions) are never a long scroll back up. */}
      <div data-chapter-toolbar className={CHAPTER_TOOLBAR_CLASS}>
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
          <div className="flex items-baseline gap-3">
            <h2 className="text-display text-2xl text-foreground">{meta.units}</h2>
            <span className="text-xs text-muted-foreground">
              {filtered.length === chapters.length
                ? `${chapters.length} total`
                : `${filtered.length} of ${chapters.length}`}
            </span>
            <UnitProgress
              done={chapters.filter((c) => c.read).length}
              total={chapters.length}
              meta={meta}
            />
            {newUnread > 0 && (
              <span className="rounded-full bg-primary/15 px-2 py-0.5 text-xs font-medium text-primary">
                {newUnread} new since your last visit
              </span>
            )}
            {checking && (
              <span role="status" className="flex items-center gap-1.5 text-xs text-primary">
                <RefreshCw className="h-3 w-3 animate-spin" />
                Checking for new {unitsLower}…
              </span>
            )}
          </div>
          <div className={CHAPTER_CONTROLS_CLASS}>
            <ChapterSearch label={findUnitLabel} query={query} onQueryChange={setQuery} />

            <StatusFilterButtons
              filters={visibleStatusFilters}
              value={status}
              onChange={setStatus}
              labelFor={statusFilterLabel}
            />

            {allGroups.length > 1 && (
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger className="flex items-center gap-1.5 rounded-full border border-border/60 bg-surface/40 px-3 py-1.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary">
                  {group === 'All' ? 'All groups' : group}
                  <ChevronDown className="h-3.5 w-3.5 opacity-50" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    onSelect={() => setGroup('All')}
                    className={group === 'All' ? 'text-primary' : ''}
                  >
                    All groups
                  </DropdownMenuItem>
                  {allGroups.map((g) => (
                    <DropdownMenuItem
                      key={g}
                      onSelect={() => setGroup(g)}
                      className={group === g ? 'text-primary' : ''}
                    >
                      {g}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                    Hide groups
                  </DropdownMenuLabel>
                  {allGroups.map((g) => (
                    <DropdownMenuCheckboxItem
                      key={g}
                      checked={hiddenGroups.includes(g)}
                      onCheckedChange={() => toggleHiddenGroup(g)}
                      onSelect={(event) => event.preventDefault()}
                    >
                      {g}
                    </DropdownMenuCheckboxItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}

            <DropdownMenu modal={false}>
              <DropdownMenuTrigger className="flex items-center gap-1.5 rounded-full border border-border/60 bg-surface/40 px-3 py-1.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary">
                <ArrowUpDown className="h-3.5 w-3.5" />
                {visibleSorts.find((s) => s.value === sort)?.label ?? visibleSorts[0].label}
                <ChevronDown className="h-3.5 w-3.5 opacity-50" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {visibleSorts.map((s) => {
                  const active = sort === s.value;
                  return (
                    <DropdownMenuItem
                      key={s.value}
                      onSelect={(e) => {
                        e.preventDefault();
                        if (active) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
                        else {
                          setSort(s.value);
                          setSortDir('desc');
                        }
                      }}
                      className={`flex items-center justify-between ${active ? 'text-primary' : ''}`}
                    >
                      {s.label}
                      {active && <SortDirectionIcon direction={sortDir} />}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>

            <ViewModeToggle value={viewMode} onChange={setViewMode} />
          </div>
        </div>
        {selected.length > 0 && (
          <div
            className="mt-2 flex flex-wrap items-center gap-3 rounded-xl border border-primary/30 bg-background p-3 text-xs shadow-lg"
            role="toolbar"
            aria-label={`Selected ${unitLower} actions`}
          >
            <span role="status" className="font-semibold">
              {selected.length} selected
            </span>
            {meta.supportsChapterDownloads && (
              <button
                type="button"
                disabled={batchBusy || !downloadsAvailable}
                onClick={() => void batch('download')}
                className="inline-flex items-center gap-1 text-primary disabled:opacity-40"
              >
                <Download size={14} />
                Download
              </button>
            )}
            <button
              type="button"
              disabled={batchBusy}
              onClick={() => void batch('read')}
              className="text-primary"
            >
              {meta.markDoneShort}
            </button>
            <button
              type="button"
              disabled={batchBusy}
              onClick={() => void batch('unread')}
              className="text-primary"
            >
              {meta.markUndoneShort}
            </button>
            <button type="button" disabled={batchBusy} onClick={() => setSelected([])}>
              Clear selection ({selected.length})
            </button>
          </div>
        )}
      </div>
      {selected.length === 0 && (
        <p className="mt-1 text-xs text-muted-foreground">
          {coarsePointer
            ? `Long-press ${/^[aeiou]/i.test(unitLower) ? 'an' : 'a'} ${unitLower} to select it.`
            : `Hold ${/^[aeiou]/i.test(unitLower) ? 'an' : 'a'} ${unitLower} or press Space to select. Right-click for actions.`}
        </p>
      )}
      {chapterError ? (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {meta.units} could not be loaded.{' '}
          <button type="button" onClick={() => void chaptersQuery.refetch()} className="underline">
            Try again
          </button>
        </p>
      ) : loading && chapters.length === 0 ? (
        <ChapterListSkeleton />
      ) : sorted.length === 0 ? (
        <div className="mt-4 rounded-xl border border-dashed border-border/60 p-8 text-center text-sm text-muted-foreground">
          No {unitsLower} match your filters.
        </div>
      ) : viewMode === 'grid' ? (
        <>
          <ul className="mt-4 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3" aria-label={meta.units}>
            {gridChapters.map((c, index) => (
              <ChapterGridCard
                key={c.id}
                manga={manga}
                chapter={c}
                downloaded={downloadedIds.has(c.id)}
                isNew={newIds.has(c.id)}
                onToggleRead={(chapter) => {
                  if (selected.includes(chapter.id) && selected.length > 1)
                    void batch(chapter.read ? 'unread' : 'read');
                  else onToggleRead(chapter);
                }}
                onMarkPrevious={onMarkPrevious}
                markBelowLabels={markBelowLabels}
                selected={selected.includes(c.id)}
                onSelect={() => toggleSelect(c.id)}
                bookmarked={isBookmarked(c.key)}
                onBookmark={() => toggleBookmark(c.key)}
                selectionMode={selected.length > 0}
                onDownload={() => void batch('download', c)}
                index={index}
                total={sorted.length}
                missing={
                  Math.floor(gridChapters[index - 1]?.n ?? NaN) !== Math.floor(c.n)
                    ? (gaps.get(Math.floor(c.n)) ?? 0)
                    : 0
                }
              />
            ))}
          </ul>
          {sorted.length > gridLimit && (
            <div className="mt-4 flex justify-center">
              <button
                type="button"
                onClick={() => setGridLimit((current) => current + GRID_PAGE_SIZE)}
                className="rounded-full border border-border/60 bg-surface/40 px-4 py-2 text-xs font-medium text-foreground transition hover:border-primary/50 hover:bg-accent"
              >
                Show more ({sorted.length - gridLimit} remaining)
              </button>
            </div>
          )}
        </>
      ) : (
        <ul
          ref={chapterWindow.ref}
          className="mt-4 divide-y divide-border/50 overflow-hidden rounded-xl border border-border/60 bg-surface/40"
          aria-label={meta.units}
        >
          {chapterWindow.top > 0 && <li aria-hidden="true" style={{ height: chapterWindow.top }} />}
          {visibleChapters.map((c, index) => (
            <ChapterListItem
              key={c.id}
              manga={manga}
              chapter={c}
              downloaded={downloadedIds.has(c.id)}
              isNew={newIds.has(c.id)}
              onToggleRead={(chapter) => {
                if (selected.includes(chapter.id) && selected.length > 1)
                  void batch(chapter.read ? 'unread' : 'read');
                else onToggleRead(chapter);
              }}
              onMarkPrevious={onMarkPrevious}
              markBelowLabels={markBelowLabels}
              selected={selected.includes(c.id)}
              onSelect={() => toggleSelect(c.id)}
              bookmarked={isBookmarked(c.key)}
              onBookmark={() => toggleBookmark(c.key)}
              selectionMode={selected.length > 0}
              onDownload={() => void batch('download', c)}
              index={chapterWindow.start + index}
              total={sorted.length}
              onNavigate={chapterWindow.onKeyDown}
              missing={
                // Once per whole number: on the first of its releases (or extras) in the list.
                Math.floor(visibleChapters[index - 1]?.n ?? NaN) !== Math.floor(c.n)
                  ? (gaps.get(Math.floor(c.n)) ?? 0)
                  : 0
              }
            />
          ))}
          {chapterWindow.bottom > 0 && (
            <li aria-hidden="true" style={{ height: chapterWindow.bottom }} />
          )}
        </ul>
      )}
    </div>
  );
}
