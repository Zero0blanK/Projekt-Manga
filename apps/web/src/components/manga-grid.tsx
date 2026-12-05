'use client';

import type { ReactNode } from 'react';
import { PosterGrid } from '@/components/media';

/**
 * The cover grid shared by the library, bookmarks, recents, and the Discover browsers,
 * delegating to `PosterGrid` with the user's Library grid-size preference enabled.
 */
export function MangaGrid({
  children,
  className = '',
  revealAtLeast = 0,
}: {
  children: ReactNode;
  className?: string;
  /** Mount at least this many covers straight away. A page restoring a scroll position
   * passes the number of cards the reader had already scrolled past, so the page is tall
   * enough to scroll back to where they were. */
  revealAtLeast?: number;
}) {
  return (
    <PosterGrid as="div" respectGridSize revealAtLeast={revealAtLeast} className={className}>
      {children}
    </PosterGrid>
  );
}
