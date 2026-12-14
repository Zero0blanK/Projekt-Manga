'use client';

import { useEffect, useRef, useState, useMemo } from 'react';
import { ChapterSelectionLink } from './chapter-selection-link';
import { CHAPTER_CONTROLS_CLASS, CHAPTER_TOOLBAR_CLASS, stripNumberPrefix } from './chapter-row';
import { ChapterRowText } from './chapter-row-text';
import {
  ChapterSearch,
  STATUS_FILTERS,
  StatusFilterButtons,
  ViewModeToggle,
} from './chapter-controls';
import { UnitProgress } from './unit-progress';
import { useChapterWindow } from '@/lib/chapter-window';
import { useCoarsePointer } from '@/lib/use-coarse-pointer';
import { useProfilePreference } from '@/lib/profile-preferences';
import { parseChapterListView } from '@/lib/chapter-list-view';
import { KIND_META } from '@/lib/content-kinds';
import { formatPlaybackTime, resumeAt } from '@/lib/watch';
import type { Chapters, ContentKind } from '@projekt-manga/types';
import {
  markChapterAsRead,
  markChapterAsUnread,
  markPreviousChaptersAsRead,
  markPreviousChaptersAsUnread,
  addHistory,
  type ChapterBulkPayload,
  type HistoryEntry,
  type PublicUser,
} from '@projekt-manga/api-client';
import { toast } from '@/hooks/use-toast';
import { toastWithUndo } from '@/lib/undo-toast';
import { useChapterMarking } from '@/lib/chapter-marking';
import {
  formatRelative,
  knownGroup,
  passesChapterStatusFilter,
  sortByChapterNumber,
} from '@/lib/manga-data';
import { SortDirectionIcon, type SortDirection } from '@/components/sort-direction-toggle';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  Play,
  Download,
  Link2,
  Search,
  X,
  ArrowUpDown,
  ChevronDown,
  Eye,
  EyeOff,
  Check,
  CheckCheck,
  CheckCircle2,
  ListX,
  List,
  LayoutGrid,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { copySourceChapterLink } from '@/lib/source-url';
import { useChapterBookmarks } from '@/lib/chapter-bookmarks';
import { useChapterFilterScroll } from '@/lib/chapter-filter-scroll';
import { useCurrentUser } from '@/lib/session-resource';
import { fetchDownloads, useDownloads } from '@/lib/shared-queries';
import { queryClient, queryKeys } from '@/lib/query-client';

const GRID_PAGE_SIZE = 200;

/**
 * Chapter / episode list for a title reached through a source. Mirrors the library list —
 * same rows, grid cards, right-click actions, multi-select bulk actions, bookmarks, and
 * filters for both manga chapters and anime episodes.
 *
 * Read/watched state works here even with no library row: `chapter.manga_id` is nullable,
 * and the server's mark endpoints create the row from the payload when it doesn't exist yet
 * (`ensureChapterExists`), keying everything off source + slug.
 */
