'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { Cover } from '@/components/cover';
import { MangaDetailBackLink } from '@/components/manga-detail/back-link';
import { DETAIL_FRAME, DETAIL_FRAME_X, DETAIL_GRID } from '@/components/manga-detail/detail-frame';
import {
  PanelsTitleSkeleton,
  TitlePageSkeleton,
  useTitlePanels,
} from '@/components/layout-skeletons';
import { ChapterListSkeleton } from '@/components/skeletons';
import { Skeleton } from '@/components/ui/skeleton';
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
  const panels = useTitlePanels();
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
  if (panels) {
    return (
      <PanelsTitleSkeleton
        title={seed.title}
        status={<LoadingStatus />}
        cover={
          <div className="relative aspect-[2/3] w-full overflow-hidden rounded-xl bg-muted">
            <Cover
              sourceId={sourceId}
              src={seed.thumbnailUrl}
              alt={seed.title}
              rounded="rounded-xl"
              className="absolute inset-0 h-full w-full"
            />
          </div>
        }
      />
    );
  }

  return (
    <div className="relative" aria-busy="true">
      <div className={DETAIL_FRAME}>
        <MangaDetailBackLink fallbackHref="/discover" fallbackLabel="Discover" />
        {/* The same grid as MangaDetailLayout, so nothing moves when the details arrive. */}
        <div className={DETAIL_GRID}>
          <div className="md:row-span-2">
            <div className="relative aspect-[2/3] w-full overflow-hidden rounded-xl border border-border/50 bg-muted shadow-md dark:shadow-lg">
              <Cover
                sourceId={sourceId}
                src={seed.thumbnailUrl}
                alt={seed.title}
                rounded="rounded-xl"
                className="absolute inset-0 h-full w-full"
              />
            </div>
          </div>

          <div className="min-w-0">
            <Skeleton className="h-3 w-20" />
            <h1 className="mt-2 text-display text-2xl leading-[1.05] text-foreground sm:text-4xl md:text-5xl md:leading-[1.02]">
              {seed.title}
            </h1>
            <Skeleton className="mt-3 h-4 w-1/2" />
          </div>

          <div className="col-span-2 min-w-0 space-y-3 md:col-span-1 md:col-start-2">
            <LoadingStatus />
            <div className="flex flex-wrap gap-1.5">
              {Array.from({ length: 5 }, (_, i) => (
                <Skeleton key={i} className="h-5 w-16 rounded-full" />
              ))}
            </div>
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-5/6" />
            <div className="flex flex-wrap items-center gap-2 pt-3">
              <Skeleton className="h-10 w-36 rounded-full" />
              <Skeleton className="h-10 w-10 rounded-full" />
              <Skeleton className="h-10 w-10 rounded-full" />
            </div>
          </div>
        </div>
        <ChapterListSkeleton />
      </div>
    </div>
  );
}
