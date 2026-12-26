'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { Cover } from '@/components/cover';
import { AnimeBackdrop } from '@/components/media';
import { DETAIL_FRAME_X } from '@/components/manga-detail/detail-frame';
import { PanelsTitleSkeleton, TitlePageSkeleton } from '@/components/layout-skeletons';
import { sourcePreviewSeed } from '@/lib/source-preview-seed';
import { decodeSourceRouteId } from '@/lib/source-route-id';

/** After this long, the page says the source or connection is slow, so a long wait doesn't
 * look like a hang. */
export const SLOW_DETAILS_MS = 8000;

export function LoadingStatus() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), SLOW_DETAILS_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
      {slow
        ? 'Still loading. The source or your connection is slow; this can take up to a minute.'
        : 'Loading details from the source…'}
    </p>
  );
}

/**
 * The source title page while its details are still being read from the source.
 *
 * Opened from a source card, the title and cover that card showed appear at once, in the
 * places the finished page puts them, with placeholders only for what the source has yet
 * to send (credits, genres, synopsis, actions, chapters). Without a card to go on (a
 * reload, a link), it is the plain skeleton.
 */
export function SourcePreviewShell() {
  const params = useParams<{ sourceId: string; mangaId: string }>();
  // Route params arrive decoded apart from path delimiters (lib/source-route-id.ts).
  const sourceId = params?.sourceId ? decodeSourceRouteId(params.sourceId) : '';
  const mangaId = params?.mangaId ? decodeSourceRouteId(params.mangaId) : '';
  const seed = sourceId && mangaId ? sourcePreviewSeed(sourceId, mangaId) : null;
  if (!seed) {
    return (
      <>
        <div className={`${DETAIL_FRAME_X} pt-4`}>
          <LoadingStatus />
        </div>
        <TitlePageSkeleton />
      </>
    );
  }
  return (
    <div className="relative">
      <AnimeBackdrop coverUrl={seed.thumbnailUrl} sourceId={sourceId} />
      <PanelsTitleSkeleton
        title={seed.title}
        status={<LoadingStatus />}
        cover={
          <div className="relative aspect-[2/3] w-full overflow-hidden rounded-xl border border-border/50 bg-muted shadow-md dark:shadow-lg">
            <Cover
              sourceId={sourceId}
              src={seed.thumbnailUrl}
              alt={seed.title}
              rounded="rounded-xl"
              className="h-full w-full"
              priority
            />
          </div>
        }
      />
    </div>
  );
}