export function SourceChapterList({
  chapters,
  mangaSlug,
  sourceMangaId,
  sourceId,
  mangaTitle,
  thumbnailUrl,
  kind = 'manga',
  readChapterIds,
  chapterProgress,
  readerHref,
  onOpenChapter,
  onDownload,
  onReadChange,
  defaultSortDir = 'desc',
}: {
  chapters: Chapters[];
  mangaSlug: string;
  sourceMangaId: string;
  sourceId: string;
  mangaTitle: string;
  thumbnailUrl?: string;
  /** Content kind — drives Chapter vs Episode labels, progress format, and credit visibility. */
  kind?: ContentKind;
  /** Read/watched ids resolved by the parent, from the library row and from history. */
  readChapterIds: Set<string>;
  chapterProgress: Map<string, HistoryEntry>;
  readerHref: (chapterNumber: number, chapter: Chapters) => string;
  /** Optional click handler for opening a unit when navigation needs async setup first. */
  onOpenChapter?: (chapter: Chapters) => void;
  onDownload: (chapter: { id: string; name?: string; chapter_number: number }) => Promise<unknown>;
  /** Lets the parent keep its own copy in step (it owns the initial fetch). */
  onReadChange?: (readIds: Set<string>) => void;
  defaultSortDir?: SortDirection;
}) {
  const meta = KIND_META[kind];
  const unitLower = meta.unit.toLowerCase();
  const unitsLower = meta.units.toLowerCase();
  const pastVerbLower = meta.pastVerb.toLowerCase();
  const unreadLower = meta.unreadLabel.toLowerCase();
  const unitArticle = /^[aeiou]/i.test(unitLower) ? 'an' : 'a';
  const findUnitLabel = `Find ${unitArticle} ${unitLower}`;

  const coarsePointer = useCoarsePointer();
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<(typeof STATUS_FILTERS)[number]>('All');
  /** Scanlation group filter, matching the library chapter list. */
  const [group, setGroup] = useState('All');
  const [sortDir, setSortDir] = useState<SortDirection>(defaultSortDir);
  const oldestFirst = sortDir === 'asc';
  const [viewMode, setViewMode] = useProfilePreference(
    'chapterListView',
    parseChapterListView,
    'list',
  );
  const [selected, setSelected] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  useEffect(() => {
    const clear = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !batchBusy) setSelected([]);
    };
    window.addEventListener('keydown', clear);
    return () => window.removeEventListener('keydown', clear);
  }, [batchBusy]);
  const [downloading, setDownloading] = useState<Set<string>>(new Set());
  const { user, loading: sessionLoading } = useCurrentUser();
  const owner = user?.id ?? 'anonymous';
  const { data: allDownloads, isError: downloadsError } = useDownloads();
  const downloadedIds = useMemo(
    () =>
      new Set(
        (allDownloads ?? [])
          .filter(
            (download) =>
              download.source_id === sourceId &&
              download.status === 'COMPLETED' &&
              download.downloaded_path,
          )
          .map((download) => download.source_chapter_key),
      ),
    [allDownloads, sourceId],
  );
  const { isBookmarked, toggle: toggleBookmark } = useChapterBookmarks(chapters);
  const chapterHref = (chapter: Chapters) => {
    const raw = readerHref(chapter.chapter_number, chapter);
    if (!raw || raw.startsWith('#')) return raw || '#';
    const href = new URL(raw, 'https://reader.invalid');
    // Watch URLs carry `key=` directly; reader URLs address library rows by `chapterKey` and
    // preview rows by `chapterId`.
    if (!href.pathname.startsWith('/watch/')) {
      href.searchParams.set(
        href.pathname.startsWith('/reader/') ? 'chapterKey' : 'chapterId',
        chapter.id,
      );
    }
    return `${href.pathname}${href.search}${href.hash}`;
  };
  // Mirrors the prop so marks apply instantly; re-seeded whenever the parent's fetch lands.
  const [readIds, setReadIds] = useState<Set<string>>(readChapterIds);
  const readIdsRef = useRef(readChapterIds);
  const generation = useRef(0);
  const requestCurrent = (requestGeneration: number) =>
    !sessionLoading &&
    generation.current === requestGeneration &&
    (queryClient.getQueryData<PublicUser | null>(queryKeys.session)?.id ?? 'anonymous') === owner;

  useEffect(() => {
    readIdsRef.current = readChapterIds;
    setReadIds(readChapterIds);
  }, [readChapterIds]);

  // Chapters marked unread here since the parent's history last loaded: the server forgets
  // their page/position, so they read as not started.
  const [progressCleared, setProgressCleared] = useState<Set<string>>(new Set());
  useEffect(() => setProgressCleared(new Set()), [chapterProgress]);

  const applyRead = (next: Set<string>) => {
    readIdsRef.current = next;
    setReadIds(next);
    onReadChange?.(next);
  };

  /** The chapter fields the server needs to create the row if it doesn't exist yet, plus
   * `source` — the bulk endpoint only writes history when it knows which source to
   * attribute the read to. */
  const payloadFor = (c: Chapters): ChapterBulkPayload & { source: string } => ({
    id: c.id,
    name: c.name ?? undefined,
    url: c.url,
    scanlator: c.scanlator ?? undefined,
    chapter_number: c.chapter_number,
    release_date: c.release_date ?? undefined,
    page_count: c.page_count ?? undefined,
    source: sourceId,
  });

  // The marking flow itself (optimistic state, what a failure puts back, the undo) is
  // shared with the library list: lib/chapter-marking.ts.
  const {
    toggleRead,
    markPrevious,
    reset: resetMarks,
  } = useChapterMarking<Chapters>({
    begin: () => {
      const requestGeneration = generation.current;
      return requestCurrent(requestGeneration) ? () => requestCurrent(requestGeneration) : null;
    },
    rows: () => chapters,
    id: (c) => c.id,
    sourceKey: (c) => c.id,
    chapterNumber: (c) => c.chapter_number,
    isRead: (c) => readIdsRef.current.has(c.id),
    setRead: (changes) => {
      const next = new Set(readIdsRef.current);
      const unread: string[] = [];
      for (const [id, read] of changes) {
        if (read) next.add(id);
        else {
          next.delete(id);
          unread.push(id);
        }
      }
      applyRead(next);
      if (unread.length) setProgressCleared((current) => new Set([...current, ...unread]));
    },
    mark: (c, read) =>
      (read ? markChapterAsRead : markChapterAsUnread)(mangaSlug, c.id, payloadFor(c)),
    onMarked: (c, read, still) => {
      if (!read || !still()) return;
      void addHistory({
        source: sourceId,
        manga_slug: mangaSlug,
        source_manga_id: sourceMangaId,
        title: mangaTitle,
        thumbnail_url: thumbnailUrl || undefined,
        source_chapter_key: c.id,
        pages_read: c.page_count || 0,
      }).catch(() => {
        if (still())
          toast({
            description: `Marked ${pastVerbLower}, but not added to History.`,
          });
      });
    },
    markMany: (targets, read) =>
      (read ? markPreviousChaptersAsRead : markPreviousChaptersAsUnread)(
        mangaSlug,
        targets.map(payloadFor),
        {
          source_manga_id: sourceMangaId,
          title: mangaTitle,
          thumbnail_url: thumbnailUrl || undefined,
        },
      ),
    undoMany: (targets, read) => revertRead(targets, read),
    labels: {
      unit: unitLower,
      units: unitsLower,
      pastVerb: pastVerbLower,
      unreadLabel: unreadLower,
    },
  });

  /** Undoes a bulk mark: only `targets`, which are the chapters it changed. */
  async function revertRead(targets: Chapters[], read: boolean) {
    for (const target of targets) {
      if (readIdsRef.current.has(target.id) === read && !(await toggleRead(target)))
        throw new Error(`${meta.unit} state was not restored`);
    }
  }

  useEffect(() => {
    generation.current += 1;
    resetMarks();
    setDownloading(new Set());
    setSelected([]);
    setBatchBusy(false);
    return () => {
      generation.current += 1;
    };
  }, [owner, sessionLoading, sourceId, mangaSlug, resetMarks]);

  const download = async (fallback?: Chapters) => {
    const requestGeneration = generation.current;
    if (batchBusy || !requestCurrent(requestGeneration)) return;
    const ids = new Set(
      fallback && !selected.includes(fallback.id) ? [fallback.id] : selected.length ? selected : [],
    );
    const targets = chapters.filter((c) => ids.has(c.id));
    if (!targets.length) return;
    setBatchBusy(true);
    setDownloading(new Set(targets.map((c) => c.id)));
    const failed: string[] = [];
    try {
      const existing = await fetchDownloads(user?.id ?? null);
      const excluded = new Set(
        existing.filter((d) => d.status !== 'FAILED').map((d) => d.source_chapter_key),
      );
      for (const c of targets) {
        if (!requestCurrent(requestGeneration)) return;
        if (excluded.has(c.id)) continue;
        try {
          await onDownload({
            id: c.id,
            name: c.name || undefined,
            chapter_number: c.chapter_number,
          });
        } catch {
          failed.push(c.id);
        }
      }
      if (requestCurrent(requestGeneration)) {
        setSelected(failed);
        toast({
          description: failed.length
            ? `${failed.length} ${failed.length === 1 ? unitLower : unitsLower} couldn't be queued. Still selected.`
            : `Selected ${unitsLower} queued for download.`,
        });
      }
    } catch {
      if (requestCurrent(requestGeneration))
        toast({ description: "Couldn't check downloads. Try again." });
    } finally {
      if (requestCurrent(requestGeneration)) {
        setBatchBusy(false);
        setDownloading(new Set());
      }
    }
  };
  const markSelected = async (read: boolean) => {
    const version = generation.current;
    if (batchBusy || !requestCurrent(version)) return;
    setBatchBusy(true);
    const failed: string[] = [];
    try {
      const ids = new Set(selected);
      const changed: Chapters[] = [];
      for (const c of chapters.filter((c) => ids.has(c.id))) {
        if (!requestCurrent(version)) return;
        if (readIdsRef.current.has(c.id) === read) continue;
        if (await toggleRead(c)) changed.push(c);
        else failed.push(c.id);
      }
      if (!requestCurrent(version)) return;
      setSelected(failed);
      if (changed.length && !failed.length)
        toastWithUndo(
          `Marked ${changed.length} ${changed.length === 1 ? unitLower : unitsLower} as ${read ? pastVerbLower : unreadLower}`,
          () => revertRead(changed, read),
        );
    } finally {
      if (requestCurrent(version)) setBatchBusy(false);
    }
  };

  const copyLink = (chapter: Chapters) => {
    void copySourceChapterLink(
      { url: chapter.url, chapterNumber: chapter.chapter_number },
      sourceId,
    );
  };

  const q = query.trim().toLowerCase();
  const filtered = chapters.filter((c) => {
    if (
      status === 'Downloaded'
        ? sessionLoading || !allDownloads || !downloadedIds.has(c.id)
        : status === 'Bookmarked'
          ? !isBookmarked(c.id)
          : !passesChapterStatusFilter(readIds.has(c.id), status)
    )
      return false;
    if (q && !String(c.chapter_number).includes(q) && !(c.name ?? '').toLowerCase().includes(q))
      return false;
    if (meta.showMangaCredits && group !== 'All' && knownGroup(c.scanlator) !== group) return false;
    return true;
  });

  /** Groups that actually appear in this listing, so the control only exists when there is
   * a choice to make. */
  const allGroups = meta.showMangaCredits
    ? [
        ...new Set(chapters.map((c) => knownGroup(c.scanlator)).filter((g): g is string => !!g)),
      ].sort()
    : [];
  const sorted = sortByChapterNumber(filtered, sortDir);
  // "Unknown group" on every row says nothing; the column shows once any chapter has one.
  const showGroup = meta.showMangaCredits && chapters.some((c) => knownGroup(c.scanlator));
  const filterKey = JSON.stringify([q, status, group, sortDir]);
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

  const toggleSelect = (id: string) =>
    setSelected((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
    );

  const statusFilterLabel = (s: (typeof STATUS_FILTERS)[number]) => {
    if (s === 'Unread') return meta.unreadLabel;
    if (s === 'Read') return meta.pastVerb;
    return s;
  };

  const visibleStatusFilters = STATUS_FILTERS.filter(
    (s) => s !== 'Downloaded' || meta.supportsChapterDownloads,
  );

  const progressFor = (c: Chapters, read: boolean) => {
    const progress = progressCleared.has(c.id) ? undefined : chapterProgress.get(c.id);
    if (read || !progress) {
      return {
        pageProgress: null as { page: number; total: number } | null,
        playbackLabel: null as string | null,
        playbackPct: null as number | null,
      };
    }
    if (meta.progressMode === 'playback') {
      const savedSec = resumeAt(progress.last_position_sec, progress.duration_sec);
      if (savedSec <= 0) {
        return { pageProgress: null, playbackLabel: null, playbackPct: null };
      }
      const pct =
        progress.duration_sec && progress.duration_sec > 0
          ? Math.min(100, Math.round((savedSec / progress.duration_sec) * 100))
          : null;
      return {
        pageProgress: null,
        playbackLabel: formatPlaybackTime(savedSec),
        playbackPct: pct,
      };
    }
    const pageCount = c.page_count && c.page_count > 0 ? c.page_count : (progress.page_count ?? 0);
    const lastPage = progress.last_page_read ?? 0;
    const inProgress = lastPage > 0 && pageCount > lastPage;
    return {
      pageProgress: inProgress ? { page: lastPage, total: pageCount } : null,
      playbackLabel: null,
      playbackPct: null,
    };
  };

  const renderContextMenu = (c: Chapters, read: boolean) => (
    <ContextMenuContent>
      <ContextMenuItem
        disabled={batchBusy}
        onSelect={() => {
          if (selected.includes(c.id) && selected.length > 1) void markSelected(!read);
          else void toggleRead(c);
        }}
      >
        {read ? (
          <>
            <EyeOff className="mr-2 h-3.5 w-3.5" /> {meta.markUndoneLabel}
          </>
        ) : (
          <>
            <Eye className="mr-2 h-3.5 w-3.5" /> {meta.markDoneLabel}
          </>
        )}
      </ContextMenuItem>
      {/* Covers the rows below this one: newer chapters in an oldest-first list. */}
      <ContextMenuItem onSelect={() => markPrevious(c, true, oldestFirst ? 'newer' : 'older')}>
        <CheckCheck className="mr-2 h-3.5 w-3.5" />{' '}
        {oldestFirst ? `Mark this and below as ${pastVerbLower}` : meta.markPreviousDoneLabel}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => markPrevious(c, false, oldestFirst ? 'newer' : 'older')}>
        <ListX className="mr-2 h-3.5 w-3.5" />{' '}
        {oldestFirst ? `Mark this and below as ${unreadLower}` : meta.markPreviousUndoneLabel}
      </ContextMenuItem>
      <ContextMenuSeparator />
      {meta.supportsChapterDownloads && (
        <ContextMenuItem
          onSelect={() => void download(c)}
          disabled={batchBusy || downloading.has(c.id)}
        >
          <Download className="mr-2 h-3.5 w-3.5" /> Download{' '}
          {selected.includes(c.id) && selected.length > 1
            ? `${selected.length} selected ${unitsLower}`
            : unitLower}
        </ContextMenuItem>
      )}
      <ContextMenuItem onSelect={() => copyLink(c)}>
        <Link2 className="mr-2 h-3.5 w-3.5" /> Copy link
      </ContextMenuItem>
    </ContextMenuContent>
  );

  return (
    <div className="mt-12">
      {/* Held under the floating top nav while the list scrolls, as in the library list. */}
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
              done={chapters.filter((c) => readIds.has(c.id)).length}
              total={chapters.length}
              meta={meta}
            />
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
                </DropdownMenuContent>
              </DropdownMenu>
            )}

            <button
              type="button"
              onClick={() => setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))}
              // No aria-label: the visible text is the name, so it matches what someone
              // would say to a voice control. What pressing it *does* goes in the title,
              // which becomes the description rather than replacing the name.
              title={sortDir === 'desc' ? 'Switch to oldest first' : 'Switch to latest first'}
              className="flex items-center gap-1.5 rounded-full border border-border/60 bg-surface/40 px-3 py-1.5 text-xs text-muted-foreground transition hover:border-border hover:text-foreground"
            >
              <ArrowUpDown className="h-3.5 w-3.5" />
              {sortDir === 'desc' ? 'Latest first' : 'Oldest first'}
              <SortDirectionIcon direction={sortDir} />
            </button>

            <ViewModeToggle value={viewMode} onChange={setViewMode} />
          </div>
        </div>
        {status === 'Downloaded' && downloadsError && (
          <p role="status" className="mt-2 text-xs text-destructive">
            Download status could not be loaded. Refresh this page to retry.
          </p>
        )}
        {selected.length > 0 && (
          <div
            role="toolbar"
            aria-label={`Selected ${unitLower} actions`}
            className="mt-2 flex flex-wrap items-center gap-3 rounded-xl border border-primary/30 bg-background p-3 text-xs shadow-lg"
          >
            <span role="status" className="font-semibold">
              {selected.length} selected
            </span>
            {meta.supportsChapterDownloads && (
              <button
                type="button"
                disabled={batchBusy}
                className="text-primary"
                onClick={() => void download()}
              >
                Download
              </button>
            )}
            <button
              type="button"
              disabled={batchBusy}
              className="text-primary"
              onClick={() => void markSelected(true)}
            >
              {meta.markDoneShort}
            </button>
            <button
              type="button"
              disabled={batchBusy}
              className="text-primary"
              onClick={() => void markSelected(false)}
            >
              {meta.markUndoneShort}
            </button>
            <button type="button" disabled={batchBusy} onClick={() => setSelected([])}>
              Clear
            </button>
          </div>
        )}
      </div>
      {selected.length === 0 && (
        <p className="mt-1 text-xs text-muted-foreground">
          {coarsePointer
            ? `Long-press ${unitArticle} ${unitLower} to select it.`
            : `Hold ${unitArticle} ${unitLower} or press Space to select. Right-click for actions.`}
        </p>
      )}

      {sorted.length === 0 ? (
        <div className="mt-4 rounded-xl border border-dashed border-border/60 p-8 text-center text-sm text-muted-foreground">
          {chapters.length === 0
            ? `This source lists no ${unitsLower} for this title yet.`
            : `No ${unitsLower} match your filters.`}
        </div>
      ) : viewMode === 'grid' ? (
        <>
          <ul aria-label={meta.units} className="mt-4 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {gridChapters.map((c, index) => {
              const read = readIds.has(c.id);
              const isSelected = selected.includes(c.id);
              const downloaded = downloadedIds.has(c.id);
              const { pageProgress, playbackLabel, playbackPct } = progressFor(c, read);
              const progressLabel =
                playbackLabel ??
                (pageProgress ? `${pageProgress.page} / ${pageProgress.total}` : null);
              const groupName = meta.showMangaCredits ? knownGroup(c.scanlator) : '';
              const dateLabel = c.release_date ? formatRelative(c.release_date) : null;
              const metaParts = [groupName || null, dateLabel].filter((part): part is string =>
                Boolean(part),
              );
              const title = c.name || `${meta.unit} ${c.chapter_number}`;

              return (
                <ContextMenu key={c.id} modal={false}>
                  <ContextMenuTrigger asChild>
                    <li
                      aria-setsize={sorted.length}
                      aria-posinset={index + 1}
                      className={`relative flex items-center gap-1 overflow-hidden rounded-2xl border p-2.5 transition ${
                        isSelected
                          ? 'border-primary/60 bg-primary/15 ring-1 ring-inset ring-primary/40'
                          : 'border-border/50 bg-card/40 hover:border-primary/50 hover:bg-accent'
                      } ${read && !isSelected ? 'opacity-75 hover:opacity-100' : ''}`}
                    >
                      <ChapterSelectionLink
                        label={`${meta.unit} ${c.chapter_number}${c.name && c.name !== `${meta.unit} ${c.chapter_number}` ? ` · ${c.name}` : ''}${groupName ? ` · ${groupName}` : ''}`}
                        href={chapterHref(c)}
                        selected={isSelected}
                        selectionMode={selected.length > 0}
                        disabled={batchBusy}
                        index={index}
                        onNavigate={() => undefined}
                        onSelect={() => toggleSelect(c.id)}
                        onOpen={onOpenChapter ? () => onOpenChapter(c) : undefined}
                        className="flex min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-2 focus-visible:outline-primary"
                      >
                        <span
                          className={`relative grid h-12 w-12 shrink-0 place-items-center rounded-xl text-sm font-semibold tabular-nums transition ${
                            read
                              ? 'bg-muted/70 text-muted-foreground/80'
                              : 'bg-muted text-foreground group-hover:bg-primary/15'
                          }`}
                        >
                          <span className="transition group-hover:opacity-0">
                            {c.chapter_number}
                          </span>
                          <Play
                            className="absolute h-5 w-5 fill-current text-primary opacity-0 transition group-hover:opacity-100"
                            aria-hidden="true"
                          />
                          {read ? (
                            <span
                              aria-hidden="true"
                              className="absolute -bottom-0.5 -right-0.5 grid h-4 w-4 place-items-center rounded-full bg-background ring-1 ring-border"
                            >
                              <Check
                                className="h-2.5 w-2.5 text-muted-foreground"
                                strokeWidth={3}
                              />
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
                              read ? 'text-muted-foreground' : 'font-medium text-foreground'
                            }`}
                          >
                            {/* The badge already shows the number. */}
                            {stripNumberPrefix(title, c.chapter_number) || title}
                          </span>
                          {(progressLabel || metaParts.length > 0) && (
                            <span className="block truncate text-xs tabular-nums text-muted-foreground">
                              {progressLabel && (
                                <span className="font-medium text-primary">{progressLabel}</span>
                              )}
                              {progressLabel && metaParts.length > 0 ? ' · ' : ''}
                              {metaParts.join(' · ')}
                            </span>
                          )}
                          {downloaded && meta.supportsChapterDownloads && (
                            <span className="inline-flex items-center gap-0.5 rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                              <CheckCircle2 className="h-2.5 w-2.5" aria-hidden="true" /> Offline
                            </span>
                          )}
                        </span>
                      </ChapterSelectionLink>

                      <button
                        type="button"
                        aria-label={`${isBookmarked(c.id) ? 'Unbookmark' : 'Bookmark'} ${unitLower} ${c.chapter_number}`}
                        aria-pressed={isBookmarked(c.id)}
                        className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-sm text-primary hover:bg-background/60 focus-visible:outline-2 focus-visible:outline-primary"
                        onClick={() => toggleBookmark(c.id)}
                      >
                        {isBookmarked(c.id) ? '★' : '☆'}
                      </button>

                      {playbackPct !== null && (
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 bg-muted"
                        >
                          <span
                            className="block h-full bg-primary"
                            style={{ width: `${playbackPct}%` }}
                          />
                        </span>
                      )}
                    </li>
                  </ContextMenuTrigger>
                  {renderContextMenu(c, read)}
                </ContextMenu>
              );
            })}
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
          aria-label={meta.units}
          className="mt-4 divide-y divide-border/50 overflow-hidden rounded-xl border border-border/60 bg-surface/40"
        >
          {chapterWindow.top > 0 && <li aria-hidden="true" style={{ height: chapterWindow.top }} />}
          {visibleChapters.map((c, index) => {
            const read = readIds.has(c.id);
            const downloaded = downloadedIds.has(c.id);
            const { pageProgress, playbackLabel } = progressFor(c, read);
            const groupName = meta.showMangaCredits ? knownGroup(c.scanlator) : '';
            return (
              <ContextMenu key={c.id} modal={false}>
                <ContextMenuTrigger asChild>
                  <li
                    aria-setsize={sorted.length}
                    aria-posinset={chapterWindow.start + index + 1}
                    className={`flex h-12 items-center ${selected.includes(c.id) ? 'bg-primary/15 ring-1 ring-inset ring-primary/40' : 'transition-colors hover:bg-accent'}`}
                  >
                    <button
                      type="button"
                      aria-label={`${isBookmarked(c.id) ? 'Unbookmark' : 'Bookmark'} ${unitLower} ${c.chapter_number}`}
                      aria-pressed={isBookmarked(c.id)}
                      // 36px tap target, matching the library's chapter rows.
                      className="ml-1.5 grid h-9 w-9 shrink-0 place-items-center rounded-lg text-sm text-primary hover:bg-accent focus-visible:outline-2 focus-visible:outline-primary"
                      onClick={() => toggleBookmark(c.id)}
                    >
                      {isBookmarked(c.id) ? '★' : '☆'}
                    </button>
                    <ChapterSelectionLink
                      label={`${meta.unit} ${c.chapter_number}${c.name && c.name !== `${meta.unit} ${c.chapter_number}` ? ` · ${c.name}` : ''}${groupName ? ` · ${groupName}` : ''}`}
                      href={chapterHref(c)}
                      selected={selected.includes(c.id)}
                      selectionMode={selected.length > 0}
                      disabled={batchBusy}
                      index={chapterWindow.start + index}
                      onNavigate={chapterWindow.onKeyDown}
                      onSelect={() => toggleSelect(c.id)}
                      onOpen={onOpenChapter ? () => onOpenChapter(c) : undefined}
                    >
                      <ChapterRowText
                        number={c.chapter_number}
                        title={c.name || `${meta.unit} ${c.chapter_number}`}
                        date={c.release_date ? formatRelative(c.release_date) : null}
                        group={groupName}
                        read={read}
                        unitShort={meta.unitShort}
                        showGroup={showGroup}
                        progressTextOverride={playbackLabel}
                        progress={pageProgress}
                      />
                      {downloaded && meta.supportsChapterDownloads && (
                        <span
                          title={`Downloaded for offline ${meta.verbIng.toLowerCase()}`}
                          className="flex shrink-0 items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary"
                        >
                          <CheckCircle2 className="h-3 w-3" /> Offline
                        </span>
                      )}
                      <Play className="h-4 w-4 shrink-0 text-muted-foreground opacity-0 transition group-hover:text-primary group-hover:opacity-100" />
                    </ChapterSelectionLink>
                  </li>
                </ContextMenuTrigger>
                {renderContextMenu(c, read)}
              </ContextMenu>
            );
          })}
          {chapterWindow.bottom > 0 && (
            <li aria-hidden="true" style={{ height: chapterWindow.bottom }} />
          )}
        </ul>
      )}
    </div>
  );
}
