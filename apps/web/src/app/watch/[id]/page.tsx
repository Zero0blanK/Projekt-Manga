import type { Metadata } from 'next';
import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { getRequestManga, getRequestMangaWithChapters } from '@/lib/server-manga';
import { WatchPageClient } from './client';
import { WatchPageSkeleton } from '@/components/layout-skeletons';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const manga = await getRequestManga(id);
  if (!manga) return { title: 'Not found', robots: { index: false } };
  return {
    title: `Watching ${manga.title} — Projekt Manga`,
    description: `Watching ${manga.title}`,
    robots: { index: false },
  };
}

export default async function WatchPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const data = await getRequestMangaWithChapters(id);
  if (!data) notFound();

  // useSearchParams() bails out of static rendering, so it needs a boundary above it.
  return (
    <Suspense fallback={<WatchPageSkeleton />}>
      <WatchPageClient manga={data.manga} initialChapters={data.chapters} />
    </Suspense>
  );
}
