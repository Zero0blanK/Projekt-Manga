import type { Metadata } from 'next';
import { LibraryPageClient } from '../client';

export const metadata: Metadata = {
  title: 'Anime — Projekt Manga',
  description: 'The anime in your library.',
};

export default function AnimeLibraryPage() {
  return <LibraryPageClient kind="anime" />;
}
