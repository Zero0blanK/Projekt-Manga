'use client';

import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  CircleDashed,
  FolderInput,
  Search,
  Sparkles,
  Upload,
} from 'lucide-react';
import { GroupedSourceDropdown } from '@/components/settings/grouped-source-picker';
import { getSources } from '@projekt-manga/api-client';
import { toast } from '@/hooks/use-toast';
import { actions, getUiSettingsSnapshot } from '@/lib/app-store';
import { useUnsignedInstallConfirm } from '@/hooks/use-unsigned-install-confirm';
import { Field } from '@/components/settings/field-controls';
import {
  defaultMatchChoice,
  readExternalBackupFile,
  summariseSources,
  type InstalledSource,
  type ExternalBackup,
  type ExternalSourceSummary,
} from '@/lib/external-backup';
import {
  startExternalImport,
  useExternalImportProgress,
  type UnmatchedImportPolicy,
} from '@/lib/external-backup/import-runner';
import { useMigrationPreferences } from '@/lib/migration-state';
import { SourceOrderList } from '@/components/settings/source-order-list';
import { InstallMissingSource } from '@/components/settings/install-missing-source';
import { cn } from '@/lib/utils';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';

/** Compressed backups above this are refused before they are read. */
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const EXTERNAL_IMPORT_FALLBACK_ORDER_SETTING = 'externalImportFallbackOrder';

function parseSavedFallbackOrder(raw: unknown): string[] | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  } catch {
    return null;
  }
}

type SourceFilterTab = 'all' | 'unmatched' | 'matched';

type Step =
  | { kind: 'closed' }
  | {
      kind: 'map';
      fileName: string;
      backup: ExternalBackup;
      installed: InstalledSource[];
      sources: ExternalSourceSummary[];
    };

function initialChoices(
  sources: ExternalSourceSummary[],
  installed: readonly InstalledSource[],
): Map<string, string | null> {
  return new Map(sources.map((source) => [source.id, defaultMatchChoice(source.match, installed)]));
}

