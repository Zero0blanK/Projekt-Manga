'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { Cover } from '@/components/cover';
import { AnimeBackdrop } from '@/components/media';
import { PanelsTitleSkeleton } from '@/components/layout-skeletons';
import { sourcePreviewSeed } from '@/lib/source-preview-seed';
import { decodeSourceRouteId } from '@/lib/source-route-id';

const SLOW_DETAILS_MS = 8_000;

export default function Loading() {
  const params = useParams<{ sourceId: string; key: string }>();
  const sourceId = params?.sourceId ? decodeSourceRouteId(params.sourceId) : '';
  const key = params?.key ? decodeSourceRouteId(params.key) : '';
  const seed =
    sourceId && key
      ? (sourcePreviewSeed(sourceId, key) ??
        (params?.key && params.key !== key ? sourcePreviewSeed(sourceId, params.key) : null))
      : null;

  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), SLOW_DETAILS_MS);
    return () => window.clearTimeout(timer);
  }, []);

  const status = (
    <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
      {slow
        ? 'Still loading. The source or your connection is slow…'
        : 'Loading anime details from the source…'}
    </p>
  );

  return (
    <div className="relative">
      {seed && <AnimeBackdrop coverUrl={seed.thumbnailUrl} sourceId={sourceId} />}
      <PanelsTitleSkeleton
        title={seed?.title}
        status={status}
        cover={
          seed ? (
            <div className="relative aspect-[2/3] w-full overflow-hidden rounded-xl border border-border/50 bg-muted shadow-md dark:shadow-lg">
              <Cover
                src={seed.thumbnailUrl}
                alt={seed.title}
                sourceId={sourceId}
                className="h-full w-full"
                rounded="rounded-xl"
                priority
              />
            </div>
          ) : undefined
        }
      />
    </div>
  );
}
