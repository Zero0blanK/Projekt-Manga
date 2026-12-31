'use client';

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ChevronDown, FolderInput, Loader2, RefreshCw } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { SourceOrderList } from '@/components/settings/source-order-list';
import { unmatchedSourceName } from '@/lib/external-backup/payload';
import {
  dismissUnresolvedExternalImport,
  keepUnresolvedForMigration,
  retryUnresolvedExternalImport,
  useUnresolvedExternalImport,
} from '@/lib/external-backup/import-runner';
import { formatSourceLabel } from '@/lib/source-label';
import { cn } from '@/lib/utils';

/**
 * Shown automatically anywhere in the app when a background backup import finishes
 * with library titles that couldn't be matched or found. Lets the reader retry those
 * titles in different installed sources, keep selected ones for manual migration, or
 * dismiss them.
 */
export function UnresolvedImportDialog() {
  const unresolved = useUnresolvedExternalImport();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [retryOrder, setRetryOrder] = useState<string[]>([]);
  const [retryOpen, setRetryOpen] = useState(false);
  const [keeping, setKeeping] = useState(false);

  const unresolvedKey = unresolved
    ? `${unresolved.fileName}:${unresolved.unresolvedIndexes.join(',')}`
    : '';

  useEffect(() => {
    if (!unresolved) {
      setSelected(new Set());
      setRetryOrder([]);
      setRetryOpen(false);
      setKeeping(false);
      return;
    }
    setSelected(new Set(unresolved.unresolvedIndexes));
    setRetryOrder(unresolved.defaultOrder);
    setRetryOpen(unresolved.defaultOrder.length === 0);
  }, [unresolvedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const items = useMemo(() => {
    if (!unresolved) return [];
    return unresolved.unresolvedIndexes
      .map((index) => {
        const manga = unresolved.backup.manga[index];
        if (!manga) return null;
        return {
          index,
          title: manga.title.trim() || manga.url,
          sourceName: unmatchedSourceName(unresolved.backup, manga.source),
          chapters: manga.chapters.length,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [unresolved]);

  if (!unresolved) return null;

  const selectedList = items.filter((item) => selected.has(item.index)).map((item) => item.index);
  const allSelected = items.length > 0 && selectedList.length === items.length;

  const toggleIndex = (index: number) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const toggleAll = () => {
    if (allSelected) setSelected(new Set());
    else setSelected(new Set(items.map((item) => item.index)));
  };

  const handleKeep = () => {
    if (keeping || selectedList.length === 0) return;
    setKeeping(true);
    void keepUnresolvedForMigration(selectedList).finally(() => setKeeping(false));
  };

  const handleRetry = () => {
    if (keeping || selectedList.length === 0 || retryOrder.length === 0) return;
    retryUnresolvedExternalImport(retryOrder, selectedList);
  };

  return (
    <AlertDialog
      open={true}
      onOpenChange={(open) => {
        if (!open && !keeping) dismissUnresolvedExternalImport();
      }}
    >
      <AlertDialogContent className="flex max-h-[88dvh] w-[calc(100vw-2rem)] max-w-2xl flex-col gap-0 overflow-hidden rounded-2xl border-border/70 p-0 sm:rounded-2xl">
        <div className="shrink-0 border-b border-border/55 bg-card/45 px-6 py-4">
          <div className="flex items-start gap-3.5">
            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-500">
              <AlertTriangle className="h-5 w-5" aria-hidden="true" />
            </div>
            <AlertDialogHeader className="min-w-0 flex-1 space-y-1 text-left">
              <div className="flex flex-wrap items-center gap-2">
                <AlertDialogTitle className="text-base font-semibold tracking-tight">
                  {items.length} title{items.length === 1 ? '' : 's'} couldn&apos;t be added
                </AlertDialogTitle>
                <span className="max-w-[200px] truncate rounded-md border border-border/60 bg-background/70 px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                  {unresolved.fileName}
                </span>
              </div>
              <AlertDialogDescription className="text-xs leading-relaxed">
                {unresolved.addedCount > 0
                  ? `${unresolved.addedCount} title${unresolved.addedCount === 1 ? ' was' : 's were'} added to your library. `
                  : ''}
                {unresolved.cancelled
                  ? 'Import was stopped before these titles were searched. Choose what to do with them.'
                  : 'Choose whether to retry searching in different sources, keep them in your library for manual migration, or skip them.'}
              </AlertDialogDescription>
            </AlertDialogHeader>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-6 py-4">
          {unresolved.failedSources.length > 0 && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-3.5 py-2.5 text-xs text-muted-foreground">
              <strong className="font-medium text-foreground">
                {unresolved.failedSources
                  .map((id) => formatSourceLabel(id, unresolved.installed))
                  .join(', ')}
              </strong>{' '}
              could not be searched for some titles. Try different sources below or retry once
              available.
            </div>
          )}

          {/* Retry fallback source picker */}
          <section className="overflow-hidden rounded-xl border border-border/60 bg-card/40">
            <button
              type="button"
              aria-expanded={retryOpen}
              onClick={() => setRetryOpen((open) => !open)}
              className="flex w-full cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 text-left transition hover:bg-accent/40"
            >
              <span className="min-w-0">
                <span className="block text-xs font-semibold text-foreground">
                  Retry search in other sources
                </span>
                <span className="mt-0.5 block text-[11px] text-muted-foreground">
                  Pick installed sources to search for the selected titles in the background.
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-2">
                <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                  {retryOrder.length > 0 ? `${retryOrder.length} selected` : 'None'}
                </span>
                <ChevronDown
                  className={cn(
                    'h-4 w-4 text-muted-foreground transition-transform',
                    retryOpen && 'rotate-180',
                  )}
                  aria-hidden="true"
                />
              </span>
            </button>
            {retryOpen && (
              <div className="border-t border-border/50 px-3.5 py-3">
                <SourceOrderList
                  sources={unresolved.installed}
                  value={retryOrder}
                  disabled={keeping}
                  label="Sources to search for unresolved titles"
                  onChange={setRetryOrder}
                />
              </div>
            )}
          </section>

          {/* Selectable list of unresolved titles */}
          <section aria-label="Unresolved titles" className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                Missing titles ({selectedList.length} of {items.length} selected)
              </span>
              <button
                type="button"
                disabled={keeping}
                onClick={toggleAll}
                className="cursor-pointer text-xs font-medium text-primary hover:underline disabled:opacity-50"
              >
                {allSelected ? 'Deselect all' : 'Select all'}
              </button>
            </div>
            <ul className="max-h-64 divide-y divide-border/45 overflow-y-auto rounded-xl border border-border/60 bg-card/30">
              {items.map((item) => {
                const checked = selected.has(item.index);
                return (
                  <li key={item.index}>
                    <label className="flex cursor-pointer items-center gap-3 px-3.5 py-2.5 transition hover:bg-accent/40">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={keeping}
                        onChange={() => toggleIndex(item.index)}
                        className="h-3.5 w-3.5 shrink-0 accent-primary"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium text-foreground">
                          {item.title}
                        </span>
                        <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                          {item.sourceName}
                          {item.chapters > 0
                            ? ` · ${item.chapters} chapter${item.chapters === 1 ? '' : 's'} in backup`
                            : ''}
                        </span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </section>
        </div>

        <AlertDialogFooter className="shrink-0 flex-col-reverse gap-2 border-t border-border/55 bg-card/45 px-6 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <button
            type="button"
            disabled={keeping}
            onClick={dismissUnresolvedExternalImport}
            className="h-9 cursor-pointer rounded-lg border border-border/60 px-3.5 text-xs font-medium text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            Skip {items.length === 1 ? 'it' : 'remaining'}
          </button>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={keeping || selectedList.length === 0}
              onClick={handleKeep}
              className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-border/60 bg-background/80 px-3.5 text-xs font-medium text-foreground transition hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
            >
              {keeping ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <FolderInput className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              Keep for migration ({selectedList.length})
            </button>
            <button
              type="button"
              disabled={keeping || selectedList.length === 0 || retryOrder.length === 0}
              onClick={handleRetry}
              className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-4 text-xs font-semibold text-primary-foreground transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Retry search ({selectedList.length})
            </button>
          </div>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