function StatTile({
  label,
  value,
  hint,
  tone = 'default',
}: {
  label: string;
  value: number | string;
  hint?: string;
  tone?: 'default' | 'success' | 'warning' | 'primary';
}) {
  const valueClass =
    tone === 'success'
      ? 'text-emerald-600 dark:text-emerald-400'
      : tone === 'warning'
        ? 'text-amber-600 dark:text-amber-400'
        : tone === 'primary'
          ? 'text-primary'
          : 'text-foreground';
  return (
    <div className="rounded-xl border border-border/55 bg-surface/45 px-3.5 py-2.5">
      <dt className="text-[11px] font-medium text-muted-foreground">{label}</dt>
      <dd className={cn('mt-0.5 text-lg font-semibold tabular-nums tracking-tight', valueClass)}>
        {value}
      </dd>
      {hint && <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

/**
 * Settings › Privacy › Backups: imports a backup from another reader app. The file is decoded here,
 * its sources are matched to installed ones, and clicking Start import closes the modal so
 * matching, searching, and adding titles run in the background with live library updates and a
 * corner progress dial.
 */
export function ExternalImport({
  owner,
  expectedUserId,
  disabled,
}: {
  owner: string;
  expectedUserId: string | null;
  disabled: boolean;
}) {
  const input = useRef<HTMLInputElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [step, setStep] = useState<Step>({ kind: 'closed' });
  const [choices, setChoices] = useState<Map<string, string | null>>(new Map());
  const [unmatched, setUnmatched] = useState<UnmatchedImportPolicy>('ask');
  // Sources searched by title, in order, for titles whose own source has no match: one
  // order for every such source, unless a source is given its own.
  const [defaultOrder, setDefaultOrder] = useState<string[]>([]);
  const updateDefaultOrder = (next: string[]) => {
    setDefaultOrder(next);
    actions.setSetting(EXTERNAL_IMPORT_FALLBACK_ORDER_SETTING, JSON.stringify(next));
  };
  const [customOrders, setCustomOrders] = useState<Map<string, string[]>>(new Map());
  const [sourceFilter, setSourceFilter] = useState<SourceFilterTab>('all');
  const [sourceQuery, setSourceQuery] = useState('');
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const activeImport = useExternalImportProgress();
  const [migration] = useMigrationPreferences();
  const {
    confirmUnsigned,
    dialog: unsignedDialog,
    open: unsignedOpen,
  } = useUnsignedInstallConfirm();

  const close = () => {
    if (busy || unsignedOpen) return;
    setStep({ kind: 'closed' });
  };

  const readFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Reset so choosing the same file again still fires change.
    event.target.value = '';
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      toast({ description: 'That backup is too large to import.' });
      return;
    }
    setBusy('Reading backup…');
    void Promise.all([readExternalBackupFile(file), getSources()])
      .then(([backup, installed]) => {
        const sources = summariseSources(backup, installed);
        const initial = initialChoices(sources, installed);
        const savedOrder = parseSavedFallbackOrder(
          getUiSettingsSnapshot().settings[EXTERNAL_IMPORT_FALLBACK_ORDER_SETTING],
        );
        const baseOrder = savedOrder ?? migration.sourceOrder;
        const nextDefaultOrder = baseOrder.filter((id) =>
          installed.some((source) => source.id === id),
        );
        setChoices(initial);
        setUnmatched('ask');
        // Restore the reader's saved import fallback order, or seed from migration order on first use.
        setDefaultOrder(nextDefaultOrder);
        setCustomOrders(new Map());
        setSourceFilter('all');
        setSourceQuery('');
        setFallbackOpen(nextDefaultOrder.length > 0);
        setStep({ kind: 'map', fileName: file.name, backup, installed, sources });
      })
      .catch((error: unknown) =>
        toast({
          description:
            error instanceof Error && error.name === 'ExternalBackupError'
              ? error.message
              : "Couldn't read that backup.",
        }),
      )
      .finally(() => setBusy(null));
  };

  const startImport = () => {
    if (step.kind !== 'map' || busy) return;
    const { fileName, backup, installed } = step;
    setStep({ kind: 'closed' });
    toast({
      description:
        "Backup import started in the background — titles will appear in your library as they're found.",
    });
    startExternalImport({
      fileName,
      backup,
      installed,
      choices: new Map(choices),
      defaultOrder: [...defaultOrder],
      customOrders: new Map(
        [...customOrders.entries()].map(([sourceId, order]) => [sourceId, [...order]]),
      ),
      unmatched,
      owner,
      expectedUserId,
    });
  };

  const totalTitles = step.kind === 'map' ? step.backup.manga.length : 0;
  const libraryTitlesCount =
    step.kind === 'map'
      ? step.sources.reduce((total, source) => total + source.libraryTitles, 0)
      : 0;
  const nonLibraryTitlesCount = Math.max(0, totalTitles - libraryTitlesCount);
  const matchedTitles =
    step.kind === 'map'
      ? step.sources.reduce(
          (total, source) => total + (choices.get(source.id) ? source.titles : 0),
          0,
        )
      : 0;
  const unmatchedSources =
    step.kind === 'map' ? step.sources.filter((source) => !choices.get(source.id)) : [];
  const matchedSourcesCount =
    step.kind === 'map' ? step.sources.length - unmatchedSources.length : 0;
  const searchedTitles = unmatchedSources.reduce(
    (total, source) =>
      total + ((customOrders.get(source.id) ?? defaultOrder).length ? source.titles : 0),
    0,
  );
  const unmatchedTitles = Math.max(0, totalTitles - matchedTitles);
  const matchedPct = totalTitles > 0 ? Math.round((matchedTitles / totalTitles) * 100) : 0;
  const searchedPct =
    totalTitles > 0
      ? Math.min(100 - matchedPct, Math.round((searchedTitles / totalTitles) * 100))
      : 0;

  const filteredSources = useMemo(() => {
    if (step.kind !== 'map') return [];
    const needle = sourceQuery.trim().toLowerCase();
    return step.sources.filter((source) => {
      const matched = Boolean(choices.get(source.id));
      if (sourceFilter === 'matched' && !matched) return false;
      if (sourceFilter === 'unmatched' && matched) return false;
      if (needle && !source.name.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [step, choices, sourceFilter, sourceQuery]);

  /**
   * After a source is installed from this dialog: matches the backup's sources again, and
   * picks the new match for any source still left without one. A choice already made stays.
   */
  const refreshInstalled = async () => {
    if (step.kind !== 'map') return;
    try {
      const installed = await getSources();
      const sources = summariseSources(step.backup, installed);
      setStep((current) =>
        current.kind === 'map' && current.backup === step.backup
          ? { ...current, installed, sources }
          : current,
      );
      setChoices((current) => {
        const next = new Map(current);
        for (const source of sources) {
          if (!next.get(source.id)) {
            const picked = defaultMatchChoice(source.match, installed);
            if (picked) next.set(source.id, picked);
          }
        }
        return next;
      });
    } catch {
      toast({
        variant: 'destructive',
        description: "Couldn't refresh the installed source list.",
      });
    }
  };

  return (
    <>
      <Field
        label="Import from Tachiyomi/Mihon…"
        hint="A .tachibk or .proto.gz backup; added to your current library"
      >
        <>
          <input
            ref={input}
            type="file"
            accept=".tachibk,.gz,application/gzip,application/octet-stream"
            onChange={readFile}
            className="hidden"
          />
          <button
            type="button"
            ref={trigger}
            onClick={() => input.current?.click()}
            disabled={disabled || !!busy || Boolean(activeImport)}
            className="rounded-lg border border-border/60 px-3 py-1.5 text-xs font-medium text-foreground transition hover:bg-accent disabled:opacity-50"
          >
            {activeImport
              ? 'Import running…'
              : busy && step.kind === 'closed'
                ? busy
                : 'Choose backup'}
          </button>
        </>
      </Field>
      <AlertDialog open={step.kind !== 'closed'} onOpenChange={(open) => !open && close()}>
        <AlertDialogContent
          className="flex max-h-[88dvh] w-[calc(100vw-2rem)] max-w-2xl flex-col gap-0 overflow-hidden rounded-2xl border-border/70 p-0 sm:rounded-2xl"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            trigger.current?.focus();
          }}
        >
          {step.kind !== 'closed' && (
            <div className="shrink-0 border-b border-border/55 bg-card/45 px-6 py-4">
              <div className="flex items-start gap-3.5">
                <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-primary/25 bg-primary/10 text-primary">
                  <FolderInput className="h-5 w-5" aria-hidden="true" />
                </div>
                <AlertDialogHeader className="min-w-0 flex-1 space-y-1 text-left">
                  <div className="flex flex-wrap items-center gap-2">
                    <AlertDialogTitle className="text-base font-semibold tracking-tight">
                      Import from Tachiyomi/Mihon
                    </AlertDialogTitle>
                    <span className="max-w-[200px] truncate rounded-md border border-border/60 bg-background/70 px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                      {step.fileName}
                    </span>
                  </div>
                  <AlertDialogDescription className="text-xs leading-relaxed">
                    Match each backup source to an installed source or install missing ones
                    directly. Searching and importing run in the background so titles appear live in
                    your library.
                  </AlertDialogDescription>
                </AlertDialogHeader>
              </div>
            </div>
          )}

          {step.kind === 'map' && (
            <>
              <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-6 py-5">
                {/* Coverage KPI strip + progress bar */}
                <section aria-label="Backup summary" className="space-y-3">
                  <dl className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                    <StatTile
                      label="In library"
                      value={libraryTitlesCount}
                      hint={`${totalTitles} total`}
                    />
                    <StatTile
                      label="Non-library"
                      value={nonLibraryTitlesCount}
                      hint="History only"
                    />
                    <StatTile
                      label="Matched"
                      value={matchedTitles}
                      tone={matchedTitles > 0 ? 'success' : 'default'}
                      hint={`${matchedPct}% ready`}
                    />
                    <StatTile
                      label="Unmatched"
                      value={unmatchedTitles}
                      tone={unmatchedTitles > 0 ? 'warning' : 'default'}
                      hint={searchedTitles > 0 ? `${searchedTitles} via search` : 'No match'}
                    />
                    <StatTile label="Categories" value={step.backup.categories.length} />
                  </dl>
                  {totalTitles > 0 && (
                    <div className="space-y-1.5">
                      <div
                        className="flex h-2 w-full overflow-hidden rounded-full bg-muted/70"
                        role="img"
                        aria-label={`${matchedPct}% of titles matched directly${searchedPct > 0 ? `, ${searchedPct}% searched by name` : ''}`}
                      >
                        {matchedPct > 0 && (
                          <div
                            className="h-full bg-emerald-500 transition-all duration-300"
                            style={{ width: `${matchedPct}%` }}
                          />
                        )}
                        {searchedPct > 0 && (
                          <div
                            className="h-full bg-primary/75 transition-all duration-300"
                            style={{ width: `${searchedPct}%` }}
                          />
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            className="h-2 w-2 rounded-full bg-emerald-500"
                            aria-hidden="true"
                          />
                          Direct match ({matchedTitles})
                        </span>
                        {searchedTitles > 0 && (
                          <span className="inline-flex items-center gap-1.5">
                            <span
                              className="h-2 w-2 rounded-full bg-primary/75"
                              aria-hidden="true"
                            />
                            Search by title ({searchedTitles})
                          </span>
                        )}
                        {unmatchedTitles - searchedTitles > 0 && (
                          <span className="inline-flex items-center gap-1.5">
                            <span
                              className="h-2 w-2 rounded-full bg-muted-foreground/35"
                              aria-hidden="true"
                            />
                            Unmatched ({unmatchedTitles - searchedTitles})
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                </section>

                {/* Collapsible default fallback title search (shared across all unmatched sources) */}
                {unmatchedSources.length > 0 && (
                  <section
                    className="rounded-xl border border-border/60 bg-surface/35"
                    aria-labelledby="import-default-order"
                  >
                    <button
                      type="button"
                      onClick={() => setFallbackOpen((open) => !open)}
                      aria-expanded={fallbackOpen}
                      className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-accent/40"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <Sparkles className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                        <div className="min-w-0">
                          <h3
                            id="import-default-order"
                            className="text-xs font-semibold text-foreground"
                          >
                            Default fallback search (all unmatched)
                          </h3>
                          <p className="mt-0.5 text-[11px] text-muted-foreground">
                            Applies to every unmatched source below unless overridden individually
                          </p>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="rounded-full border border-border/60 bg-background/70 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                          {defaultOrder.length > 0 ? `${defaultOrder.length} selected` : 'Off'}
                        </span>
                        <ChevronDown
                          className={cn(
                            'h-4 w-4 text-muted-foreground transition-transform',
                            fallbackOpen && 'rotate-180',
                          )}
                          aria-hidden="true"
                        />
                      </div>
                    </button>
                    {fallbackOpen && (
                      <div className="space-y-2 border-t border-border/50 px-4 py-3">
                        <p className="text-xs text-muted-foreground">
                          Unmatched titles are looked up top-first; the first close match wins. Drag
                          rows (or use arrow keys) to prioritize sources.
                        </p>
                        <SourceOrderList
                          sources={step.installed}
                          value={defaultOrder}
                          disabled={!!busy}
                          onChange={updateDefaultOrder}
                          label="Default search order"
                        />
                      </div>
                    )}
                  </section>
                )}

                {/* Source mapping list */}
                <section className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                      Sources in backup ({step.sources.length})
                    </h3>
                    <div
                      role="tablist"
                      aria-label="Filter backup sources"
                      className="inline-flex rounded-lg border border-border/60 bg-surface/50 p-0.5 text-[11px]"
                    >
                      {(
                        [
                          { id: 'all', label: `All (${step.sources.length})` },
                          { id: 'unmatched', label: `Needs action (${unmatchedSources.length})` },
                          { id: 'matched', label: `Matched (${matchedSourcesCount})` },
                        ] as const
                      ).map((tab) => {
                        const active = sourceFilter === tab.id;
                        return (
                          <button
                            key={tab.id}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            onClick={() => setSourceFilter(tab.id)}
                            className={cn(
                              'cursor-pointer rounded-md px-2.5 py-1 font-medium transition',
                              active
                                ? 'bg-background text-foreground shadow-sm ring-1 ring-border/60'
                                : 'text-muted-foreground hover:text-foreground',
                            )}
                          >
                            {tab.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {step.sources.length > 6 && (
                    <div className="relative">
                      <Search
                        className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <input
                        type="search"
                        value={sourceQuery}
                        onChange={(event) => setSourceQuery(event.target.value)}
                        placeholder="Filter sources by name…"
                        aria-label="Filter sources in this backup"
                        className="h-9 w-full rounded-xl border border-border/60 bg-surface/40 pl-9 pr-3 text-xs text-foreground outline-none transition placeholder:text-muted-foreground focus:border-primary/60"
                      />
                    </div>
                  )}

                  <ul className="space-y-2 text-sm" aria-label="Sources in this backup">
                    {filteredSources.length === 0 ? (
                      <li className="rounded-xl border border-dashed border-border/60 px-4 py-6 text-center text-xs text-muted-foreground">
                        No sources match this filter.
                      </li>
                    ) : (
                      filteredSources.map((source) => {
                        const options =
                          source.match.kind === 'ambiguous'
                            ? step.installed.filter((installed) =>
                                (source.match as { candidates: string[] }).candidates.includes(
                                  installed.id,
                                ),
                              )
                            : step.installed;
                        const value = choices.get(source.id) ?? '';
                        const customOrder = customOrders.get(source.id);
                        const isMatched = Boolean(value);
                        const isMultiSearch = !isMatched && Boolean(customOrder?.length);
                        const isAmbiguous = source.match.kind === 'ambiguous' && !value;
                        const hasCustomOrder = customOrders.has(source.id);
                        const dropdownValue = value
                          ? [value]
                          : customOrder && customOrder.length > 0
                            ? customOrder
                            : [];
                        return (
                          <li
                            key={source.id}
                            className={cn(
                              'rounded-xl border p-3 transition',
                              isMatched
                                ? 'border-border/55 bg-card/50'
                                : 'border-amber-500/30 bg-amber-500/[0.04]',
                            )}
                          >
                            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                              <div className="flex min-w-0 items-start gap-2.5">
                                {isMatched ? (
                                  <CheckCircle2
                                    className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500"
                                    aria-hidden="true"
                                  />
                                ) : isAmbiguous ? (
                                  <AlertCircle
                                    className="mt-0.5 h-4 w-4 shrink-0 text-amber-500"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <CircleDashed
                                    className="mt-0.5 h-4 w-4 shrink-0 text-amber-500/80"
                                    aria-hidden="true"
                                  />
                                )}
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="truncate text-sm font-medium text-foreground">
                                      {source.name}
                                    </span>
                                    <span
                                      title={
                                        source.nonLibraryTitles > 0
                                          ? `${source.libraryTitles} in library · ${source.nonLibraryTitles} non-library`
                                          : undefined
                                      }
                                      className="shrink-0 whitespace-nowrap rounded-md bg-muted/70 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground"
                                    >
                                      {source.titles} title{source.titles === 1 ? '' : 's'}
                                    </span>
                                  </div>
                                  <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted-foreground">
                                    <span className="whitespace-nowrap">
                                      {isMatched
                                        ? source.match.kind === 'ambiguous'
                                          ? 'Matched (multi-lang)'
                                          : 'Matched'
                                        : isMultiSearch
                                          ? `Search (${customOrder!.length} source${customOrder!.length === 1 ? '' : 's'})`
                                          : isAmbiguous
                                            ? 'Pick language'
                                            : 'Not installed'}
                                    </span>
                                    {!isMatched && !hasCustomOrder && (
                                      <>
                                        <span className="whitespace-nowrap">
                                          {defaultOrder.length
                                            ? `Fallback: ${defaultOrder.length}`
                                            : 'No fallback'}
                                        </span>
                                        <button
                                          type="button"
                                          disabled={!!busy}
                                          className="cursor-pointer whitespace-nowrap font-medium text-primary hover:underline disabled:opacity-50"
                                          onClick={() =>
                                            setCustomOrders((current) =>
                                              new Map(current).set(source.id, [...defaultOrder]),
                                            )
                                          }
                                        >
                                          Custom override
                                        </button>
                                      </>
                                    )}
                                  </div>
                                </div>
                              </div>

                              <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                                {source.match.kind === 'unmatched' && !value && (
                                  <InstallMissingSource
                                    name={source.name}
                                    disabled={!!busy}
                                    onInstalled={refreshInstalled}
                                    confirmUnsigned={confirmUnsigned}
                                  />
                                )}
                                <GroupedSourceDropdown
                                  label={`Installed source for ${source.name}`}
                                  className="w-full sm:w-44"
                                  sources={options}
                                  value={dropdownValue}
                                  disabled={!!busy}
                                  onChange={(next) => {
                                    if (next.length === 0) {
                                      setChoices((current) =>
                                        new Map(current).set(source.id, null),
                                      );
                                      setCustomOrders((current) => {
                                        if (!current.has(source.id)) return current;
                                        const updated = new Map(current);
                                        updated.delete(source.id);
                                        return updated;
                                      });
                                    } else if (next.length === 1) {
                                      setChoices((current) =>
                                        new Map(current).set(source.id, next[0]),
                                      );
                                      setCustomOrders((current) => {
                                        if (!current.has(source.id)) return current;
                                        const updated = new Map(current);
                                        updated.delete(source.id);
                                        return updated;
                                      });
                                    } else {
                                      setChoices((current) =>
                                        new Map(current).set(source.id, null),
                                      );
                                      setCustomOrders((current) =>
                                        new Map(current).set(source.id, next),
                                      );
                                    }
                                  }}
                                />
                              </div>
                            </div>

                            {!isMatched && hasCustomOrder && (
                              <div className="mt-3 space-y-2 border-t border-border/45 pt-3">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="text-[11px] font-medium text-muted-foreground">
                                    Custom fallback for {source.name} only
                                  </span>
                                  <div className="flex items-center gap-3">
                                    {unmatchedSources.length > 1 && (
                                      <button
                                        type="button"
                                        disabled={!!busy}
                                        className="cursor-pointer text-[11px] font-medium text-primary hover:underline disabled:opacity-50"
                                        onClick={() => {
                                          const order = [...(customOrders.get(source.id) ?? [])];
                                          updateDefaultOrder(order);
                                          setCustomOrders(new Map());
                                        }}
                                      >
                                        Apply to all unmatched
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      disabled={!!busy}
                                      className="cursor-pointer text-[11px] font-medium text-muted-foreground hover:text-foreground hover:underline disabled:opacity-50"
                                      onClick={() =>
                                        setCustomOrders((current) => {
                                          const next = new Map(current);
                                          next.delete(source.id);
                                          return next;
                                        })
                                      }
                                    >
                                      Use default order
                                    </button>
                                  </div>
                                </div>
                                <SourceOrderList
                                  sources={step.installed}
                                  value={customOrders.get(source.id)!}
                                  disabled={!!busy}
                                  label={`Search order for ${source.name}`}
                                  onChange={(ids) =>
                                    setCustomOrders((current) =>
                                      new Map(current).set(source.id, ids),
                                    )
                                  }
                                />
                              </div>
                            )}
                          </li>
                        );
                      })
                    )}
                  </ul>
                </section>

                {/* Unmatched handling cards */}
                <fieldset className="space-y-2">
                  <legend className="text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                    If any titles can&apos;t be found
                  </legend>
                  <div className="grid gap-2 sm:grid-cols-3">
                    <label
                      className={cn(
                        'flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition',
                        unmatched === 'ask'
                          ? 'border-primary/50 bg-primary/[0.06] ring-1 ring-primary/20'
                          : 'border-border/60 bg-card/40 hover:bg-accent/40',
                      )}
                    >
                      <input
                        type="radio"
                        name="import-unmatched"
                        checked={unmatched === 'ask'}
                        onChange={() => setUnmatched('ask')}
                        className="mt-0.5 accent-primary"
                      />
                      <span className="min-w-0">
                        <span className="block text-xs font-semibold text-foreground">
                          Ask me when done
                        </span>
                        <span className="mt-0.5 block text-[11px] leading-snug text-muted-foreground">
                          Show a popup to retry in other sources, keep for migration, or skip.
                        </span>
                      </span>
                    </label>
                    <label
                      className={cn(
                        'flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition',
                        unmatched === 'import'
                          ? 'border-primary/50 bg-primary/[0.06] ring-1 ring-primary/20'
                          : 'border-border/60 bg-card/40 hover:bg-accent/40',
                      )}
                    >
                      <input
                        type="radio"
                        name="import-unmatched"
                        checked={unmatched === 'import'}
                        onChange={() => setUnmatched('import')}
                        className="mt-0.5 accent-primary"
                      />
                      <span className="min-w-0">
                        <span className="block text-xs font-semibold text-foreground">
                          Keep for migration
                        </span>
                        <span className="mt-0.5 block text-[11px] leading-snug text-muted-foreground">
                          Add without chapters so you can migrate them later.
                        </span>
                      </span>
                    </label>
                    <label
                      className={cn(
                        'flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition',
                        unmatched === 'skip'
                          ? 'border-primary/50 bg-primary/[0.06] ring-1 ring-primary/20'
                          : 'border-border/60 bg-card/40 hover:bg-accent/40',
                      )}
                    >
                      <input
                        type="radio"
                        name="import-unmatched"
                        checked={unmatched === 'skip'}
                        onChange={() => setUnmatched('skip')}
                        className="mt-0.5 accent-primary"
                      />
                      <span className="min-w-0">
                        <span className="block text-xs font-semibold text-foreground">
                          Skip silently
                        </span>
                        <span className="mt-0.5 block text-[11px] leading-snug text-muted-foreground">
                          Only add titles with a working source match.
                        </span>
                      </span>
                    </label>
                  </div>
                </fieldset>
              </div>

              <AlertDialogFooter className="shrink-0 flex-row items-center justify-between gap-3 border-t border-border/55 bg-card/45 px-6 py-3.5 sm:justify-between">
                <span className="hidden text-xs text-muted-foreground sm:inline">
                  <strong className="font-medium tabular-nums text-foreground">
                    {matchedTitles + searchedTitles}
                  </strong>{' '}
                  of {totalTitles} titles covered
                </span>
                <div className="flex w-full items-center justify-end gap-2 sm:w-auto">
                  <AlertDialogCancel
                    disabled={!!busy}
                    className="mt-0 h-9 rounded-lg px-3.5 text-xs"
                  >
                    Cancel
                  </AlertDialogCancel>
                  <button
                    type="button"
                    onClick={startImport}
                    disabled={!!busy}
                    className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-4 text-xs font-semibold text-primary-foreground transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                    Start import
                  </button>
                </div>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
      {unsignedDialog}
    </>
  );
}
