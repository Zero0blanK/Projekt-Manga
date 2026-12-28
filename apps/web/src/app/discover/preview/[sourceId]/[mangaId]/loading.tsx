import { Suspense } from 'react';
import { SourcePreviewShell } from '@/components/discover/source-preview-shell';
import { TitlePageSkeleton } from '@/components/layout-skeletons';

/** Shown while the preview page's own server-side fetch (getSourceMangaDetails, a live
 * scrape) is in flight — this can take noticeably longer than a database read. Opened from
 * a source card, it already shows that card's title and cover; the rest streams in.
 *
 * The shell is a client component, so its code has to download before it can show. On a
 * slow connection that left the page blank for a moment, so until then this shows the
 * server-rendered skeleton, which needs no code of its own. */
export default function Loading() {
  return (
    <Suspense fallback={<TitlePageSkeleton />}>
      <SourcePreviewShell />
    </Suspense>
  );
}
