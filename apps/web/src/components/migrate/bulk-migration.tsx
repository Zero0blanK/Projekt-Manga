'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  ArrowRight,
  ArrowRightLeft,
  Bookmark,
  Check,
  Eye,
  Folder,
  Layers,
  Loader2,
  Search,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import { buildImageProxyUrl } from '@projekt-manga/api-client';
import type { Manga } from '@/lib/manga-data';
import { useLibraryState, useMangaLibrary, useSources } from '@/lib/library-store';
import { useInstalledExtensions } from '@/lib/extensions-store';
import { installedExtensionFor, type ContentKind } from '@projekt-manga/types';
import { KIND_META, kindOf, titleHref } from '@/lib/content-kinds';
import { isAdultSource, useContentPrivacy } from '@/components/discover/content-privacy';
import { useCurrentUser } from '@/lib/session-resource';
import {
  updateSourceOrder,
  useMigrationPreferences,
  type MigrationOptions,
} from '@/lib/migration-state';
import { sourceLanguageName } from '@/lib/source-language';
import { formatSourceLabel } from '@/lib/source-label';
import {
  bulkMigration,
  bulkProgress,
  isIncluded,
  useBulkMigration,
  type BulkRow,
} from '@/lib/bulk-migration';
import { Cover } from '@/components/cover';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { SourceOrderList } from '@/components/settings/source-order-list';
import { MatchDialog } from './match-dialog';

type OptionMeta = { label: string; hint: string; icon: LucideIcon };
type MatchFilter = 'all' | 'matched' | 'attention' | 'skipped';

const optionDetails = (kind: ContentKind): Record<keyof MigrationOptions, OptionMeta> => {
  const meta = KIND_META[kind];
  return {
    read: {
      label: 'Completed progress',
      hint: `Match ${meta.units.toLowerCase()} you have finished ${meta.verbIng.toLowerCase()}.`,
      icon: meta.icon,
    },
    shelf: {
      label: `${meta.verbIng} shelf`,
      hint: `Keep your current ${meta.verbIng.toLowerCase()} status.`,
      icon: Layers,
    },
    bookmark: {
      label: 'Bookmark',
      hint: 'Carry over the title bookmark.',
      icon: Bookmark,
    },
    categories: {
      label: 'Categories',
      hint: 'Keep titles in their existing categories.',
      icon: Folder,
    },
  };
};

/** Titles an import kept without a source are stored under `imported:<name>`. */
const sourceLabel = (id: string, name?: string) =>
  name ? name : formatSourceLabel(id, undefined, { backupSuffix: true });

