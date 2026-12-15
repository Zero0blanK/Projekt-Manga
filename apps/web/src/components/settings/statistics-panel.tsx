'use client';

import { useMemo, useState, type ReactNode } from 'react';
import { useDownloadRows } from '@/components/downloads/row-data';
import { getDownloadStats, type HistoryEntry, type DownloadStats } from '@projekt-manga/api-client';
import { CONTENT_KIND_VALUES, type ContentKind } from '@projekt-manga/types';
import { KIND_META, kindOf, sourceKindOf, type KindMeta } from '@/lib/content-kinds';
import { historyEntryKind } from '@/lib/history-navigation';
import { SegmentedTabs, type SegmentedTabOption } from '@/components/media';
import { Field, NumberSelect, Panel, Select } from '@/components/settings/field-controls';
import Link from 'next/link';
import { ReadingGoalProgress } from '@/components/library/reading-goal';
import {
  GOAL_COUNTS,
  GOAL_PERIODS,
  READING_GOAL_COUNT,
  READING_GOAL_PERIOD,
} from '@/lib/reading-stats';
import { SHELF_OPTIONS } from '@/lib/app-store';
import { formatDuration } from '@/lib/manga-data';
import { useMangaLibrary, useLibraryState, useSources } from '@/lib/library-store';
import { entriesInGlobalUpdate, isStarted, useGlobalUpdateRules } from '@/lib/library-update';
import { shelfOf as resolveShelf } from '@/components/library/constants';
import { StatCardsSkeleton } from '@/components/skeletons';
import { Skeleton } from '@/components/ui/skeleton';
import { useCurrentUser } from '@/lib/session-resource';
import { useHistory } from '@/lib/shared-queries';
import { queryClient, queryKeys } from '@/lib/query-client';
import { useQuery } from '@tanstack/react-query';
import { Clock, Library as LibraryIcon, HardDriveDownload, type LucideIcon } from 'lucide-react';

function StatCard({
  icon: Icon,
  label,
  value,
  detail,
}: {
  icon: LucideIcon;
  label: string;
  value: string | number;
  detail?: string;
}) {
  return (
    <div className="rounded-xl border border-border/60 bg-background/40 p-4">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Icon className="h-3.5 w-3.5" /> {label}
      </div>
      <div className="mt-2 text-2xl font-semibold tabular-nums text-foreground">{value}</div>
      {detail && <div className="mt-1 text-xs text-muted-foreground">{detail}</div>}
    </div>
  );
}

/** A label / number pair, with an optional note explaining what the number counts. */
function StatRow({
  label,
  value,
  note,
  muted = false,
}: {
  label: string;
  value: string | number;
  note?: string;
  muted?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-2">
      <div className="min-w-0">
        <div className={`text-sm ${muted ? 'text-muted-foreground' : 'text-foreground'}`}>
          {label}
        </div>
        {note && <div className="mt-0.5 text-xs text-muted-foreground">{note}</div>}
      </div>
      <div
        className={`shrink-0 text-sm font-semibold tabular-nums ${
          muted ? 'text-muted-foreground' : 'text-foreground'
        }`}
      >
        {value}
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="border-t border-border/50 pt-5">
      <div className="text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">
        {title}
      </div>
      <div className="mt-2 divide-y divide-border/40">{children}</div>
    </div>
  );
}

const DAY_MS = 24 * 3600_000;

const EMPTY_HISTORY: HistoryEntry[] = [];

