import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { getRequestManga } from '@/lib/server-manga';
import { kindOf, KIND_META } from '@/lib/content-kinds';
import type { ContentKind } from '@projekt-manga/types';
import { MangaDetailLayout } from './detail-layout';
import { MangaActionBar } from './action-bar';
import { EditMangaDialog } from './edit-manga-dialog';
import { ChapterList } from './chapter-list';
import { LinkedSources } from './linked-sources';
import { SimilarTitles } from './similar-titles';

/** A library title's page metadata, for `/manga/[id]` and `/anime/[id]` alike. */
export async function titleDetailMetadata(id: string): Promise<Metadata> {
  const manga = await getRequestManga(id);
  if (!manga) return { title: 'Not found', robots: { index: false } };
  return {
    title: `${manga.title} — Projekt Manga`,
    description: manga.synopsis,
    openGraph: {
      title: `${manga.title} — Projekt Manga`,
      description: manga.synopsis,
    },
  };
}

/**
 * A library title's page. Each kind has its own address (`KIND_META[kind].detailHref`);
 * a title opened under another kind's (a link that only knew its id) moves to its own.
 */
export async function TitleDetailPage({ id, route }: { id: string; route: ContentKind }) {
  const manga = await getRequestManga(id);
  if (!manga) notFound();
  const kind = kindOf(manga);
  if (kind !== route) redirect(KIND_META[kind].detailHref(manga.id));

  return (
    <MangaDetailLayout
      manga={manga}
      backHref={kind === 'manga' ? '/' : `/?kind=${kind}`}
      backLabel="library"
      actions={
        <>
          <MangaActionBar manga={manga} />
          <EditMangaDialog manga={manga} />
        </>
      }
    >
      <LinkedSources manga={manga} />
      <ChapterList manga={manga} />
      <SimilarTitles manga={manga} />
    </MangaDetailLayout>
  );
}
