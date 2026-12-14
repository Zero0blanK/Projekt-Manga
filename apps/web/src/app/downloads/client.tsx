'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Download } from 'lucide-react';
import { getDownloadDirectory } from '@projekt-manga/api-client';
import { CONTENT_KIND_VALUES, type ContentKind } from '@projekt-manga/types';
import { KIND_META } from '@/lib/content-kinds';
import { OpenFolderButton } from '@/components/downloads/open-folder-button';

import { useDownloadRows } from '@/components/downloads/row-data';
import { StorageStats } from '@/components/downloads/storage-stats';
import { RestoreDownloads } from '@/components/downloads/restore-downloads';
import { ActiveDownloadsList } from '@/components/downloads/active-downloads-list';
import { CompletedDownloadsList } from '@/components/downloads/completed-downloads-list';
import { SegmentedTabs } from '@/components/media';
import { EmptyState, PageShell, PageHeader, PageBody } from '@/components/page-shell';
import { RowListSkeleton } from '@/components/skeletons';
import { isAborted, reportError } from '@/lib/report-error';

export function DownloadsPageClient() {
  const { active, completed, loading, error, refresh } = useDownloadRows();
  const [kind, setKind] = useState<'all' | ContentKind>('all');
  const rows = [...active, ...completed];
  const kinds = CONTENT_KIND_VALUES.filter((k) => rows.some((row) => row.kind === k));
  const shown = kinds.length > 1 && kind !== 'all' ? kind : null;
  const inKind = (list: typeof rows) => (shown ? list.filter((row) => row.kind === shown) : list);

  // The list is kept between visits, so coming back from a chapter has to ask where it was
  // left. Twice, because the last page is still being saved as the reader closes.
  useEffect(() => {
    refresh();
    const again = setTimeout(refresh, 1500);
    return () => clearTimeout(again);
  }, [refresh]);

  // The library-wide download folder, for a single "where does all this live" action.
  const [rootFolder, setRootFolder] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    getDownloadDirectory(controller.signal)
      .then(({ path }) => setRootFolder(path))
      .catch((error) => {
        if (!isAborted(error)) reportError(error, "Couldn't find the download folder.");
      });
    return () => controller.abort();
  }, []);

  return (
    <PageShell>
      <PageHeader
        title="Downloads"
        description="Chapters and episodes you can open without a connection."
        actions={<OpenFolderButton path={rootFolder} label="Download folder" withText />}
      />

      <PageBody>
        {error && (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-destructive/40 p-4 text-sm text-foreground"
          >
            Downloads could not be refreshed. The list below may be out of date.
            <button type="button" onClick={refresh} className="ml-2 text-primary hover:underline">
              Try again
            </button>
          </div>
        )}
        <div className="grid gap-12 xl:grid-cols-[minmax(0,1fr)_17rem] xl:gap-14">
          <div className="min-w-0">
            {loading && active.length === 0 && completed.length === 0 ? (
              <>
                <RowListSkeleton count={2} thumbnail={false} />
                <RowListSkeleton count={4} />
              </>
            ) : rows.length === 0 ? (
              !error && (
                <EmptyState icon={Download}>
                  Nothing downloaded yet. Open a title and use its download button to keep chapters
                  or episodes here.
                  <Link href="/" className="mt-3 block text-xs text-primary hover:opacity-80">
                    Go to your library
                  </Link>
                </EmptyState>
              )
            ) : (
              <div className="space-y-12">
                {kinds.length > 1 && (
                  <SegmentedTabs<'all' | ContentKind>
                    label="Type"
                    size="sm"
                    value={kind}
                    onChange={setKind}
                    options={[
                      { value: 'all', label: 'Everything', count: rows.length },
                      ...kinds.map((k) => ({
                        value: k,
                        label: KIND_META[k].label,
                        icon: KIND_META[k].icon,
                        count: rows.filter((row) => row.kind === k).length,
                      })),
                    ]}
                  />
                )}
                <ActiveDownloadsList rows={inKind(active)} onChange={refresh} />
                <CompletedDownloadsList rows={inKind(completed)} onChange={refresh} />
              </div>
            )}
          </div>
          {/* Housekeeping stays beside the shelf, or under it where there's no room. */}
          <aside className="space-y-5 xl:sticky xl:top-24 xl:self-start">
            <StorageStats />
            <RestoreDownloads onRestored={refresh} />
            <Link
              href="/settings#downloads"
              className="block text-xs text-muted-foreground hover:text-foreground"
            >
              Set how many downloads run at once in Settings
            </Link>
          </aside>
        </div>
      </PageBody>
    </PageShell>
  );
}
