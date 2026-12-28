import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getRequestManga } from '@/lib/server-manga';
import { metaOf, titleHref } from '@/lib/content-kinds';
import { SourceMigration } from '@/components/manga-detail/source-switch';
import { BackLink, PageHeader, PageShell } from '@/components/page-shell';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const manga = await getRequestManga(id);
  if (!manga) return { title: 'Not found', robots: { index: false } };
  return { title: `Migrate ${manga.title} — Projekt Manga`, robots: { index: false } };
}

export default async function MigrationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const manga = await getRequestManga(id);
  if (!manga) notFound();
  return (
    // PageShell is a <div>: the app layout already provides the page's single <main>.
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
