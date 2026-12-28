import { BackLink, PageHeader, PageShell } from '@/components/page-shell';
import { MangaDetailLayout } from '@/components/manga-detail/detail-layout';
import { MangaActionBar } from '@/components/manga-detail/action-bar';
import { EditMangaDialog } from '@/components/manga-detail/edit-manga-dialog';
import { ChapterList } from '@/components/manga-detail/chapter-list';
import { LinkedSources } from '@/components/manga-detail/linked-sources';
import { SimilarTitles } from '@/components/manga-detail/similar-titles';
import { SourceMigration } from '@/components/manga-detail/source-switch';
import { kindOf, metaOf, titleHref } from '@/lib/content-kinds';
import type { Manga } from '@/lib/manga-data';

export function LibraryTitleContent({ manga }: { manga: Manga }) {
  const kind = kindOf(manga);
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

export function LibraryMigrationContent({ manga }: { manga: Manga }) {
  return (
    <PageShell>
      <div className="mx-auto w-full max-w-5xl">
        <PageHeader
          back={<BackLink href={titleHref(manga)}>Back to {manga.title}</BackLink>}
          title={`Migrate ${metaOf(manga).label.toLowerCase()}`}
          description="Move this title to another source and keep what you choose."
        />
        <div className="mt-6">
          <SourceMigration manga={manga} />
        </div>
      </div>
    </PageShell>
  );
}
