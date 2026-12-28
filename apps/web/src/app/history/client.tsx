'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { CONTENT_KIND_VALUES, type ContentKind } from '@projekt-manga/types';
import { KIND_META, kindOf, sourceKindOf } from '@/lib/content-kinds';
import { formatPlaybackTime } from '@/lib/watch';
import { useMangaLibrary, useSources } from '@/lib/library-store';
import { SegmentedTabs, type SegmentedTabOption } from '@/components/media';
import { toast } from '@/hooks/use-toast';
import { ToastAction } from '@/components/ui/toast';
import { formatRelative, formatDuration } from '@/lib/manga-data';
import {
  deleteHistory,
  deleteHistoryBulk,
  type HistoryEntry as ApiHistoryEntry,
} from '@projekt-manga/api-client';
import { historyThumbnailUrl } from '@/lib/history-thumbnail';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Checkbox } from '@/components/ui/checkbox';
import { Cover } from '@/components/cover';
import { PageShell, PageHeader, EmptyState, RowList } from '@/components/page-shell';
import { LoadError } from '@/components/load-error';
import { RowListSkeleton } from '@/components/skeletons';
import { Clock3, Play, Trash2, X, ChevronDown } from 'lucide-react';
import { historyEntryKind, historyResumeHref, historyTitleHref } from '@/lib/history-navigation';
import { invalidateHistory, useHistory } from '@/lib/shared-queries';

type KindFilter = 'all' | ContentKind;

type JoinedEntry = {
  source: string;
  id: string;
  /** All underlying history row IDs represented by this entry (includes merged duplicates). */
  ids: string[];
  chapterKey: string | null;
  mangaId: string;
  kind: ContentKind;
  titleHref: string;
  resumeHref: string;
  title: string;
  thumbnailUrl: string | null;
  chapter: number | null;
  chapterTitle: string;
  readAt: string;
  progress: number;
  progressLabel: string;
  /** Milliseconds actually spent reading or watching this unit, from the viewer's own clock. */
  timeReadMs: number;
};

function formatEntryProgress(
  e: ApiHistoryEntry,
  kind: ContentKind,
): { progress: number; progressLabel: string } {
  const meta = KIND_META[kind];
  if (meta.progressMode === 'playback') {
    if (e.is_read) {
      return { progress: 1, progressLabel: meta.pastVerb };
    }
    const pos = e.last_position_sec ?? 0;
    const dur = e.duration_sec ?? 0;
    if (pos > 0) {
      if (dur > 0) {
        return {
          progress: Math.min(1, pos / dur),
          progressLabel: `${formatPlaybackTime(pos)} / ${formatPlaybackTime(dur)}`,
        };
      }
      return { progress: 0.25, progressLabel: formatPlaybackTime(pos) };
    }
    return { progress: 0, progressLabel: meta.unreadLabel };
  }

  if (e.page_count > 0) {
    const ratio = Math.min(1, e.last_page_read / e.page_count);
    return { progress: ratio, progressLabel: `${Math.round(ratio * 100)}%` };
  }
  if (e.last_page_read > 0) {
    return { progress: 0, progressLabel: `Page ${e.last_page_read}` };
  }
  if (e.is_read) {
    return { progress: 1, progressLabel: meta.pastVerb };
  }
  return { progress: 0, progressLabel: '0%' };
}

