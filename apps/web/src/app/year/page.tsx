import type { Metadata } from 'next';
import { isContentKind } from '@projekt-manga/types';
import { KIND_META } from '@/lib/content-kinds';
import { YearInMangaClient } from './client';

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<{ kind?: string }>;
}): Promise<Metadata> {
  const raw = (await searchParams).kind;
  const meta = KIND_META[isContentKind(raw) ? raw : 'manga'];
  return {
    title: `${meta.yearTitle} — Projekt Manga`,
    description: `What you ${meta.pastVerb.toLowerCase()} this year, from your own history.`,
    robots: { index: false },
  };
}

export default function YearInMangaPage() {
  return <YearInMangaClient />;
}
