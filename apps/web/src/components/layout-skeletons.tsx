'use client';

import type { ReactNode } from 'react';
import { DETAIL_FRAME } from '@/components/manga-detail/detail-frame';
import { ChapterListSkeleton } from '@/components/skeletons';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

/* Loading placeholders matching the Panels title and watch layouts. */

const CARD = 'rounded-2xl border border-border/50 bg-card/60';

/** The Panels title page: cover and side cards on the left, title card and list beside. */
export function PanelsTitleSkeleton({
  cover,
  title,
  status,
}: {
  /** The cover, when a source card already showed it. */
  cover?: ReactNode;
  /** The title, likewise. */
  title?: string;
  /** A line saying what's loading. */
  status?: ReactNode;
}) {
  return (
    <div className={DETAIL_FRAME} aria-busy="true">
      <Skeleton className="h-7 w-24 rounded-full" />
      <div className="mt-6 grid items-start gap-6 md:grid-cols-[260px_minmax(0,1fr)] lg:grid-cols-[320px_minmax(0,1fr)] lg:gap-8">
        <aside className="w-full space-y-3 max-md:contents">
          <div
            className={cn(CARD, 'mx-auto w-full max-w-[14rem] p-2 max-md:order-1 md:max-w-none')}
          >
            {cover ?? <Skeleton className="aspect-2/3 w-full rounded-xl" />}
          </div>
          <div className="grid grid-cols-3 gap-2 max-md:order-3">
            {Array.from({ length: 3 }, (_, i) => (
              <Skeleton key={i} className="h-14 rounded-xl" />
            ))}
          </div>
          <div className="space-y-3 max-md:order-4">
            {[6, 3].map((rows, card) => (
              <div key={card} className={cn(CARD, 'space-y-2.5 p-4')}>
                <Skeleton className="h-3 w-20" />
                {Array.from({ length: rows }, (_, i) => (
                  <Skeleton key={i} className="h-3.5 w-full" />
                ))}
              </div>
            ))}
          </div>
        </aside>

        <div className="min-w-0 space-y-6 max-md:contents">
          <section className={cn(CARD, 'overflow-hidden max-md:order-2')}>
            <div className="space-y-3 p-5 sm:p-6">
              {title ? (
                <h1 className="text-display text-2xl leading-[1.05] text-foreground sm:text-4xl">
                  {title}
                </h1>
              ) : (
                <Skeleton className="h-9 w-3/4" />
              )}
              {status}
              <Skeleton className="h-4 w-1/3" />
              <div className="flex flex-wrap gap-1.5 pt-1">
                {Array.from({ length: 5 }, (_, i) => (
                  <Skeleton key={i} className="h-5 w-16 rounded-full" />
                ))}
              </div>
              <Skeleton className="h-3.5 w-full" />
              <Skeleton className="h-3.5 w-11/12" />
              <Skeleton className="h-3.5 w-3/4" />
            </div>
            <div className="flex flex-wrap items-center gap-2 border-t border-border/50 bg-background/40 px-5 py-4 sm:px-6">
              <Skeleton className="h-10 w-36 rounded-full" />
              <Skeleton className="h-10 w-10 rounded-full" />
              <Skeleton className="h-10 w-10 rounded-full" />
            </div>
          </section>
          <div className="min-w-0 max-md:order-5">
            <ChapterListSkeleton />
          </div>
        </div>
      </div>
    </div>
  );
}

/** A title page placeholder matching the Panels layout. */
export function TitlePageSkeleton() {
  return <PanelsTitleSkeleton />;
}

/** The watch page placeholder while its title loads, matching the Panels layout. */
export function WatchPageSkeleton() {
  return (
    <main
      aria-busy="true"
      aria-label="Loading"
      className="mx-auto grid w-full max-w-[110rem] grid-cols-1 gap-4 px-4 py-5 lg:grid-cols-[minmax(0,1fr)_24rem] lg:px-6"
    >
      <div className="col-span-full flex items-center gap-3">
        <Skeleton className="h-9 w-9 rounded-full" />
        <Skeleton className="h-4 w-56" />
      </div>
      <section className="flex min-w-0 flex-col gap-4">
        <div className={cn(CARD, 'overflow-hidden')}>
          <div className="aspect-video bg-black/80" />
          <div className="flex items-center gap-2 px-3 py-2.5">
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="h-7 w-7 rounded-lg" />
            ))}
            <Skeleton className="ml-auto h-7 w-32 rounded-lg" />
          </div>
        </div>
        <div className={cn(CARD, 'space-y-2 p-5')}>
          <Skeleton className="h-6 w-1/2" />
          <Skeleton className="h-3.5 w-1/4" />
        </div>
      </section>
      <div className="space-y-4">
        <div className={cn(CARD, 'space-y-2 p-4')}>
          <div className="flex items-center justify-between pb-2">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-7 w-28 rounded-full" />
          </div>
          {Array.from({ length: 8 }, (_, i) => (
            <Skeleton key={i} className="h-12 rounded-xl" />
          ))}
        </div>
      </div>
    </main>
  );
}
