'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { CONTENT_KIND_VALUES, type ContentKind } from '@projekt-manga/types';
import { KIND_META, kindOf } from '@/lib/content-kinds';
import { SegmentedTabs, type SegmentedTabOption } from '@/components/media';
import { EmptyState, PageHeader, PageShell } from '@/components/page-shell';
import { SelectMenu } from '@/components/ui/select-menu';
import { MangaCard } from '@/components/manga-card';
import { MangaGrid } from '@/components/manga-grid';
import { useMangaLibrary, useLibraryState } from '@/lib/library-store';
import { MangaGridSkeleton } from '@/components/skeletons';
import { LoadError } from '@/components/load-error';
import { Bookmark } from 'lucide-react';

type KindFilter = 'all' | ContentKind;

const sorts = [
  { value: 'recent', label: 'Recently added' },
  { value: 'title', label: 'Title A–Z' },
  { value: 'rating', label: 'Rating' },
] as const;

export function BookmarksPageClient() {
  const {
    manga: library,
    loading: libraryLoading,
    error: libraryError,
    refresh: refreshLibrary,
  } = useMangaLibrary();
  const {
    bookmarks,
    loading: stateLoading,
    error: stateError,
    refresh: refreshState,
  } = useLibraryState();
  const loading = libraryLoading || stateLoading;
  // Bookmarks are the library joined with its saved state, so either failing leaves
  // nothing to show — and must not read as "nothing bookmarked".
  const loadError = libraryError ?? stateError;
  const retry = () => Promise.all([libraryError && refreshLibrary(), stateError && refreshState()]);
  const [sort, setSort] = useState<(typeof sorts)[number]['value']>('recent');
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');

  const libraryById = useMemo(
    () => new Map(library.map((item) => [item.id, item] as const)),
    [library],
  );

  const allBookmarked = useMemo(() => {
    // Bookmark order is most-recently-toggled-on last; reverse for "recently added" first.
    const list = bookmarks
      .map((id) => libraryById.get(id))
      .filter((m): m is NonNullable<typeof m> => Boolean(m));
    if (sort === 'title') return [...list].sort((a, b) => a.title.localeCompare(b.title));
    if (sort === 'rating') return [...list].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0));
    return [...list].reverse();
  }, [bookmarks, libraryById, sort]);

  const presentKinds = useMemo(
    () => CONTENT_KIND_VALUES.filter((k) => allBookmarked.some((item) => kindOf(item) === k)),
    [allBookmarked],
  );
  const showKindTabs = presentKinds.length > 1;
  const effectiveKind: KindFilter =
    showKindTabs && (kindFilter === 'all' || presentKinds.includes(kindFilter))
      ? kindFilter
      : 'all';

  const kindTabs = useMemo<SegmentedTabOption<KindFilter>[]>(
    () => [
      { value: 'all', label: 'All', count: allBookmarked.length },
      ...presentKinds.map((k) => ({
        value: k,
        label: KIND_META[k].label,
        icon: KIND_META[k].icon,
        count: allBookmarked.filter((item) => kindOf(item) === k).length,
      })),
    ],
    [allBookmarked, presentKinds],
  );

  const manga = useMemo(
    () =>
      effectiveKind === 'all'
        ? allBookmarked
        : allBookmarked.filter((item) => kindOf(item) === effectiveKind),
    [allBookmarked, effectiveKind],
  );

  return (
    <PageShell>
      <PageHeader
        title="Bookmarks"
        description={
          <>
            <span className="text-foreground">{manga.length}</span>{' '}
            {manga.length === 1 ? 'title' : 'titles'} bookmarked
          </>
        }
        actions={
          manga.length > 0 && (
            <SelectMenu
              label="Sort bookmarks"
              value={sort}
              options={sorts}
              onChange={(value) => setSort(value as typeof sort)}
            />
          )
        }
      />

      {showKindTabs && (
        <div className="mt-6">
          <SegmentedTabs
            label="Filter bookmarks by media type"
            options={kindTabs}
            value={effectiveKind}
            onChange={setKindFilter}
            size="sm"
          />
        </div>
      )}

      {loading && allBookmarked.length === 0 ? (
        <div className="mt-10">
          <MangaGridSkeleton count={6} />
        </div>
      ) : loadError && allBookmarked.length === 0 ? (
        <div className="mt-12">
          <LoadError error={loadError} onRetry={retry}>
            Your bookmarks didn&apos;t load.
          </LoadError>
        </div>
      ) : manga.length === 0 ? (
        <div className="mt-10">
          <EmptyState icon={Bookmark}>
            Nothing bookmarked yet — tap the bookmark icon on any title to save it here.
            <Link href="/discover" className="mt-3 block text-xs text-primary hover:opacity-80">
              Browse sources
            </Link>
          </EmptyState>
        </div>
      ) : (
        <MangaGrid className="mt-10">
          {manga.map((m) => (
            <MangaCard key={m.id} manga={m} />
          ))}
        </MangaGrid>
      )}
    </PageShell>
  );
}
