'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { Cover } from '@/components/cover';
import { PanelsTitleSkeleton, useTitlePanels } from '@/components/layout-skeletons';
import { MangaDetailBackLink } from '@/components/manga-detail/back-link';
import { Skeleton } from '@/components/ui/skeleton';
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
  const panels = useTitlePanels();

  const status = (
    <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
      {slow
        ? 'Still loading. The source or your connection is slow…'
        : 'Loading anime details from the source…'}
    </p>
  );

  // The Panels title page has its own shape; match it so nothing jumps when details land.
  if (panels) {
    return (
      <PanelsTitleSkeleton
        title={seed?.title}
        status={status}
        cover={
          seed ? (
            <Cover
              src={seed.thumbnailUrl}
              alt={seed.title}
              sourceId={sourceId}
              className="aspect-[2/3] w-full"
              rounded="rounded-xl"
              priority
            />
          ) : undefined
        }
      />
    );
  }

  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-6" aria-busy="true">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <MangaDetailBackLink fallbackHref="/discover?kind=anime" fallbackLabel="Discover" />
        {status}
      </div>

      <section className="relative isolate overflow-hidden rounded-3xl border border-border/50 bg-card/35">
        {seed?.thumbnailUrl && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10">
            {/* eslint-disable-next-line @next/next/no-img-element -- decorative ambient loading backdrop */}
            <img
              src={seed.thumbnailUrl}
              alt=""
              className="h-full w-full scale-125 object-cover opacity-30 blur-3xl saturate-150"
            />
            <div className="absolute inset-0 bg-gradient-to-b from-background/25 via-background/75 to-background" />
          </div>
        )}

        <div className="grid gap-6 p-5 md:grid-cols-[13.5rem_minmax(0,1fr)] md:gap-8 md:p-8 lg:grid-cols-[15.5rem_minmax(0,1fr)] lg:gap-10">
          <div className="mx-auto w-40 shrink-0 md:mx-0 md:w-full">
            {seed ? (
              <Cover
                src={seed.thumbnailUrl}
                alt={seed.title}
                sourceId={sourceId}
                className="aspect-[2/3] w-full shadow-2xl ring-1 ring-white/15"
                rounded="rounded-2xl"
                priority
              />
            ) : (
              <Skeleton className="aspect-[2/3] w-full rounded-2xl" />
            )}
          </div>

          <div className="min-w-0 space-y-4">
            <div className="space-y-2.5">
              <Skeleton className="h-5 w-24 rounded-full" />
              {seed ? (
                <h1 className="text-display text-3xl leading-[1.06] text-foreground sm:text-4xl lg:text-[2.6rem]">
                  {seed.title}
                </h1>
              ) : (
                <Skeleton className="h-10 w-3/4" />
              )}
              <div className="flex flex-wrap gap-2 pt-1">
                <Skeleton className="h-6 w-16 rounded-full" />
                <Skeleton className="h-6 w-20 rounded-full" />
                <Skeleton className="h-6 w-24 rounded-full" />
                <Skeleton className="h-6 w-20 rounded-full" />
              </div>
              <div className="flex flex-wrap gap-1.5 pt-1">
                {Array.from({ length: 5 }, (_, i) => (
                  <Skeleton key={i} className="h-5 w-16 rounded-full" />
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Skeleton className="h-10 w-40 rounded-full" />
              <Skeleton className="h-10 w-36 rounded-full" />
            </div>

            <div className="space-y-2 pt-1">
              <Skeleton className="h-3.5 w-full max-w-2xl" />
              <Skeleton className="h-3.5 w-11/12 max-w-2xl" />
              <Skeleton className="h-3.5 w-3/4 max-w-xl" />
            </div>
          </div>
        </div>
      </section>

      <section className="mt-10">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-baseline gap-3">
            <Skeleton className="h-7 w-28" />
            <Skeleton className="h-4 w-16" />
          </div>
          <div className="flex items-center gap-2">
            <Skeleton className="h-9 w-28 rounded-full" />
            <Skeleton className="h-9 w-16 rounded-full" />
          </div>
        </div>

        <ol className="mt-4 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 12 }, (_, i) => (
            <li
              key={i}
              className="flex items-center gap-3 rounded-2xl border border-border/50 bg-card/40 p-2.5"
            >
              <Skeleton className="h-12 w-12 shrink-0 rounded-xl" />
              <div className="min-w-0 flex-1 space-y-2">
                <Skeleton className="h-3.5 w-2/3" />
                <Skeleton className="h-3 w-1/2" />
              </div>
            </li>
          ))}
        </ol>
      </section>
    </main>
  );
}
