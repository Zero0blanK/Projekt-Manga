import type { DownloadRow } from '@/components/downloads/row-data';
import {
  togglePauseDownload,
  removeDownload,
  removeFailedDownloads,
} from '@/components/downloads/actions';
import { IconButton } from '@/components/downloads/icon-button';
import { DownloadCover } from '@/components/downloads/download-cover';
import { PageSection } from '@/components/page-shell';
import { metaOf } from '@/lib/content-kinds';
import { Pause, Play, RotateCw, X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { cancelDownload } from '@projekt-manga/api-client';
import { useCurrentUser } from '@/lib/session-resource';
import { useConfirm } from '@/hooks/use-confirm';
import { cn } from '@/lib/utils';

const TOOL =
  'h-9 rounded-lg px-3 text-xs font-medium text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40 pointer-coarse:h-11';

/** Downloads shown before the rest of a long batch goes behind a button. */
const VISIBLE_ROWS = 6;

/** What's moving first, then what needs a decision, then what is only waiting. */
const ORDER: DownloadRow['status'][] = ['downloading', 'paused', 'failed', 'queued'];

/** "5 / 12 pages", or where a download stands when it has no pages to count. */
function statusText(row: DownloadRow): string {
  if (row.missingFiles) return row.pages;
  if (row.status === 'failed') return 'Failed';
  if (row.status === 'queued') return 'Waiting';
  const amount = row.pages || `${Math.round(row.progress * 100)}%`;
  return row.status === 'paused' ? `Paused, ${amount}` : amount;
}

/** The cover starts grey and takes on its colour from the bottom up as the pages arrive. */
function FillingCover({ row }: { row: DownloadRow }) {
  return (
    <div className="relative h-24 w-16 shrink-0">
      <div className="opacity-45 grayscale">
        <DownloadCover row={row} className="h-24 w-16" />
      </div>
      {row.progress > 0 && row.status !== 'failed' && (
        <div
          aria-hidden
          className="absolute inset-0 transition-[clip-path] duration-700 motion-reduce:transition-none"
          style={{ clipPath: `inset(${100 - Math.round(row.progress * 100)}% 0 0 0)` }}
        >
          <DownloadCover row={row} className="h-24 w-16" />
        </div>
      )}
    </div>
  );
}

export function ActiveDownloadsList({
  rows,
  onChange,
}: {
  rows: DownloadRow[];
  onChange: () => void;
}) {
  const { confirm, dialog } = useConfirm();
  const [cleaning, setCleaning] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [selecting, setSelecting] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelMessage, setCancelMessage] = useState('');
  const mounted = useRef(true);
  const cancelling = useRef(false);
  const generation = useRef(0);
  const { user, loading: sessionLoading } = useCurrentUser();
  useEffect(() => {
    mounted.current = true;
    generation.current += 1;
    cancelling.current = false;
    setCancelBusy(false);
    setCancelMessage('');
    setSelected([]);
    return () => {
      mounted.current = false;
      generation.current += 1;
    };
  }, [user?.id, sessionLoading]);
  const selectedRows = rows.filter((row) => selected.includes(row.id));
  const cancelSelected = async () => {
    if (cancelling.current || sessionLoading || selectedRows.length === 0) return;
    const confirmed = await confirm({
      title: 'Cancel selected downloads?',
      description: `Cancel ${selectedRows.length} selected downloads and remove their partial files?`,
      confirmLabel: 'Cancel downloads',
    });
    if (!confirmed) return;
    cancelling.current = true;
    const requestGeneration = generation.current;
    setCancelBusy(true);
    const removed: string[] = [];
    try {
      for (const row of selectedRows) {
        if (!mounted.current || generation.current !== requestGeneration) break;
        try {
          await cancelDownload(row.id);
          removed.push(row.id);
        } catch {
          /* Failed jobs stay selected for retry. */
        }
      }
      if (mounted.current && generation.current === requestGeneration) {
        setSelected((current) => current.filter((id) => !removed.includes(id)));
        setCancelMessage(
          `Cancelled ${removed.length} of ${selectedRows.length} downloads.${removed.length < selectedRows.length ? ' Failed jobs remain selected for retry.' : ''}`,
        );
      }
      if (mounted.current && generation.current === requestGeneration) onChange();
    } finally {
      if (generation.current === requestGeneration) {
        cancelling.current = false;
        if (mounted.current) setCancelBusy(false);
      }
    }
  };
  const failedRows = rows.filter((row) => row.status === 'failed');
  if (rows.length === 0 && !cancelMessage) return null;

  const ordered = [...rows].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
  const shown = showAll || selecting ? ordered : ordered.slice(0, VISIBLE_ROWS);
  const hidden = ordered.length - shown.length;

  return (
    <PageSection
      title="On the way"
      action={
        <div className="flex flex-wrap items-center gap-1">
          {failedRows.length > 0 && !selecting && (
            <button
              type="button"
              disabled={cleaning}
              onClick={() => {
                setCleaning(true);
                void removeFailedDownloads(failedRows, confirm, onChange).finally(() =>
                  setCleaning(false),
                );
              }}
              className={TOOL}
            >
              {cleaning ? 'Removing failed…' : `Remove ${failedRows.length} failed`}
            </button>
          )}
          {selecting ? (
            <>
              <button
                type="button"
                disabled={cancelBusy}
                onClick={() => setSelected(rows.map((row) => row.id))}
                className={TOOL}
              >
                Select all
              </button>
              <button
                type="button"
                disabled={cancelBusy || sessionLoading || selectedRows.length === 0}
                onClick={() => void cancelSelected()}
                className={TOOL}
              >
                {cancelBusy ? 'Cancelling…' : `Cancel selected (${selectedRows.length})`}
              </button>
              <button
                type="button"
                disabled={cancelBusy}
                onClick={() => {
                  setSelecting(false);
                  setSelected([]);
                }}
                className={TOOL}
              >
                Done
              </button>
            </>
          ) : (
            rows.length > 1 && (
              <button type="button" onClick={() => setSelecting(true)} className={TOOL}>
                Select
              </button>
            )
          )}
        </div>
      }
    >
      {dialog}
      {cancelMessage && (
        <p role="status" className="mb-3 text-xs">
          {cancelMessage}
        </p>
      )}
      <ul className="grid gap-x-8 gap-y-5 sm:grid-cols-[repeat(auto-fill,minmax(18rem,1fr))]">
        {shown.map((r) => (
          <li key={r.id} className="flex min-w-0 items-center gap-4">
            {selecting && (
              <input
                type="checkbox"
                disabled={cancelBusy}
                aria-label={`Select ${r.title} ${r.chapters} download`}
                checked={selected.includes(r.id)}
                onChange={() =>
                  setSelected((current) =>
                    current.includes(r.id)
                      ? current.filter((id) => id !== r.id)
                      : [...current, r.id],
                  )
                }
                className="h-4 w-4 shrink-0 accent-primary pointer-coarse:h-6 pointer-coarse:w-6"
              />
            )}
            <FillingCover row={r} />
            <div className="min-w-0 flex-1">
              <Link
                href={metaOf(r).detailHref(r.mangaId)}
                className="line-clamp-2 text-sm font-semibold leading-snug text-foreground hover:text-primary"
              >
                {r.title}
              </Link>
              <p className="mt-1 text-xs text-muted-foreground">{r.chapters}</p>
              <div className="mt-0.5 flex min-h-8 items-center gap-1">
                <span
                  className={cn(
                    'mr-1 text-xs tabular-nums',
                    r.status === 'failed'
                      ? 'text-destructive'
                      : r.status === 'downloading'
                        ? 'text-primary'
                        : 'text-muted-foreground',
                  )}
                >
                  {statusText(r)}
                </span>
                {/* Nothing to fetch again when the record finished and its files went away. */}
                {!r.missingFiles && (
                  <IconButton
                    plain
                    label={
                      r.status === 'failed'
                        ? 'Try again'
                        : r.status === 'paused'
                          ? 'Resume'
                          : 'Pause'
                    }
                    onClick={() => togglePauseDownload(r, onChange)}
                  >
                    {r.status === 'failed' ? (
                      <RotateCw className="h-3.5 w-3.5" />
                    ) : r.status === 'paused' ? (
                      <Play className="h-3.5 w-3.5" />
                    ) : (
                      <Pause className="h-3.5 w-3.5" />
                    )}
                  </IconButton>
                )}
                <IconButton
                  plain
                  label={r.status === 'failed' ? 'Remove' : 'Cancel'}
                  onClick={() => removeDownload(r, onChange)}
                >
                  <X className="h-3.5 w-3.5" />
                </IconButton>
              </div>
            </div>
          </li>
        ))}
      </ul>
      {!selecting && rows.length > VISIBLE_ROWS && (
        <button
          type="button"
          onClick={() => setShowAll((open) => !open)}
          className={cn(TOOL, '-ml-3 mt-4 text-primary')}
        >
          {hidden > 0 ? `Show ${hidden} more` : 'Show fewer'}
        </button>
      )}
    </PageSection>
  );
}
