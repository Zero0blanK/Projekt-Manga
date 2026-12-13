import { useEffect, useState } from 'react';
import {
  cleanupOrphanedDownloadFolders,
  getDownloadStats,
  getOrphanedDownloadFolders,
  type DownloadStats,
  type OrphanedDownloadFolder,
} from '@projekt-manga/api-client';
import { Skeleton } from '@/components/ui/skeleton';
import { useDownloadRows } from '@/components/downloads/row-data';
import { useConfirm } from '@/hooks/use-confirm';
import { unitCounts } from '@/lib/content-kinds';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

const LOW_DISK_SPACE_BYTES = 1024 ** 3;

export function StorageStats() {
  const { confirm, dialog } = useConfirm();
  const [stats, setStats] = useState<DownloadStats | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const [orphans, setOrphans] = useState<OrphanedDownloadFolder[]>([]);
  const [orphanError, setOrphanError] = useState(false);
  const [cleaningOrphans, setCleaningOrphans] = useState(false);
  const [orphanNotice, setOrphanNotice] = useState<string | null>(null);
  // Totals are re-read whenever a download finishes, fails or is removed, so they stay in
  // step with the list.
  const { active, completed, loading: rowsLoading } = useDownloadRows();
  const saved = unitCounts(completed);
  const downloadsKey = `${completed.length}:${active.filter((row) => row.status === 'failed').length}`;

  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    getDownloadStats(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setStats(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoaded(true);
      });
    getOrphanedDownloadFolders(controller.signal)
      .then((folders) => {
        if (!controller.signal.aborted) {
          setOrphans(folders);
          setOrphanError(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setOrphanError(true);
      });
    return () => controller.abort();
  }, [retryToken, downloadsKey]);

  async function cleanOrphanedFolders() {
    const selected = orphans.slice(0, 200);
    if (selected.length === 0 || cleaningOrphans) return;
    const estimatedBytes = selected.reduce((total, folder) => total + folder.sizeBytes, 0);
    const examples = selected
      .slice(0, 3)
      .map((folder) => `${folder.title}/${folder.chapterFolder}`)
      .join('\n');
    const confirmed = await confirm({
      title: 'Remove unreferenced folders?',
      description: `Remove ${selected.length} unreferenced download folder${selected.length === 1 ? '' : 's'} older than 24 hours?\nEstimated space: ${formatBytes(estimatedBytes)}${examples ? `\n\n${examples}${selected.length > 3 ? '\n…' : ''}` : ''}`,
      confirmLabel: 'Remove',
    });
    if (!confirmed) return;

    setCleaningOrphans(true);
    try {
      const result = await cleanupOrphanedDownloadFolders(selected.map((folder) => folder.id));
      setOrphanNotice(
        result.removed === selected.length
          ? `Removed ${result.removed} folder${result.removed === 1 ? '' : 's'}; approximately ${formatBytes(result.freedBytes)} freed.`
          : `Removed ${result.removed} of ${selected.length} selected folders. Refreshing the scan may show folders that changed meanwhile.`,
      );
      setRetryToken((value) => value + 1);
    } catch {
      setOrphanError(true);
    } finally {
      setCleaningOrphans(false);
    }
  }

  if (!loaded) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-2 w-full" />
      </div>
    );
  }
  if (error)
    return (
      <div
        role="alert"
        className="rounded-xl border border-destructive/40 p-4 text-sm text-foreground"
      >
        Storage statistics are unavailable.
        <button
          type="button"
          onClick={() => setRetryToken((value) => value + 1)}
          className="ml-2 text-primary hover:underline"
        >
          Try again
        </button>
      </div>
    );

  return (
    <div className="space-y-4">
      {dialog}
      {stats && (
        <section aria-label="Storage">
          <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 text-sm">
            <p className="text-muted-foreground">
              <strong className="text-lg font-semibold text-foreground">
                {formatBytes(stats.totalSize)}
              </strong>{' '}
              used{!rowsLoading && saved ? ` by ${saved}` : ''}
            </p>
            <p className="text-xs text-muted-foreground">
              {formatBytes(Math.max(0, stats.storageLimit - stats.totalSize))} left of your{' '}
              {formatBytes(stats.storageLimit)} limit
            </p>
          </div>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-muted" aria-hidden>
            <div
              className="h-full rounded-full bg-primary"
              style={{
                width: `${stats.storageLimit > 0 ? Math.min(100, (stats.totalSize / stats.storageLimit) * 100) : 0}%`,
              }}
            />
          </div>
        </section>
      )}
      {stats?.freeBytes !== null &&
        stats?.freeBytes !== undefined &&
        stats.freeBytes < LOW_DISK_SPACE_BYTES && (
          <p
            role="status"
            className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-foreground"
          >
            The download drive has less than 1 GB free. Remove downloads or choose another folder
            before starting large downloads.
          </p>
        )}
      {(orphans.length > 0 || orphanError || orphanNotice) && (
        <section className="rounded-xl border border-border/60 bg-surface/40 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-medium text-foreground">Leftover download folders</h2>
              <p className="mt-1 text-xs text-muted-foreground">
                {orphanError
                  ? "Couldn't check for leftover folders."
                  : `${orphans.length} folder${orphans.length === 1 ? '' : 's'} on disk that no download uses, about ${formatBytes(orphans.reduce((total, folder) => total + folder.sizeBytes, 0))}`}
              </p>
              {orphanError && (
                <button
                  type="button"
                  onClick={() => setRetryToken((value) => value + 1)}
                  className="mt-1 text-xs text-primary hover:underline"
                >
                  Retry scan
                </button>
              )}
            </div>
            {orphans.length > 0 && (
              <button
                type="button"
                disabled={cleaningOrphans}
                onClick={() => void cleanOrphanedFolders()}
                className="rounded-lg border border-border px-3 py-2 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
              >
                {cleaningOrphans
                  ? 'Cleaning…'
                  : `Review and remove ${Math.min(orphans.length, 200)}`}
              </button>
            )}
          </div>
          {orphans.length > 0 && (
            <ul className="mt-3 grid gap-1 text-xs text-muted-foreground">
              {orphans.slice(0, 6).map((folder) => (
                <li key={folder.id} className="truncate">
                  {folder.title} / {folder.chapterFolder}, {formatBytes(folder.sizeBytes)}
                </li>
              ))}
              {orphans.length > 6 && <li>and {orphans.length - 6} more</li>}
            </ul>
          )}
          {orphanNotice && (
            <p role="status" className="mt-2 text-xs text-muted-foreground">
              {orphanNotice}
            </p>
          )}
        </section>
      )}
    </div>
  );
}
