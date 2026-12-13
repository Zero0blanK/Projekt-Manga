import { useCallback, useState } from 'react';
import Link from 'next/link';
import { Check, FileArchive, ListTree, Trash2 } from 'lucide-react';
import {
  downloadFraction,
  downloadHref,
  downloadPlace,
  nextDownload,
  type DownloadRow,
} from '@/components/downloads/row-data';
import { removeDownload, removeSeriesDownloads } from '@/components/downloads/actions';
import { DownloadCover } from '@/components/downloads/download-cover';
import { exportChapterCbz } from '@/components/downloads/export-cbz';
import { IconButton } from '@/components/downloads/icon-button';
import { OpenFolderButton } from '@/components/downloads/open-folder-button';
import { PageSection } from '@/components/page-shell';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { useConfirm } from '@/hooks/use-confirm';
import { metaOf } from '@/lib/content-kinds';
import { cn } from '@/lib/utils';

/** Everything downloaded of one title, first to last, with what can be done to each. */
function ChaptersSheet({
  rows,
  summary,
  onOpenChange,
  onChange,
}: {
  rows: DownloadRow[];
  summary: string;
  onOpenChange: (open: boolean) => void;
  onChange: () => void;
}) {
  const { confirm, dialog } = useConfirm();
  const meta = metaOf(rows[0]);
  // A long run opens at the one to read next; chosen once, so a refresh doesn't scroll it.
  const [opensAt] = useState(() => nextDownload(rows).row.id);
  const scrollTo = useCallback((element: HTMLElement | null) => {
    element?.scrollIntoView?.({ block: 'center' });
  }, []);

  return (
    <Sheet open onOpenChange={onOpenChange}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-md">
        {dialog}
        <div className="flex items-center gap-4 border-b border-border/60 p-5 pr-12">
          <DownloadCover row={rows[0]} className="h-24 w-16 shrink-0" />
          <div className="min-w-0">
            <SheetTitle className="line-clamp-2 leading-snug">{rows[0].title}</SheetTitle>
            <SheetDescription className="mt-1">{summary}</SheetDescription>
          </div>
        </div>
        <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
          {rows.map((row) => {
            const fraction = downloadFraction(row);
            return (
              <li
                key={row.id}
                ref={row.id === opensAt ? scrollTo : undefined}
                className="flex items-center gap-1 rounded-lg pr-1 hover:bg-accent/50"
              >
                <Link
                  href={downloadHref(row)}
                  aria-label={`${row.chapters}, ${downloadPlace(row)}`}
                  className="flex min-h-12 min-w-0 flex-1 items-center gap-3 px-3 py-2"
                >
                  <span className="min-w-0 flex-1">
                    <span
                      className={cn(
                        'block truncate text-sm',
                        row.isRead ? 'text-muted-foreground' : 'font-medium text-foreground',
                      )}
                    >
                      {row.chapters}
                    </span>
                    {fraction > 0 && (
                      <span className="mt-1.5 block h-1 w-24 overflow-hidden rounded-full bg-muted">
                        <span
                          className="block h-full bg-primary"
                          style={{ width: `${fraction * 100}%` }}
                        />
                      </span>
                    )}
                  </span>
                  <span className="flex shrink-0 items-center gap-1 text-xs tabular-nums text-muted-foreground">
                    {row.isRead && <Check className="h-3.5 w-3.5" aria-hidden />}
                    {downloadPlace(row)}
                  </span>
                </Link>
                <OpenFolderButton
                  path={row.folderPath}
                  label={`Show folder of ${row.chapters}`}
                  className="grid h-8 w-8 place-items-center rounded-lg text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-40 pointer-coarse:size-11"
                />
                {meta.progressMode === 'pages' && (
                  <IconButton
                    plain
                    label={`Export ${row.chapters} as CBZ`}
                    onClick={() => void exportChapterCbz(row)}
                  >
                    <FileArchive className="h-3.5 w-3.5" />
                  </IconButton>
                )}
                <IconButton
                  plain
                  label={`Delete ${row.chapters}`}
                  onClick={() => removeDownload(row, onChange)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </IconButton>
              </li>
            );
          })}
        </ul>
        {rows.length > 1 && (
          <div className="border-t border-border/60 p-3">
            <button
              type="button"
              onClick={() => void removeSeriesDownloads(rows, confirm, onChange)}
              className="flex h-10 w-full items-center justify-center gap-2 rounded-lg text-sm font-medium text-destructive transition hover:bg-destructive/10 pointer-coarse:h-11"
            >
              <Trash2 className="h-4 w-4" /> Remove all {rows.length} {meta.units.toLowerCase()}
            </button>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

/** One title on the shelf: its cover, how much of it is here, and the way back in. */
function ShelfTitle({ rows, onChange }: { rows: DownloadRow[]; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const { mangaId, title } = rows[0];
  const meta = metaOf(rows[0]);
  const units = meta.units.toLowerCase();
  const next = nextDownload(rows);
  const fraction = downloadFraction(next.row);
  const left = rows.filter((row) => !row.isRead).length;
  const summary = `${rows.length} ${rows.length === 1 ? meta.unit.toLowerCase() : units}, ${
    left === 0 ? `all ${meta.pastVerb.toLowerCase()}` : `${left} ${meta.unreadLabel.toLowerCase()}`
  }`;

  return (
    <li className="flex min-w-0 flex-col">
      {/* The title below is the same link; one stop for the keyboard is enough. */}
      <Link
        href={meta.detailHref(mangaId)}
        tabIndex={-1}
        aria-hidden
        className="relative block overflow-hidden rounded-xl"
      >
        <DownloadCover
          row={rows[0]}
          className={cn('aspect-[2/3] w-full', left === 0 && 'opacity-60')}
        />
        {fraction > 0 && (
          <span className="absolute inset-x-0 bottom-0 h-1 bg-black/50">
            <span className="block h-full bg-primary" style={{ width: `${fraction * 100}%` }} />
          </span>
        )}
      </Link>
      <Link
        href={meta.detailHref(mangaId)}
        className="mt-3 line-clamp-2 text-sm font-semibold leading-snug text-foreground hover:text-primary"
      >
        {title}
      </Link>
      <p className="mt-1 text-xs text-muted-foreground">{summary}</p>
      <div className="mt-auto flex items-center gap-1.5 pt-3">
        <Link
          href={downloadHref(next.row)}
          className={cn(
            'flex h-9 min-w-0 flex-1 items-center justify-center truncate rounded-lg px-2 text-xs font-semibold transition pointer-coarse:h-11',
            left === 0
              ? 'bg-muted text-muted-foreground hover:text-foreground'
              : 'bg-primary/15 text-primary hover:bg-primary/25',
          )}
        >
          {next.label}
        </Link>
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-haspopup="dialog"
          aria-label={`All downloaded ${units} of ${title}`}
          title={`All downloaded ${units}`}
          className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground transition hover:text-foreground pointer-coarse:size-11"
        >
          <ListTree className="h-4 w-4" />
        </button>
      </div>
      {open && (
        <ChaptersSheet rows={rows} summary={summary} onOpenChange={setOpen} onChange={onChange} />
      )}
    </li>
  );
}

export function CompletedDownloadsList({
  rows,
  onChange,
}: {
  rows: DownloadRow[];
  onChange: () => void;
}) {
  const byManga = new Map<string, DownloadRow[]>();
  for (const row of rows) byManga.set(row.mangaId, [...(byManga.get(row.mangaId) ?? []), row]);
  if (byManga.size === 0) return null;

  return (
    <PageSection title="Ready offline">
      <ul className="grid grid-cols-2 gap-x-4 gap-y-8 sm:grid-cols-[repeat(auto-fill,minmax(10.5rem,1fr))] sm:gap-x-6">
        {[...byManga].map(([mangaId, titleRows]) => (
          <ShelfTitle
            key={mangaId}
            rows={titleRows.sort((a, b) => a.chapterNumber - b.chapterNumber)}
            onChange={onChange}
          />
        ))}
      </ul>
    </PageSection>
  );
}
