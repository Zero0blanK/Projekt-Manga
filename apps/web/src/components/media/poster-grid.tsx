'use client';

import { Children, useEffect, useRef, useState, type ReactNode } from 'react';
import { useSetting } from '@/lib/app-store';
import { cn } from '@/lib/utils';

const GRID_CLASSES: Record<string, string> = {
  Small: 'grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-7 xl:grid-cols-8',
  Medium: 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6',
  Large: 'grid-cols-2 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-4',
};

const GAP_CLASSES: Record<string, string> = {
  Small: 'gap-x-3 gap-y-5',
  Medium: 'gap-x-4 gap-y-6',
  Large: 'gap-x-6 gap-y-8',
};

const PROGRESSIVE_THRESHOLD = 120;
const CHUNK = 60;

/**
 * Shared poster grid for Discover and Library across every media kind.
 * Defaults to the standard 2→6 column responsive poster grid; callers that honour
 * Settings › Appearance › Library grid size pass `respectGridSize`.
 */
export function PosterGrid({
  children,
  className,
  as = 'ul',
  respectGridSize = false,
  revealAtLeast = 0,
}: {
  children: ReactNode;
  className?: string;
  as?: 'ul' | 'div';
  respectGridSize?: boolean;
  revealAtLeast?: number;
}) {
  const size = useSetting('gridSize', 'Medium') as string;
  const columns = respectGridSize
    ? (GRID_CLASSES[size] ?? GRID_CLASSES.Medium)
    : GRID_CLASSES.Medium;
  const gap = respectGridSize ? (GAP_CLASSES[size] ?? GAP_CLASSES.Medium) : GAP_CLASSES.Medium;

  const items = Children.toArray(children);
  const progressive = items.length > PROGRESSIVE_THRESHOLD;
  const [revealed, setRevealed] = useState(
    progressive ? Math.max(CHUNK, revealAtLeast) : items.length,
  );
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const previousLength = useRef(items.length);
  useEffect(() => {
    const grew = items.length >= previousLength.current;
    previousLength.current = items.length;
    if (items.length <= PROGRESSIVE_THRESHOLD) setRevealed(items.length);
    else if (!grew) setRevealed(Math.max(CHUNK, revealAtLeast));
    else setRevealed((current) => Math.max(current, CHUNK, revealAtLeast));
  }, [items.length, revealAtLeast]);

  useEffect(() => {
    if (!progressive || revealed >= items.length) return;
    const sentinel = sentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setRevealed((current) => Math.min(current + CHUNK, items.length));
        }
      },
      { rootMargin: '600px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [progressive, revealed, items.length]);

  const Container = as;
  const visible = progressive ? items.slice(0, revealed) : items;

  return (
    <>
      <Container className={cn('grid', columns, gap, className)}>{visible}</Container>
      {progressive && revealed < items.length && <div ref={sentinelRef} aria-hidden="true" />}
    </>
  );
}

/** Matching skeleton placeholders for `PosterGrid`. */
export function PosterGridSkeleton({
  count = 18,
  className,
  respectGridSize = false,
}: {
  count?: number;
  className?: string;
  respectGridSize?: boolean;
}) {
  return (
    <PosterGrid className={className} respectGridSize={respectGridSize}>
      {Array.from({ length: count }, (_, index) => (
        <li key={index} aria-hidden className="space-y-2">
          <div className="relative aspect-[2/3] overflow-hidden rounded-xl border border-border/40 bg-surface/65">
            <span className="absolute left-2 top-2 h-2.5 w-2.5 border-l border-t border-foreground/15" />
            <span className="absolute bottom-2 right-2 h-2.5 w-2.5 border-b border-r border-foreground/15" />
            <span className="pm-cover-gloss absolute inset-y-0 left-0 w-1/2" />
          </div>
          <div className="h-3 w-3/4 animate-pulse rounded bg-muted" />
        </li>
      ))}
    </PosterGrid>
  );
}
