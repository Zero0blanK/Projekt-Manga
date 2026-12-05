import { cache } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { SourceNotInstalled } from '@/components/not-found-page';
import { fetchSourceTitle } from '@/lib/source-title';
import { AnimePreviewClient } from './client';

type PreviewParams = { sourceId: string; key: string };

/** Cached per request: the metadata and the page share one call to the source. */
const fetchPreview = cache(fetchSourceTitle);

export async function generateMetadata({
  params,
}: {
  params: Promise<PreviewParams>;
}): Promise<Metadata> {
  const { sourceId, key } = await params;
  const result = await fetchPreview(decodeURIComponent(sourceId), key);
  if (result.status !== 'found') return { title: 'Not found', robots: { index: false } };
  return {
    title: `${result.details.title} — Projekt Manga`,
    description: result.details.description?.slice(0, 160),
    robots: { index: false },
  };
}

/** An anime from a source, before (or without) it being in the library. */
export default async function AnimePreviewPage({ params }: { params: Promise<PreviewParams> }) {
  const { sourceId, key } = await params;
  const source = decodeURIComponent(sourceId);
  const result = await fetchPreview(source, key);
  if (result.status === 'missing-source') return <SourceNotInstalled />;
  if (result.status === 'missing-title') notFound();
  return <AnimePreviewClient sourceId={source} details={result.details} />;
}