function toJoined(
  e: ApiHistoryEntry,
  libraryKinds: ReadonlyMap<string, ContentKind>,
  sourceKinds: ReadonlyMap<string, ContentKind>,
): JoinedEntry {
  const fallbackKind =
    (e.manga_id ? libraryKinds.get(e.manga_id) : undefined) ?? sourceKinds.get(e.source);
  const kind = historyEntryKind(e, fallbackKind);
  const meta = KIND_META[kind];
  const mangaId = e.manga_id ?? `${e.source}\0${e.manga_slug}`;
  const { progress, progressLabel } = formatEntryProgress(e, kind);
  const rawChapter =
    typeof e.chapter_number === 'number' && Number.isFinite(e.chapter_number)
      ? e.chapter_number
      : null;
  const chapter = rawChapter !== null && rawChapter >= 0 ? rawChapter : null;
  const rawName = (
    e.name ??
    (e as ApiHistoryEntry & { chapter_name?: string | null }).chapter_name ??
    ''
  ).trim();
  const chapterKey = e.chapter_id ?? e.source_chapter_key ?? null;
  return {
    source: e.source,
    id: e.id,
    ids: [e.id],
    chapterKey,
    mangaId,
    kind,
    titleHref: historyTitleHref(e, kind),
    resumeHref: historyResumeHref(e, kind),
    title: e.title ?? e.manga_slug,
    // The API already returns the source thumbnail; route it through the image proxy.
    thumbnailUrl: historyThumbnailUrl(e.thumbnail_url, e.source, e.manga_id, e.manga_slug),
    chapter,
    chapterTitle: rawName || (chapter !== null ? `${meta.unit} ${chapter}` : meta.unit),
    readAt: e.last_read || e.read_at,
    progress,
    progressLabel,
    timeReadMs: e.time_read ?? 0,
  };
}

/** Collapses duplicate history rows for the same manga + chapter into a single entry,
 * preserving the newest timestamp/progress, summing timeReadMs, and retaining all row IDs
 * so deleting or undoing acts on every underlying duplicate row together. */
function deduplicateJoinedEntries(entries: JoinedEntry[]): JoinedEntry[] {
  const byChapter = new Map<string, JoinedEntry>();
  const result: JoinedEntry[] = [];
  for (const entry of entries) {
    if (!entry.chapterKey) {
      result.push(entry);
      continue;
    }
    const key = `${entry.mangaId}\0${entry.chapterKey}`;
    const existing = byChapter.get(key);
    if (!existing) {
      const copy: JoinedEntry = { ...entry, ids: [...entry.ids] };
      byChapter.set(key, copy);
      result.push(copy);
    } else {
      existing.ids.push(...entry.ids);
      existing.timeReadMs += entry.timeReadMs;
      if (!existing.thumbnailUrl && entry.thumbnailUrl) {
        existing.thumbnailUrl = entry.thumbnailUrl;
      }
    }
  }
  return result;
}

/** How long a removed entry stays hidden-but-recoverable before the delete actually
 * reaches the server — gives the "Undo" toast action something to cancel. */
const REMOVE_GRACE_MS = 5000;

/** Number of history rows (each SingleRow or GroupedRow) mounted per infinite-scroll batch.
 * Keeps initial render and cover image loading fast even with thousands of history entries. */
export const HISTORY_PAGE_SIZE = 25;

function useHistoryEntries() {
  const { data, isPending: loading, error, refetch } = useHistory();
  const { manga: library } = useMangaLibrary();
  const { sources } = useSources();
  const libraryKinds = useMemo(
    () => new Map(library.map((item) => [item.id, kindOf(item)] as const)),
    [library],
  );
  const sourceKinds = useMemo(
    () => new Map(sources.map((source) => [source.id, sourceKindOf(source)] as const)),
    [sources],
  );
  const entries = useMemo(
    () =>
      deduplicateJoinedEntries(
        (data ?? []).map((entry) => toJoined(entry, libraryKinds, sourceKinds)),
      ),
    [data, libraryKinds, sourceKinds],
  );
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(new Set());
  const pendingBatches = useRef<
    Map<number, { timer: ReturnType<typeof setTimeout>; ids: string[] }>
  >(new Map());
  const nextBatchId = useRef(0);

  // A scheduled delete still lands if the reader navigates away inside the grace window.
  // Batching each removal onto a single timer avoids firing N parallel requests and N toasts.
  const scheduleRemove = (ids: string[]) => {
    if (ids.length === 0) return;
    setHiddenIds((prev) => new Set([...prev, ...ids]));
    const batchId = ++nextBatchId.current;
    const batchIds = [...ids];
    const timer = setTimeout(() => {
      pendingBatches.current.delete(batchId);
      const runDelete =
        typeof deleteHistoryBulk === 'function'
          ? deleteHistoryBulk(batchIds)
          : Promise.all(batchIds.map((id) => deleteHistory(id)));
      runDelete.then(invalidateHistory).catch(() => {
        // Un-hide them: the rows are still on the server, so leaving them hidden would
        // make entries silently reappear on the next load with no explanation.
        setHiddenIds((prev) => {
          const next = new Set(prev);
          for (const id of batchIds) next.delete(id);
          return next;
        });
        toast({
          variant: 'destructive',
          description:
            batchIds.length === 1
              ? "Couldn't remove that entry — it's back."
              : `Couldn't remove ${batchIds.length} entries — they're back.`,
        });
      });
    }, REMOVE_GRACE_MS);
    pendingBatches.current.set(batchId, { timer, ids: batchIds });
  };

  const undo = (ids: string[]) => {
    const idSet = new Set(ids);
    for (const [batchId, batch] of pendingBatches.current) {
      if (batch.ids.some((id) => idSet.has(id))) {
        clearTimeout(batch.timer);
        pendingBatches.current.delete(batchId);
      }
    }
    setHiddenIds((prev) => {
      const next = new Set(prev);
      ids.forEach((id) => next.delete(id));
      return next;
    });
  };

  const visible = useMemo(
    () => entries.filter((e) => !e.ids.every((id) => hiddenIds.has(id))),
    [entries, hiddenIds],
  );

  return {
    entries: visible,
    loading,
    error,
    retry: () => void refetch(),
    scheduleRemove,
    undo,
  };
}

