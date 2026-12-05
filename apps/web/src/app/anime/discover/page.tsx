import type { Metadata } from 'next';
import { Suspense } from 'react';
import { AnimeDiscoverClient } from './client';

export const metadata: Metadata = {
  title: 'Discover anime — Projekt Manga',
  description: 'Browse and search the anime sources you have installed.',
};

export default function AnimeDiscoverPage() {
  // useSearchParams() bails out of static rendering, so it needs a boundary above it.
  return (
    <Suspense fallback={null}>
      <AnimeDiscoverClient />
    </Suspense>
  );
}
