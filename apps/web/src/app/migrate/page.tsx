import type { Metadata } from 'next';
import { BulkMigration } from '@/components/migrate/bulk-migration';
import { KIND_META, toContentKind } from '@/lib/content-kinds';
import { BackLink, PageHeader, PageShell } from '@/components/page-shell';

export const metadata: Metadata = {
  title: 'Migrate a source — Projekt Manga',
  robots: { index: false },
};

export default async function BulkMigrationPage({
  searchParams,
}: {
  searchParams: Promise<{ source?: string | string[]; kind?: string | string[] }>;
}) {
  const { source, kind: rawKind } = await searchParams;
  const kind = toContentKind(rawKind);
  const label = KIND_META[kind].label.toLowerCase();
  return (
    // PageShell is a <div>: the app layout already provides the page's single <main>.
    <PageShell>
      <div className="mx-auto w-full max-w-5xl">
        <PageHeader
          back={
            <BackLink href={kind === 'manga' ? '/' : `/?kind=${kind}`}>Back to library</BackLink>
          }
          title="Migrate a source"
          description={`Move every ${label} title from one source to others and keep what you choose.`}
        />
        <div className="mt-6">
          <BulkMigration
            key={kind}
            kind={kind}
            initialSource={typeof source === 'string' ? source : undefined}
          />
        </div>
      </div>
    </PageShell>
  );
}