const RANGE_OPTIONS = ['All time', 'Today', 'Yesterday', 'Last 7 days', 'Last 30 days'] as const;
type RangeFilter = (typeof RANGE_OPTIONS)[number];

function withinRange(readAt: string, range: RangeFilter): boolean {
  if (range === 'All time') return true;
  const now = new Date();
  const d = new Date(readAt);
  if (range === 'Today') return d.toDateString() === now.toDateString();
  if (range === 'Yesterday') {
    const yest = new Date(now);
    yest.setDate(yest.getDate() - 1);
    return d.toDateString() === yest.toDateString();
  }
  const days = range === 'Last 7 days' ? 7 : 30;
  return now.getTime() - d.getTime() <= days * 24 * 3600_000;
}

function groupByDay(entries: JoinedEntry[]) {
  const groups: Record<string, JoinedEntry[]> = {};
  for (const e of entries) {
    const d = new Date(e.readAt);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    (groups[key] ||= []).push(e);
  }
  return groups;
}

function dayLabel(day: string): string {
  const date = new Date(`${day}T12:00:00`);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Today';
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return date.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

/** Consecutive-preserving grouping — entries already come newest-first per title. */
function groupByManga(entries: JoinedEntry[]) {
  const order: string[] = [];
  const byManga = new Map<string, JoinedEntry[]>();
  for (const e of entries) {
    if (!byManga.has(e.mangaId)) {
      byManga.set(e.mangaId, []);
      order.push(e.mangaId);
    }
    byManga.get(e.mangaId)!.push(e);
  }
  return order.map((id) => byManga.get(id)!);
}

function ProgressRow({ entry }: { entry: JoinedEntry }) {
  return (
    <div className="mt-2 flex items-center gap-3">
      <div className="h-1 w-40 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-gradient-primary"
          style={{ width: `${entry.progress * 100}%` }}
        />
      </div>
      <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground">
        {entry.progressLabel}
      </span>
    </div>
  );
}

/** Short label for one chapter/episode, gracefully handling unnumbered (-1 / null) chapters. */
function unitShortLabel(unit: string, number: number | null, title: string) {
  if (number !== null && number >= 0) return `${unit} ${number}`;
  const name = title.trim();
  return name || unit;
}

/** "Chapter 3 · The Duel" or "Episode 3 · The Duel", omitting duplicate titles and -1 sentinels. */
function unitLine(unit: string, number: number | null, title: string) {
  const name = title.trim();
  if (number === null || number < 0) return name || unit;
  const prefix = `${unit} ${number}`;
  return name && name !== prefix ? `${prefix} · ${name}` : prefix;
}

/** A single, ungrouped history row — used when a title has only one entry in view. */
function SingleRow({
  e,
  onRemove,
}: {
  e: JoinedEntry;
  onRemove: (entries: JoinedEntry[]) => void;
}) {
  const meta = KIND_META[e.kind];
  return (
    <li className="group flex items-center gap-4 p-4 transition hover:bg-accent/40">
      <Cover
        sourceId={e.source}
        src={e.thumbnailUrl}
        alt={e.title}
        className="h-16 w-12 shrink-0"
      />
      <div className="min-w-0 flex-1">
        <Link
          href={e.titleHref}
          className="block truncate text-sm font-semibold text-foreground group-hover:text-primary"
        >
          {e.title}
        </Link>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">
          {unitLine(meta.unit, e.chapter, e.chapterTitle)}
        </p>
        <ProgressRow entry={e} />
      </div>
      <div className="hidden shrink-0 text-right text-xs text-muted-foreground md:block">
        {formatRelative(e.readAt)}
      </div>
      <Link
        href={e.resumeHref}
        className="flex shrink-0 items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground transition hover:opacity-90"
      >
        <Play className="h-3 w-3 fill-current" /> Resume
      </Link>
      <button
        type="button"
        onClick={() => onRemove([e])}
        aria-label="Remove from history"
        className="grid h-8 w-8 pointer-coarse:size-11 pointer-coarse:opacity-100 shrink-0 place-items-center rounded-lg text-muted-foreground opacity-0 transition hover:bg-accent hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </li>
  );
}

/** Multiple units opened for the same title — collapsed behind a dropdown so one series
 * opened many times in a session doesn't flood the list with repeat rows. */
function GroupedRow({
  entries,
  onRemove,
}: {
  entries: JoinedEntry[];
  onRemove: (entries: JoinedEntry[]) => void;
}) {
  const latest = entries[0];
  const meta = KIND_META[latest.kind];
  const unitsLower = meta.units.toLowerCase();
  const pastVerbLower = meta.pastVerb.toLowerCase();
  return (
    <li className="group flex items-center gap-4 p-4 transition hover:bg-accent/40">
      <Cover
        sourceId={latest.source}
        src={latest.thumbnailUrl}
        alt={latest.title}
        className="h-16 w-12 shrink-0"
      />
      <div className="min-w-0 flex-1">
        <Link
          href={latest.titleHref}
          className="block truncate text-sm font-semibold text-foreground group-hover:text-primary"
        >
          {latest.title}
        </Link>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">
          {entries.length} {unitsLower} {pastVerbLower} · latest{' '}
          {unitShortLabel(meta.unit, latest.chapter, latest.chapterTitle)}
        </p>
        <ProgressRow entry={latest} />
      </div>
      <div className="hidden shrink-0 text-right text-xs text-muted-foreground md:block">
        {formatRelative(latest.readAt)}
      </div>

      <DropdownMenu modal={false}>
        <DropdownMenuTrigger className="flex shrink-0 items-center gap-1 rounded-full border border-border/60 bg-background/60 px-3 py-1.5 text-[11px] font-medium tabular-nums text-foreground transition-colors hover:bg-accent">
          {entries.length} {unitsLower} <ChevronDown className="h-3 w-3 opacity-60" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-80 overflow-hidden p-0">
          <div className="flex items-center justify-between gap-2 border-b border-border/50 bg-surface/60 px-3 py-2">
            <span className="text-xs font-semibold tabular-nums text-foreground">
              {entries.length} {unitsLower}
            </span>
            <button
              type="button"
              onClick={() => onRemove(entries)}
              className="text-[11px] font-medium text-muted-foreground transition-colors hover:text-destructive"
            >
              Clear all
            </button>
          </div>
          <div className="max-h-72 space-y-0.5 overflow-y-auto p-1.5">
            {entries.map((e) => {
              const label = unitLine(meta.unit, e.chapter, e.chapterTitle);
              const shortLabel = unitShortLabel(meta.unit, e.chapter, e.chapterTitle);
              return (
                <div
                  key={e.id}
                  className="group/item flex items-center gap-1.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-accent/60"
                >
                  <Link href={e.resumeHref} className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-foreground group-hover/item:text-primary">
                      {label}
                    </span>
                    <span className="mt-0.5 block truncate text-[11px] tabular-nums text-muted-foreground">
                      {e.progressLabel} · {formatRelative(e.readAt)}
                    </span>
                  </Link>
                  <button
                    type="button"
                    onClick={() => onRemove([e])}
                    aria-label={`Remove ${shortLabel}`}
                    className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground/60 transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        </DropdownMenuContent>
      </DropdownMenu>

      <Link
        href={latest.resumeHref}
        className="flex shrink-0 items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground transition hover:opacity-90"
      >
        <Play className="h-3 w-3 fill-current" /> Resume
      </Link>
      <button
        type="button"
        onClick={() => onRemove(entries)}
        aria-label={`Remove ${latest.title} from history`}
        className="grid h-8 w-8 pointer-coarse:size-11 pointer-coarse:opacity-100 shrink-0 place-items-center rounded-lg text-muted-foreground opacity-0 transition hover:bg-accent hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </li>
  );
}

export function HistoryPageClient() {
  const { entries: history, loading, error, retry, scheduleRemove, undo } = useHistoryEntries();
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [filterRange, setFilterRange] = useState<RangeFilter>('All time');
  const [clearOpen, setClearOpen] = useState(false);
  const [selectedDays, setSelectedDays] = useState<Set<string>>(new Set());
  const [visibleRowLimit, setVisibleRowLimit] = useState(HISTORY_PAGE_SIZE);
  const loadMoreRef = useRef<HTMLDivElement>(null);

  const presentKinds = useMemo(
    () => CONTENT_KIND_VALUES.filter((k) => history.some((entry) => entry.kind === k)),
    [history],
  );
  const showKindTabs = presentKinds.length > 1;
  const effectiveKind: KindFilter = showKindTabs ? kindFilter : 'all';

  const kindTabs = useMemo<SegmentedTabOption<KindFilter>[]>(
    () => [
      { value: 'all', label: 'All', count: history.length },
      ...presentKinds.map((k) => ({
        value: k,
        label: KIND_META[k].label,
        icon: KIND_META[k].icon,
        count: history.filter((entry) => entry.kind === k).length,
      })),
    ],
    [history, presentKinds],
  );

  const scopedHistory = useMemo(
    () =>
      effectiveKind === 'all' ? history : history.filter((entry) => entry.kind === effectiveKind),
    [history, effectiveKind],
  );

  const removeWithUndo = (entries: JoinedEntry[]) => {
    if (entries.length === 0) return;
    const ids = entries.flatMap((e) => e.ids);
    scheduleRemove(ids);
    const kinds = new Set(entries.map((e) => e.kind));
    const singleMeta = kinds.size === 1 ? KIND_META[[...kinds][0]] : null;
    const unitWord = singleMeta
      ? entries.length === 1
        ? singleMeta.unit.toLowerCase()
        : singleMeta.units.toLowerCase()
      : entries.length === 1
        ? 'entry'
        : 'entries';
    toast({
      description: `${entries.length} ${unitWord} removed from history`,
      action: (
        <ToastAction altText="Undo" onClick={() => undo(ids)}>
          Undo
        </ToastAction>
      ),
    });
  };

  const visible = useMemo(
    () => scopedHistory.filter((e) => withinRange(e.readAt, filterRange)),
    [scopedHistory, filterRange],
  );
  const filtersActive = filterRange !== 'All time' || effectiveKind !== 'all';

  const daySections = useMemo(
    () =>
      Object.entries(groupByDay(visible)).map(([day, items]) => ({
        day,
        label: dayLabel(day),
        mangaGroups: groupByManga(items),
      })),
    [visible],
  );

  const totalRenderedRows = useMemo(
    () => daySections.reduce((sum, section) => sum + section.mangaGroups.length, 0),
    [daySections],
  );

  // Reset the infinite-scroll window whenever the active filter changes so switching tabs
  // or date ranges never mounts hundreds of rows at once.
  useEffect(() => {
    setVisibleRowLimit(HISTORY_PAGE_SIZE);
  }, [effectiveKind, filterRange]);

  const renderedSections = useMemo(() => {
    let remaining = visibleRowLimit;
    const out: Array<{ day: string; label: string; mangaGroups: JoinedEntry[][] }> = [];
    for (const section of daySections) {
      if (remaining <= 0) break;
      if (section.mangaGroups.length <= remaining) {
        out.push(section);
        remaining -= section.mangaGroups.length;
      } else {
        out.push({
          ...section,
          mangaGroups: section.mangaGroups.slice(0, remaining),
        });
        remaining = 0;
      }
    }
    return out;
  }, [daySections, visibleRowLimit]);

  const hasMoreRows = visibleRowLimit < totalRenderedRows;
  const remainingRows = Math.max(0, totalRenderedRows - visibleRowLimit);

  const loadMoreRows = useCallback(() => {
    setVisibleRowLimit((current) => Math.min(totalRenderedRows, current + HISTORY_PAGE_SIZE));
  }, [totalRenderedRows]);

  useEffect(() => {
    const sentinel = loadMoreRef.current;
    if (!sentinel || !hasMoreRows || loading || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          loadMoreRows();
        }
      },
      { rootMargin: '400px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMoreRows, loading, loadMoreRows]);

  // Real accrued time from the reader/player clock (history.time_read), not an estimate —
  // matches the figure Settings > Statistics reports from the same field.
  const totalTimeMs = useMemo(
    () => scopedHistory.reduce((sum, e) => sum + e.timeReadMs, 0),
    [scopedHistory],
  );

  const activeSingleKind: ContentKind | null =
    effectiveKind !== 'all' ? effectiveKind : presentKinds.length === 1 ? presentKinds[0] : null;
  const activeMeta = activeSingleKind ? KIND_META[activeSingleKind] : null;
  const countWord = activeMeta
    ? scopedHistory.length === 1
      ? activeMeta.unit.toLowerCase()
      : activeMeta.units.toLowerCase()
    : scopedHistory.length === 1
      ? 'entry'
      : 'entries';
  const durationActivityLabel = activeMeta
    ? activeMeta.verbIng.toLowerCase()
    : 'reading & watching';

  // The clear-history dialog works over the full history — it's a page-wide action.
  const allDayGroups = useMemo(() => groupByDay(history), [history]);
  const dayEntries = Object.entries(allDayGroups);
  const selectedCount = dayEntries
    .filter(([day]) => selectedDays.has(day))
    .reduce((sum, [, items]) => sum + items.length, 0);

  const toggleDay = (day: string) =>
    setSelectedDays((prev) => {
      const next = new Set(prev);
      if (next.has(day)) next.delete(day);
      else next.add(day);
      return next;
    });

  const confirmClear = () => {
    const toRemove = dayEntries
      .filter(([day]) => selectedDays.has(day))
      .flatMap(([, items]) => items);
    removeWithUndo(toRemove);
  };

  return (
    <PageShell>
      <PageHeader
        title="History"
        description={
          <>
            <span className="text-foreground">{scopedHistory.length}</span> {countWord}
            {totalTimeMs > 0 && (
              <>
                {' · '}
                <span className="text-foreground">{formatDuration(totalTimeMs)}</span> of{' '}
                {durationActivityLabel}
              </>
            )}
          </>
        }
        actions={
          history.length > 0 ? (
            <>
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger className="flex h-9 items-center gap-2 rounded-lg border border-border/60 px-3 text-xs text-muted-foreground hover:text-foreground">
                  <Clock3 className="h-3.5 w-3.5" /> {filterRange}
                  <ChevronDown className="h-3 w-3 opacity-60" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {RANGE_OPTIONS.map((r) => (
                    <DropdownMenuItem
                      key={r}
                      onSelect={() => setFilterRange(r)}
                      className={r === filterRange ? 'text-primary' : ''}
                    >
                      {r}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>

              <AlertDialog
                open={clearOpen}
                onOpenChange={(v) => {
                  setClearOpen(v);
                  if (v) setSelectedDays(new Set(Object.keys(allDayGroups)));
                }}
              >
                <AlertDialogTrigger asChild>
                  <button
                    type="button"
                    className="flex h-9 items-center gap-2 rounded-lg border border-border/60 px-3 text-xs text-muted-foreground hover:text-foreground"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Clear history
                  </button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Clear history</AlertDialogTitle>
                    <AlertDialogDescription>
                      Choose which days to remove. You can undo this right after from the
                      confirmation toast.
                    </AlertDialogDescription>
                  </AlertDialogHeader>

                  <div className="flex items-center justify-between text-xs">
                    <span className="text-muted-foreground">
                      {dayEntries.length} day{dayEntries.length === 1 ? '' : 's'} of history
                    </span>
                    <div className="flex gap-3">
                      <button
                        type="button"
                        onClick={() => setSelectedDays(new Set(dayEntries.map(([day]) => day)))}
                        className="text-primary hover:opacity-80"
                      >
                        Select all
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedDays(new Set())}
                        className="text-primary hover:opacity-80"
                      >
                        Select none
                      </button>
                    </div>
                  </div>

                  <div className="max-h-64 space-y-0.5 overflow-auto rounded-lg border border-border/60 p-1.5">
                    {dayEntries.map(([day, items]) => (
                      <label
                        key={day}
                        className="flex cursor-pointer items-center gap-3 rounded-md px-2.5 py-2 hover:bg-accent/60"
                      >
                        <Checkbox
                          checked={selectedDays.has(day)}
                          onCheckedChange={() => toggleDay(day)}
                        />
                        <span className="flex-1 text-sm text-foreground">{dayLabel(day)}</span>
                        <span className="text-xs text-muted-foreground">
                          {items.length} {items.length === 1 ? 'entry' : 'entries'}
                        </span>
                      </label>
                    ))}
                  </div>

                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      onClick={confirmClear}
                      disabled={selectedCount === 0}
                      className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                    >
                      Delete {selectedCount} {selectedCount === 1 ? 'entry' : 'entries'}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </>
          ) : undefined
        }
      />

      {showKindTabs && (
        <div className="mt-6">
          <SegmentedTabs
            label="Filter history by media type"
            options={kindTabs}
            value={effectiveKind}
            onChange={setKindFilter}
            size="sm"
          />
        </div>
      )}

      <div className="mt-10 space-y-10">
        {loading ? (
          <RowListSkeleton count={8} />
        ) : error ? (
          <LoadError error={error} onRetry={retry}>
            Your history didn&apos;t load.
          </LoadError>
        ) : history.length === 0 ? (
          <EmptyState>
            Nothing read or watched yet — open a chapter or episode to start tracking.
            <Link
              href="/"
              className="mt-3 inline-flex items-center text-xs text-primary hover:opacity-80 pointer-coarse:min-h-6"
            >
              Go to library
            </Link>
          </EmptyState>
        ) : visible.length === 0 ? (
          <EmptyState>
            No history {filterRange !== 'All time' ? `in ${filterRange.toLowerCase()}` : ''}.
            {filtersActive && (
              <button
                type="button"
                onClick={() => {
                  setFilterRange('All time');
                  setKindFilter('all');
                }}
                className="mt-3 block w-full text-xs text-primary hover:opacity-80"
              >
                Reset filters
              </button>
            )}
          </EmptyState>
        ) : (
          <>
            {renderedSections.map(({ day, label, mangaGroups }) => (
              <section key={day}>
                <h2 className="text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                  {label}
                </h2>
                <div className="mt-3">
                  <RowList>
                    {mangaGroups.map((entries) =>
                      entries.length === 1 ? (
                        <SingleRow key={entries[0].id} e={entries[0]} onRemove={removeWithUndo} />
                      ) : (
                        <GroupedRow
                          key={entries[0].mangaId}
                          entries={entries}
                          onRemove={removeWithUndo}
                        />
                      ),
                    )}
                  </RowList>
                </div>
              </section>
            ))}

            <div ref={loadMoreRef} className="h-1" aria-hidden />

            {hasMoreRows && (
              <div className="flex justify-center pt-2">
                <button
                  type="button"
                  onClick={loadMoreRows}
                  className="rounded-full border border-border/60 bg-surface/40 px-5 py-2 text-xs font-medium text-foreground transition hover:border-primary/50 hover:text-primary"
                >
                  Load more ({remainingRows} remaining)
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </PageShell>
  );
}