/** Consecutive days ending today (or yesterday) that have at least one history entry. */
function currentStreak(history: HistoryEntry[]): number {
  const days = new Set(history.map((h) => new Date(h.last_read).toDateString()));
  if (days.size === 0) return 0;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  // A streak still counts if today hasn't been logged yet but yesterday was.
  const cursor = new Date(today);
  if (!days.has(today.toDateString())) cursor.setDate(cursor.getDate() - 1);
  let streak = 0;
  while (days.has(cursor.toDateString())) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

export function StatisticsPanel() {
  const [kind, setKind] = useState<ContentKind>(CONTENT_KIND_VALUES[0]);
  const meta = KIND_META[kind];
  const { manga: wholeLibrary, loading: libraryLoading } = useMangaLibrary();
  const { sources } = useSources();
  const { shelf, bookmarks } = useLibraryState();
  const updateRules = useGlobalUpdateRules();
  const [activityDays, setActivityDays] = useState<7 | 30>(7);
  const { user, loading: sessionLoading } = useCurrentUser();
  const historyQuery = useHistory();
  const downloadsQuery = useQuery(
    {
      queryKey: [...queryKeys.downloads, 'stats', user?.id ?? null],
      queryFn: ({ signal }) => getDownloadStats(signal),
      enabled: !sessionLoading,
      retry: false,
    },
    queryClient,
  );
  const allHistory: HistoryEntry[] = historyQuery.data ?? EMPTY_HISTORY;
  const downloads: DownloadStats | null = downloadsQuery.data ?? null;
  const downloadRows = useDownloadRows();
  const statsError = historyQuery.isError || downloadsQuery.isError;
  const retry = () => {
    void historyQuery.refetch();
    void downloadsQuery.refetch();
  };

  const libraryKinds = useMemo(
    () => new Map(wholeLibrary.map((item) => [item.id, kindOf(item)] as const)),
    [wholeLibrary],
  );
  const sourceKinds = useMemo(
    () => new Map(sources.map((source) => [source.id, sourceKindOf(source)] as const)),
    [sources],
  );

  const kindOptions = useMemo<SegmentedTabOption<ContentKind>[]>(
    () =>
      CONTENT_KIND_VALUES.map((value) => ({
        value,
        label: KIND_META[value].label,
        icon: KIND_META[value].icon,
        count: wholeLibrary.filter((item) => kindOf(item) === value).length,
      })),
    [wholeLibrary],
  );

  const scopedLibrary = useMemo(
    () => wholeLibrary.filter((item) => kindOf(item) === kind),
    [wholeLibrary, kind],
  );
  const scopedIds = useMemo(() => new Set(scopedLibrary.map((item) => item.id)), [scopedLibrary]);
  const scopedBookmarks = useMemo(
    () => bookmarks.filter((id) => scopedIds.has(id)),
    [bookmarks, scopedIds],
  );
  const history = useMemo(
    () =>
      allHistory.filter((entry) => {
        const fallback =
          (entry.manga_id ? libraryKinds.get(entry.manga_id) : undefined) ??
          sourceKinds.get(entry.source);
        return historyEntryKind(entry, fallback) === kind;
      }),
    [allHistory, libraryKinds, sourceKinds, kind],
  );

  const loading =
    sessionLoading ||
    libraryLoading ||
    (!statsError && (historyQuery.isPending || downloadsQuery.isPending));

  const subtitle = `Your ${meta.verbIng.toLowerCase()} activity at a glance`;

  if (loading) {
    return (
      <div className="space-y-6">
        <Panel title="Statistics" subtitle={subtitle}>
          <StatCardsSkeleton />
          <div className="space-y-3 border-t border-border/50 pt-5">
            <Skeleton className="h-3 w-24" />
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="h-6 w-full" />
            ))}
          </div>
        </Panel>
      </div>
    );
  }
  if (statsError) {
    return (
      <Panel title="Statistics" subtitle={subtitle}>
        <p role="alert" className="text-sm text-muted-foreground">
          Statistics are unavailable right now.
        </p>
        <button type="button" onClick={retry} className="mt-3 text-xs text-primary hover:underline">
          Try again
        </button>
      </Panel>
    );
  }

  const unitLower = meta.unit.toLowerCase();
  const unitsLower = meta.units.toLowerCase();
  const pastVerbLower = meta.pastVerb.toLowerCase();
  const verbIngLower = meta.verbIng.toLowerCase();
  const KindIcon = meta.icon;

  // Per-title progress is already a real completed/total ratio (from GET /manga's unread_count).
  const unitsCompleted = scopedLibrary.reduce(
    (sum, m) => sum + Math.round((m.progress ?? 0) * m.chapters),
    0,
  );
  const totalUnits = scopedLibrary.reduce((sum, m) => sum + m.chapters, 0);
  const pctCompleted = totalUnits ? Math.round((unitsCompleted / totalUnits) * 100) : 0;
  // The server totals cover both kinds; the rows say which kind each download is.
  const kindRows = [...downloadRows.completed, ...downloadRows.active].filter(
    (row) => row.kind === kind,
  );
  const chaptersDownloaded = kindRows.filter((row) => row.status === 'done').length;
  const downloadsInProgress = kindRows.filter((row) =>
    ['queued', 'downloading', 'paused'].includes(row.status),
  ).length;
  const downloadsFailed = kindRows.filter((row) => row.status === 'failed').length;
  // An older server reports only the total: that is this kind's when every download is.
  const kindBytes =
    downloads?.sizeByKind?.[kind] ??
    (downloads && downloads.completed === chaptersDownloaded ? downloads.totalSize : 0);

  const shelfOf = (m: (typeof scopedLibrary)[number]) => resolveShelf(m, shelf);
  const shelfCounts = SHELF_OPTIONS.map((o) => ({
    value: o.value,
    label: meta.shelfLabels[o.value],
    count: scopedLibrary.filter((m) => shelfOf(m) === o.value).length,
  }));
  const completedCount = shelfCounts.find((o) => o.value === 'completed')?.count ?? 0;
  const inGlobalUpdate = entriesInGlobalUpdate(scopedLibrary, shelf, updateRules).length;
  const openedIds = new Set(history.map((entry) => entry.manga_id));
  const startedCount = scopedLibrary.filter((m) => isStarted(m, openedIds.has(m.id))).length;
  // Local CBZ files live in their own device collection, outside this source library.
  const localCount = 0;

  // history.time_read accumulates on the server in milliseconds, one row per unit.
  const totalDurationMs = history.reduce((sum, h) => sum + (h.time_read ?? 0), 0);
  const timedEntries = history.filter((h) => (h.time_read ?? 0) > 0);
  const averageUnitMs = timedEntries.length ? totalDurationMs / timedEntries.length : 0;
  const weekAgo = Date.now() - 7 * DAY_MS;
  const recentUnits = history.filter((h) => +new Date(h.last_read) >= weekAgo).length;
  const streak = currentStreak(history);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedTabs
          label="Statistics media type"
          options={kindOptions}
          value={kind}
          onChange={setKind}
          size="sm"
        />
      </div>

      <Panel title="Statistics" subtitle={subtitle}>
        <div
          className={`grid grid-cols-2 gap-3 ${
            meta.supportsChapterDownloads ? 'sm:grid-cols-4' : 'sm:grid-cols-3'
          }`}
        >
          <StatCard
            icon={Clock}
            label={meta.durationLabel}
            value={formatDuration(totalDurationMs)}
            detail={streak > 0 ? `${streak}-day streak` : 'All time'}
          />
          <StatCard
            icon={KindIcon}
            label={`${meta.units} ${pastVerbLower}`}
            value={unitsCompleted}
            detail={`${pctCompleted}% of your library`}
          />
          <StatCard
            icon={LibraryIcon}
            label="Entries"
            value={scopedLibrary.length}
            detail={`${startedCount} started`}
          />
          {meta.supportsChapterDownloads && (
            <StatCard
              icon={HardDriveDownload}
              label="Downloaded"
              value={chaptersDownloaded}
              detail={
                kindBytes > 0
                  ? `${(kindBytes / 1024 ** 3).toFixed(2)} GB on disk`
                  : chaptersDownloaded === 1
                    ? unitLower
                    : unitsLower
              }
            />
          )}
        </div>

        <Section title={meta.activityTitle}>
          <StatRow
            label="Total"
            value={formatDuration(totalDurationMs)}
            note={
              totalDurationMs === 0
                ? `Open ${/^[aeiou]/i.test(unitLower) ? 'an' : 'a'} ${unitLower} to start tracking`
                : `Across ${timedEntries.length} ${timedEntries.length === 1 ? unitLower : unitsLower}`
            }
          />
          <StatRow
            label={`${meta.units} active in last 7 days`}
            value={recentUnits}
            note={`${meta.unit} counts when last opened; historical time cannot be split by day`}
          />
          <StatRow label={`Average per ${unitLower}`} value={formatDuration(averageUnitMs)} />
          <StatRow
            label="Current streak"
            value={streak === 0 ? '—' : `${streak} day${streak === 1 ? '' : 's'}`}
            note={`Consecutive days with something ${pastVerbLower}`}
          />
        </Section>

        <Section title="Entries">
          <StatRow label="In library" value={scopedLibrary.length} />
          <StatRow
            label="In global update"
            value={inGlobalUpdate}
            note={
              inGlobalUpdate < scopedLibrary.length
                ? 'Some titles are skipped by the rules in Settings › Library'
                : 'Every library entry; set skip rules in Settings › Library'
            }
          />
          <StatRow label="Started" value={startedCount} note="Opened but not finished" />
          <StatRow
            label="Completed"
            value={completedCount}
            note={`On the ${meta.shelfLabels.completed} shelf`}
          />
          <StatRow label="Bookmarked" value={scopedBookmarks.length} />
          {meta.progressMode === 'pages' && (
            <StatRow
              label="Local"
              value={localCount}
              note="Local CBZ comics are managed separately from the source library"
              muted
            />
          )}
        </Section>

        <Section title={meta.units}>
          <StatRow label="Total" value={totalUnits} />
          <StatRow label={meta.pastVerb} value={unitsCompleted} />
          <StatRow label={meta.unreadLabel} value={Math.max(0, totalUnits - unitsCompleted)} />
          {meta.supportsChapterDownloads && (
            <StatRow
              label="Downloaded"
              value={chaptersDownloaded}
              note={
                downloads
                  ? `${downloadsInProgress} in progress · ${downloadsFailed} failed`
                  : undefined
              }
            />
          )}
        </Section>
      </Panel>

      {meta.hasReadingGoal ? (
        <Panel
          title="Reading goal"
          subtitle={`${meta.units} to ${meta.verb.toLowerCase()} each week or month`}
        >
          <Field label="Goal" hint="Shown on the library page while it's set">
            <NumberSelect
              settingKey={READING_GOAL_COUNT}
              options={[...GOAL_COUNTS]}
              defaultValue={0}
              format={(n) => (n === 0 ? 'Off' : `${n} ${unitsLower}`)}
            />
          </Field>
          <Field label="Per" nested>
            <Select
              settingKey={READING_GOAL_PERIOD}
              options={[...GOAL_PERIODS]}
              defaultValue="Week"
            />
          </Field>
          <ReadingGoalProgress history={history} />
          <Link
            href={`/year?kind=${encodeURIComponent(kind)}`}
            className="inline-block text-xs text-primary hover:underline"
          >
            {meta.yearTitle} →
          </Link>
        </Panel>
      ) : (
        <Panel title="Year in review" subtitle={`A summary of your ${verbIngLower} history`}>
          <Link
            href={`/year?kind=${encodeURIComponent(kind)}`}
            className="inline-block text-xs text-primary hover:underline"
          >
            {meta.yearTitle} →
          </Link>
        </Panel>
      )}

      <Panel
        title={`Recent ${verbIngLower} activity`}
        subtitle={`History records grouped by their most recent ${verbIngLower} date`}
      >
        <div className="flex gap-3">
          {([7, 30] as const).map((days) => (
            <button
              key={days}
              type="button"
              aria-pressed={activityDays === days}
              onClick={() => setActivityDays(days)}
              className={`rounded-lg border px-3 py-2 text-xs font-medium transition ${
                activityDays === days
                  ? 'border-primary/60 bg-primary/15 text-primary'
                  : 'border-border/60 text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              {days} days
            </button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          {meta.progressMode === 'pages'
            ? `History keeps one latest record per ${unitLower}. Pages recorded are cumulative for those records; these bars do not reconstruct daily sessions or ${verbIngLower} time. ${meta.units} ${pastVerbLower} counts only records marked ${pastVerbLower}.`
            : `History keeps one latest record per ${unitLower}. Bars show ${unitsLower} opened or ${pastVerbLower} by their most recent ${verbIngLower} date.`}
        </p>
        <ActivityChart history={history} days={activityDays} meta={meta} />
      </Panel>

      <Panel title="Progress" subtitle="How far through your library you are">
        <div>
          <div className="flex items-baseline justify-between">
            <div className="text-sm font-medium text-foreground">Library progress</div>
            <div className="text-xs text-muted-foreground">
              {unitsCompleted} / {totalUnits} {unitsLower} · {pctCompleted}%
            </div>
          </div>
          <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-gradient-primary"
              style={{ width: `${pctCompleted}%` }}
            />
          </div>
        </div>

        <div className="border-t border-border/50 pt-5">
          <div className="text-sm font-medium text-foreground">Shelf breakdown</div>
          <div className="mt-3 space-y-2">
            {shelfCounts.map((o) => (
              <div key={o.value} className="flex items-center gap-3">
                <div className="w-24 shrink-0 text-xs text-muted-foreground">{o.label}</div>
                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary/70"
                    style={{
                      width: `${scopedLibrary.length ? (o.count / scopedLibrary.length) * 100 : 0}%`,
                    }}
                  />
                </div>
                <div className="w-6 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                  {o.count}
                </div>
              </div>
            ))}
          </div>
        </div>
      </Panel>
    </div>
  );
}

function ActivityChart({
  history,
  days,
  meta,
}: {
  history: HistoryEntry[];
  days: number;
  meta: KindMeta;
}) {
  const showPages = meta.progressMode === 'pages';
  const unitsLower = meta.units.toLowerCase();
  const pastVerbLower = meta.pastVerb.toLowerCase();
  const verbIngLower = meta.verbIng.toLowerCase();

  const dates = Array.from({ length: days }, (_, index) => {
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - days + 1 + index);
    return date;
  });
  const rows = dates.map((date) => {
    const next = new Date(date);
    next.setDate(next.getDate() + 1);
    const entries = history.filter((entry) => {
      const timestamp = Date.parse(entry.last_read);
      return timestamp >= date.getTime() && timestamp < next.getTime();
    });
    const pages = entries.reduce((sum, entry) => sum + Math.max(0, entry.pages_read || 0), 0);
    const units = entries.filter((entry) => entry.is_read).length;
    const metric = showPages ? pages : entries.length;
    return {
      date: date.toLocaleDateString(),
      pages,
      units,
      active: entries.length,
      metric,
      titles: new Set(entries.map((entry) => `${entry.source}:${entry.manga_slug}`)).size,
    };
  });
  const max = Math.max(1, ...rows.map((row) => row.metric));
  return (
    <div>
      <div aria-hidden="true" className="flex h-32 items-end gap-1">
        {rows.map((row) => (
          <div
            key={row.date}
            title={
              showPages
                ? `${row.date}: ${row.pages} recorded pages`
                : `${row.date}: ${row.active} ${unitsLower}`
            }
            className="min-w-0 flex-1 rounded-t bg-primary/70"
            style={{ height: `${Math.max(row.metric > 0 ? 2 : 0, (row.metric / max) * 100)}%` }}
          />
        ))}
      </div>
      <details className="mt-3">
        <summary className="cursor-pointer text-sm text-primary">View activity table</summary>
        <div className="overflow-x-auto">
          <table className="mt-2 w-full text-left text-xs">
            <caption className="sr-only">
              Recorded {verbIngLower} activity for the last {days} days
            </caption>
            <thead>
              <tr>
                <th scope="col">Date</th>
                {showPages && <th scope="col">Pages recorded</th>}
                <th scope="col">
                  {meta.units} {pastVerbLower}
                </th>
                <th scope="col">Titles continued</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.date}>
                  <th scope="row" className="py-1 font-normal">
                    {row.date}
                  </th>
                  {showPages && <td>{row.pages}</td>}
                  <td>{row.units}</td>
                  <td>{row.titles}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