function BulkStepRail({ active }: { active: 0 | 1 | 2 }) {
  const steps = ['Pick source', 'Targets & options', 'Review & migrate'];
  return (
    <nav aria-label="Bulk migration steps" className="mb-7">
      <ol className="grid grid-cols-3 gap-1.5 rounded-2xl border border-border/60 bg-surface/50 p-1.5 shadow-sm">
        {steps.map((label, index) => {
          const done = index < active;
          const current = index === active;
          return (
            <li
              key={label}
              aria-current={current ? 'step' : undefined}
              className={`flex items-center justify-center gap-2 rounded-xl px-2.5 py-2 text-xs sm:justify-start sm:px-3.5 sm:text-sm ${
                current
                  ? 'bg-background font-semibold text-foreground shadow-sm ring-1 ring-border/70'
                  : done
                    ? 'text-foreground/85'
                    : 'text-muted-foreground/80'
              }`}
            >
              <span
                className={`flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums ${
                  current
                    ? 'bg-primary text-primary-foreground shadow-sm shadow-primary/30'
                    : done
                      ? 'bg-primary/15 text-primary'
                      : 'border border-border/80 bg-background/60 text-muted-foreground'
                }`}
              >
                {done ? <Check size={13} strokeWidth={2.5} /> : index + 1}
              </span>
              <span className={`truncate ${current ? '' : 'hidden sm:inline'}`}>{label}</span>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/**
 * Library › Migrate a source: moves every library title from one source to others in one
 * go. Each title is searched by name in the chosen sources, in order; the reader reviews,
 * previews or replaces the matches, then the titles migrate one at a time. The work lives
 * in `lib/bulk-migration`, so it carries on, and is still here, after leaving the page.
 * Manga and anime migrate separately; `kind` is the one this page was opened for.
 */
export function BulkMigration({
  initialSource,
  kind,
}: {
  initialSource?: string;
  kind: ContentKind;
}) {
  const { sources } = useSources(kind);
  const meta = KIND_META[kind];
  const { manga: library, refresh } = useMangaLibrary();
  const { shelf, bookmarks } = useLibraryState();
  const { installed } = useInstalledExtensions();
  const [privacy] = useContentPrivacy();
  const { loading: sessionLoading } = useCurrentUser();
  const [preferences, setPreferences] = useMigrationPreferences();
  const { options } = preferences;
  const work = useBulkMigration();
  const [dialog, setDialog] = useState<{ row: BulkRow; search: boolean } | null>(null);
  const [rowFilter, setRowFilter] = useState<MatchFilter>('all');

  const inLibrary = useMemo(
    () => library.filter((entry) => entry.inLibrary && kindOf(entry) === kind),
    [library, kind],
  );
  // Every source with library titles, including ones no longer installed.
  const fromSources = useMemo(() => {
    const bySource = new Map<string, Manga[]>();
    for (const entry of inLibrary)
      bySource.set(entry.source, [...(bySource.get(entry.source) ?? []), entry]);
    return [...bySource.entries()]
      .map(([id, titles]) => {
        const source = sources.find((candidate) => candidate.id === id);
        return {
          id,
          titles,
          name: sourceLabel(id, source?.name),
          lang: source?.lang ?? null,
          installed: !!source,
        };
      })
      .sort((a, b) => b.titles.length - a.titles.length || a.name.localeCompare(b.name));
  }, [inLibrary, sources]);
  const fromSource = fromSources.find((source) => source.id === work.from);
  const targets = sources.filter(
    (entry) =>
      entry.id !== work.from &&
      (!privacy.hideAdult ||
        !isAdultSource(installedExtensionFor(installed, entry.id)?.content_rating, entry.isNSFW)),
  );
  // The order and options are saved, and shared with single migrations.
  const targetOrder = preferences.sourceOrder.filter((id) =>
    targets.some((source) => source.id === id),
  );
  const nameOf = (id: string) => formatSourceLabel(id, sources);
  const progress = bulkProgress(work);
  const included = work.rows.filter(isIncluded).length;
  const remaining = work.rows.filter((row) => isIncluded(row) && row.run.state !== 'done').length;
  const migrated = work.rows.filter((row) => row.run.state === 'done').length;
  const missing = work.rows.filter((row) => !row.match && row.search === 'missing' && !row.skipped);
  const running = work.stage === 'running';
  const migrate = () =>
    void bulkMigration.migrate(options, {
      library,
      shelf,
      bookmarks,
      refresh: () => void refresh(),
    });

  // Work on the other kind: kept while it still matters, otherwise this one starts over.
  const otherKind = work.stage !== 'choose' && work.kind !== kind;
  if (otherKind && (running || work.stage === 'matches')) {
    const other = KIND_META[work.kind].label.toLowerCase();
    const article = work.kind === 'anime' ? 'An' : 'A';
    return (
      <div className="mx-auto w-full max-w-5xl">
        <section className="space-y-4 rounded-2xl border border-border/60 bg-surface/50 p-6 shadow-sm">
          <div className="flex items-start gap-3">
            <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
              <ArrowRightLeft size={18} />
            </span>
            <div>
              <h2 className="text-lg font-semibold tracking-tight">
                {article} {other} migration is {running ? 'running' : 'not finished'}
              </h2>
              <p className="mt-1 text-pretty text-sm text-muted-foreground">
                {running
                  ? `You can migrate ${meta.label.toLowerCase()} once it ends.`
                  : `Its matches are still waiting. Finish it first, or discard them to migrate ${meta.label.toLowerCase()}.`}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button asChild size="sm">
              <Link href={`/migrate?kind=${work.kind}`}>Open the {other} migration</Link>
            </Button>
            {!running && (
              <Button type="button" size="sm" variant="outline" onClick={bulkMigration.reset}>
                Discard its matches
              </Button>
            )}
          </div>
        </section>
      </div>
    );
  }

  if (work.stage === 'choose' || otherKind)
    return (
      <div className="mx-auto w-full max-w-5xl">
        <BulkStepRail active={0} />
        <section aria-labelledby="bulk-from" className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <h2 id="bulk-from" className="text-lg font-semibold tracking-tight">
                Move titles from
              </h2>
              <p className="mt-1 text-pretty text-sm text-muted-foreground">
                Pick a source from your library to move its titles to another extension.
              </p>
            </div>
            {fromSources.length > 0 && (
              <span className="rounded-full bg-secondary px-2.5 py-1 text-xs font-medium tabular-nums text-muted-foreground">
                {fromSources.length} source{fromSources.length === 1 ? '' : 's'} ·{' '}
                {inLibrary.length} title{inLibrary.length === 1 ? '' : 's'}
              </span>
            )}
          </div>
          {fromSources.length ? (
            <ul className="grid gap-3.5 sm:grid-cols-2">
              {fromSources.map((source) => {
                const highlighted = source.id === initialSource;
                return (
                  <li
                    key={source.id}
                    className={`group flex items-center gap-4 rounded-2xl border p-4 shadow-sm transition-colors duration-150 ${
                      highlighted
                        ? 'border-primary/50 bg-primary/[0.04] ring-1 ring-primary/20'
                        : 'border-border/60 bg-surface/50 hover:border-border'
                    }`}
                  >
                    <div className="flex shrink-0 -space-x-4 pr-1">
                      {source.titles.slice(0, 3).map((title, idx) => (
                        <Cover
                          key={title.id}
                          sourceId={title.source}
                          src={title.thumbnailUrl}
                          alt=""
                          className={`aspect-[2/3] w-11 shrink-0 rounded-lg shadow-md ring-2 ring-background transition-transform duration-200 ease-out ${
                            idx === 0
                              ? '-rotate-3 group-hover:-rotate-6'
                              : idx === 2
                                ? 'rotate-3 group-hover:rotate-6'
                                : 'z-10'
                          }`}
                        />
                      ))}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="truncate text-sm font-semibold text-foreground">
                          {source.name}
                        </p>
                        {!source.installed && (
                          <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400">
                            Not installed
                          </span>
                        )}
                      </div>
                      <p className="mt-1 flex flex-wrap items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
                        <span>
                          {source.titles.length} title{source.titles.length === 1 ? '' : 's'}
                        </span>
                        {source.lang && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{sourceLanguageName(source.lang)}</span>
                          </>
                        )}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant={highlighted ? 'default' : 'outline'}
                      className="shrink-0 gap-1.5"
                      aria-label={`Migrate titles from ${source.name}`}
                      onClick={() => bulkMigration.chooseSource(source.id, kind)}
                    >
                      <ArrowRightLeft size={14} aria-hidden="true" />
                      Migrate
                    </Button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="rounded-2xl border border-dashed border-border/70 bg-surface/30 px-6 py-12 text-center">
              <p className="text-sm text-muted-foreground">
                There are no {meta.label.toLowerCase()} in your library.
              </p>
            </div>
          )}
        </section>
      </div>
    );

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/60 bg-surface/50 px-4 py-3 shadow-sm">
      <div className="flex min-w-0 items-center gap-3">
        {fromSource && fromSource.titles.length > 0 && (
          <div className="hidden shrink-0 -space-x-3 sm:flex">
            {fromSource.titles.slice(0, 3).map((title) => (
              <Cover
                key={title.id}
                sourceId={title.source}
                src={title.thumbnailUrl}
                alt=""
                className="aspect-[2/3] w-7 shrink-0 rounded-md ring-2 ring-background"
              />
            ))}
          </div>
        )}
        <p className="min-w-0 text-sm">
          <span className="text-muted-foreground">Moving from </span>
          <span className="font-semibold text-foreground">
            {fromSource?.name ?? sourceLabel(work.from)}
          </span>
          {targetOrder.length > 0 && work.stage !== 'targets' && (
            <span className="text-muted-foreground">
              {' '}
              to{' '}
              <span className="font-medium text-foreground/90">
                {targetOrder.map(nameOf).join(' → ')}
              </span>
            </span>
          )}
        </p>
      </div>
      {!running && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-8 text-xs"
          onClick={() =>
            work.stage === 'targets' ? bulkMigration.backToSources() : bulkMigration.backToTargets()
          }
        >
          {work.stage === 'targets' ? 'Change source' : 'Change sources'}
        </Button>
      )}
    </div>
  );

  if (work.stage === 'targets') {
    const info = optionDetails(kind);
    return (
      <div className="mx-auto w-full max-w-5xl">
        <BulkStepRail active={1} />
        <form
          className="space-y-6"
          onSubmit={(event) => {
            event.preventDefault();
            if (targetOrder.length && fromSource) {
              setRowFilter('all');
              void bulkMigration.findMatches(fromSource.titles, targetOrder);
            }
          }}
        >
          {header}
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20.5rem] lg:items-start">
            <section className="min-w-0 rounded-2xl border border-border/60 bg-surface/50 p-4 shadow-sm sm:p-5">
              <h2 className="text-base font-semibold tracking-tight">Look for them in</h2>
              <p className="mt-1 text-pretty text-xs leading-relaxed text-muted-foreground sm:text-sm">
                Each title is searched in these sources from top to bottom, and the first close
                match is picked. Add sources below and drag rows to rank them.
              </p>
              <div className="mt-4">
                <SourceOrderList
                  sources={targets}
                  value={targetOrder}
                  onChange={(ids) =>
                    setPreferences((current) => ({
                      ...current,
                      sourceOrder: updateSourceOrder(
                        current.sourceOrder,
                        targets.map((source) => source.id),
                        ids,
                      ),
                    }))
                  }
                  disabled={sessionLoading}
                  label="Sources to search, in order"
                />
              </div>
            </section>

            <fieldset className="overflow-hidden rounded-2xl border border-border/60 bg-surface/50 shadow-sm lg:sticky lg:top-6">
              <legend className="sr-only">Carry over</legend>
              <div className="border-b border-border/50 bg-surface/80 px-4 py-3">
                <h2 className="text-sm font-semibold text-foreground">Carry over</h2>
                <p className="mt-0.5 text-pretty text-xs text-muted-foreground">
                  Your history and progress on the originals are always kept.
                </p>
              </div>
              <div className="divide-y divide-border/40">
                {(Object.keys(options) as Array<keyof MigrationOptions>).map((key) => {
                  const { label, hint, icon: Icon } = info[key];
                  const checked = options[key];
                  const labelId = `bulk-option-${key}-label`;
                  const hintId = `bulk-option-${key}-hint`;
                  return (
                    <label
                      key={key}
                      className={`flex cursor-pointer items-center gap-3 px-4 py-3.5 transition-colors duration-150 hover:bg-accent/30 ${
                        checked ? 'bg-primary/[0.035]' : ''
                      } ${sessionLoading ? 'pointer-events-none opacity-50' : ''}`}
                    >
                      <span
                        aria-hidden="true"
                        className={`grid size-8 shrink-0 place-items-center rounded-lg border transition-colors duration-150 ${
                          checked
                            ? 'border-primary/25 bg-primary/10 text-primary'
                            : 'border-border/60 bg-background/70 text-muted-foreground'
                        }`}
                      >
                        <Icon size={15} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span id={labelId} className="block text-sm font-medium text-foreground">
                          {label}
                        </span>
                        <span
                          id={hintId}
                          className="mt-0.5 block text-pretty text-xs leading-relaxed text-muted-foreground"
                        >
                          {hint}
                        </span>
                      </span>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={sessionLoading}
                        aria-labelledby={labelId}
                        aria-describedby={hintId}
                        onChange={() =>
                          setPreferences((current) => ({
                            ...current,
                            options: { ...current.options, [key]: !current.options[key] },
                          }))
                        }
                        className="size-4 shrink-0 accent-primary"
                      />
                    </label>
                  );
                })}
              </div>
            </fieldset>
          </div>

          <div
            data-action-bar
            className="sticky bottom-3 z-20 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/70 bg-background/90 px-4 py-3 shadow-lg shadow-black/10 backdrop-blur-md"
          >
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium tabular-nums text-foreground">
                {!targetOrder.length
                  ? 'Add at least one target source'
                  : `${fromSource?.titles.length ?? 0} title${fromSource?.titles.length === 1 ? '' : 's'} ready to search`}
              </p>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                {targetOrder.length
                  ? targetOrder.slice(0, 4).map(nameOf).join(' → ') +
                    (targetOrder.length > 4 ? ` +${targetOrder.length - 4} more` : '')
                  : 'Choose one or more destinations above to continue.'}
              </p>
            </div>
            <Button
              type="submit"
              disabled={!targetOrder.length || !fromSource || sessionLoading}
              className="h-10 gap-2 px-5"
            >
              Find matches
              <ArrowRight size={15} />
            </Button>
          </div>
        </form>
      </div>
    );
  }

  const matchedCount = work.rows.filter((row) => !!row.match && !row.skipped).length;
  const attentionCount = work.rows.filter(
    (row) =>
      !row.skipped &&
      ((!row.match && row.search === 'missing') ||
        (row.match && !row.manual && row.match.score < 1) ||
        row.run.state === 'failed' ||
        row.run.state === 'partial'),
  ).length;
  const skippedCount = work.rows.filter((row) => row.skipped).length;
  const filteredRows = work.rows.filter((row) => {
    if (rowFilter === 'matched') return !!row.match && !row.skipped;
    if (rowFilter === 'attention')
      return (
        !row.skipped &&
        ((!row.match && row.search === 'missing') ||
          (row.match && !row.manual && row.match.score < 1) ||
          row.run.state === 'failed' ||
          row.run.state === 'partial')
      );
    if (rowFilter === 'skipped') return row.skipped;
    return true;
  });
  const percent = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      <BulkStepRail active={2} />
      {header}

      <div className="space-y-3 rounded-2xl border border-border/60 bg-surface/50 p-4 shadow-sm sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p role="status" className="text-sm font-medium tabular-nums text-foreground">
              {work.stage === 'matches'
                ? progress.active
                  ? `Searching… ${progress.done} of ${progress.total} titles`
                  : `${work.rows.filter((row) => row.match).length} of ${work.rows.length} titles have a match.${
                      missing.length ? ` Choose ${missing.length} by hand or skip them.` : ''
                    }`
                : running
                  ? `Migrating… ${progress.done} of ${progress.total}`
                  : `${migrated} migrated${remaining ? `, ${remaining} not yet` : ''}.`}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {running && (
              <Button type="button" size="sm" variant="outline" onClick={bulkMigration.stop}>
                Stop after this title
              </Button>
            )}
            {work.stage === 'finished' && remaining > 0 && (
              <Button type="button" size="sm" variant="outline" onClick={migrate}>
                Retry the remaining {remaining}
              </Button>
            )}
            {work.stage === 'matches' && (
              <Button
                type="button"
                size="sm"
                className="gap-1.5 px-4"
                disabled={progress.active || !included || sessionLoading}
                onClick={migrate}
              >
                Migrate {included} title{included === 1 ? '' : 's'}
                <ArrowRight size={14} />
              </Button>
            )}
            {work.stage === 'finished' && (
              <Button type="button" size="sm" variant="ghost" onClick={bulkMigration.reset}>
                Migrate another source
              </Button>
            )}
          </div>
        </div>

        {progress.active && (
          <div className="space-y-1">
            <Progress value={percent} aria-hidden="true" />
            <p className="text-right text-[11px] tabular-nums text-muted-foreground">{percent}%</p>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          {(
            [
              ['all', 'All', work.rows.length],
              ['matched', 'Matched', matchedCount],
              ['attention', 'Needs attention', attentionCount],
              ['skipped', 'Skipped', skippedCount],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              onClick={() => setRowFilter(key)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium tabular-nums transition-colors duration-150 ${
                rowFilter === key
                  ? 'border-primary/50 bg-primary/10 text-primary'
                  : 'border-border/60 bg-background/60 text-muted-foreground hover:text-foreground'
              }`}
            >
              <span>{label}</span>
              <span className="opacity-75">{count}</span>
            </button>
          ))}
        </div>
      </div>

      <ul className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-surface/50 shadow-sm">
        {filteredRows.length === 0 ? (
          <li className="px-4 py-10 text-center text-sm text-muted-foreground">
            No titles in this view.
          </li>
        ) : (
          filteredRows.map((row) => {
            const settled = row.search === 'found' || row.search === 'missing';
            const matchCover = row.match?.thumbnailUrl
              ? buildImageProxyUrl(row.match.thumbnailUrl, row.match.sourceId)
              : null;
            return (
              <li
                key={row.manga.id}
                className={`flex flex-wrap items-center gap-3 px-3.5 py-3 transition-colors duration-150 sm:flex-nowrap sm:px-4 ${
                  row.skipped ? 'opacity-55' : 'hover:bg-background/40'
                }`}
              >
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <Cover
                    sourceId={row.manga.source}
                    src={row.manga.thumbnailUrl}
                    alt=""
                    className="aspect-[2/3] w-10 shrink-0 rounded-lg shadow-sm ring-1 ring-inset ring-foreground/10"
                  />
                  <div className="min-w-0 flex-1">
                    <Link
                      href={titleHref(row.manga)}
                      className="block truncate text-sm font-medium text-foreground hover:text-primary"
                    >
                      {row.manga.title}
                    </Link>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      {row.skipped ? (
                        <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px]">
                          Skipped
                        </span>
                      ) : !settled ? (
                        <span>Searching…</span>
                      ) : row.match ? (
                        <>
                          <ArrowRight
                            size={12}
                            aria-hidden="true"
                            className="shrink-0 text-primary"
                          />
                          <span className="font-medium text-foreground/90">
                            {nameOf(row.match.sourceId)}
                          </span>
                          {row.manual ? (
                            <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                              Chosen by hand
                            </span>
                          ) : row.match.score < 1 ? (
                            <span className="truncate rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                              Close match: “{row.match.title}”
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <span className="text-amber-600 dark:text-amber-400">
                          Not found in any chosen source
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {!row.skipped && row.match && (
                  <Cover
                    sourceId={row.match.sourceId}
                    src={matchCover}
                    alt=""
                    className="hidden aspect-[2/3] w-9 shrink-0 rounded-md shadow-sm ring-1 ring-inset ring-primary/25 sm:block"
                  />
                )}

                <RowStatus row={row} kind={kind} />
                {!running && settled && row.run.state !== 'done' && (
                  <div className="flex shrink-0 items-center gap-1">
                    {row.skipped ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => bulkMigration.setSkipped(row.manga.id, false)}
                      >
                        <Undo2 size={14} className="mr-1" aria-hidden="true" /> Include
                      </Button>
                    ) : (
                      <>
                        {row.match ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-8 px-2.5 text-xs"
                            aria-label={`Preview the match for ${row.manga.title}`}
                            onClick={() => setDialog({ row, search: false })}
                          >
                            <Eye size={13} className="mr-1" aria-hidden="true" /> Preview
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-8 border-amber-500/40 px-2.5 text-xs text-amber-700 hover:bg-amber-500/10 dark:text-amber-300"
                            aria-label={`Choose a match for ${row.manga.title} by hand`}
                            onClick={() => setDialog({ row, search: true })}
                          >
                            <Search size={13} className="mr-1" aria-hidden="true" /> Choose
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-8 px-2 text-xs text-muted-foreground"
                          aria-label={`Skip ${row.manga.title}`}
                          onClick={() => bulkMigration.setSkipped(row.manga.id, true)}
                        >
                          Skip
                        </Button>
                      </>
                    )}
                  </div>
                )}
              </li>
            );
          })
        )}
      </ul>

      {dialog && (
        <MatchDialog
          manga={dialog.row.manga}
          match={dialog.row.match}
          sources={(targetOrder.length ? targetOrder : targets.map((source) => source.id)).map(
            (id) => ({ id, name: nameOf(id) }),
          )}
          startWithSearch={dialog.search}
          onUse={(found) => bulkMigration.chooseMatch(dialog.row.manga.id, found)}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

function RowStatus({ row, kind }: { row: BulkRow; kind: ContentKind }) {
  const { run } = row;
  if (row.search === 'searching' || run.state === 'running')
    return (
      <span
        className="flex shrink-0 items-center gap-1.5 rounded-full bg-secondary/80 px-2.5 py-1 text-xs text-muted-foreground"
        aria-live="polite"
      >
        <Loader2 size={13} className="animate-spin text-primary" aria-hidden="true" />
        {run.state === 'running' && <span className="hidden sm:inline">{run.label}</span>}
      </span>
    );
  if (run.state === 'done')
    return (
      <Link
        href={titleHref({ id: run.targetId, kind })}
        className="flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-1 text-xs font-medium text-emerald-600 transition-colors hover:bg-emerald-500/20 dark:text-emerald-400"
      >
        <Check size={13} aria-hidden="true" /> Migrated
      </Link>
    );
  if (run.state === 'partial')
    return (
      <span className="flex shrink-0 items-center gap-1 rounded-full bg-destructive/10 px-2.5 py-1 text-xs font-medium text-destructive">
        <AlertCircle size={13} aria-hidden="true" />
        {run.failed}{' '}
        {(run.failed === 1 ? KIND_META[kind].unit : KIND_META[kind].units).toLowerCase()} failed;
        original kept
      </span>
    );
  if (run.state === 'failed')
    return (
      <span
        className="flex shrink-0 items-center gap-1 rounded-full bg-destructive/10 px-2.5 py-1 text-xs font-medium text-destructive"
        title={run.message}
      >
        <AlertCircle size={13} aria-hidden="true" /> Failed
      </span>
    );
  return null;
}
