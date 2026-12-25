'use client';

import { useSources } from '@/lib/library-store';
import { formatSourceLabel } from '@/lib/source-label';

/** A source's name as installed ("MangaGeko"), or a clear fallback when not installed. */
export function SourceName({ sourceId }: { sourceId: string }) {
  const { sources, loading } = useSources();
  return <>{formatSourceLabel(sourceId, sources, { loading })}</>;
}
