'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useInfiniteQuery } from '@tanstack/react-query';
import {
  buildImageProxyUrl,
  getSourceMangaPage,
  searchSourceMangaPage,
  type SourceSummary,
} from '@projekt-manga/api-client';
import { Search, X, Clapperboard, RefreshCw, Compass, Puzzle } from 'lucide-react';
import { Cover } from '@/components/cover';
import { AnimeExtensionCatalog } from '@/components/anime/extension-catalog';
import { useMangaLibrary, useSources } from '@/lib/library-store';
import { queryClient } from '@/lib/query-client';
import { cn } from '@/lib/utils';
import { animePreviewHref } from '@/lib/watch';

type Tab = 'popular' | 'latest';
const LAST_SOURCE_KEY = 'anime-discover-source';

/**
 * Discover anime: pick a source, then browse its popular or latest titles or search it.
 * The source, tab and search live in the address, so Back returns to the same list.
 */
export function AnimeDiscoverClient() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { sources, loading: sourcesLoading, error: sourcesError, refresh } = useSources('anime');
  const { manga: library } = useMangaLibrary();

  const remembered = typeof window === 'undefined' ? null : localStorage.getItem(LAST_SOURCE_KEY);
  const requested = params.get('source') ?? remembered;
  const source: SourceSummary | undefined =
    sources.find((item) => item.id === requested) ?? sources[0];
  const query = params.get('q')?.trim() ?? '';
  const tab: Tab = params.get('tab') === 'latest' ? 'latest' : 'popular';
  const view: 'browse' | 'extensions' =
    params.get('view') === 'extensions' ? 'extensions' : 'browse';
  const [draft, setDraft] = useState(query);
  useEffect(() => setDraft(query), [query]);

  const navigate = (next: { source?: string; tab?: Tab; q?: string; view?: 'extensions' }) => {
    const search = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(next)) {
      if (value) search.set(key, value);
      else search.delete(key);
    }
    if (next.source) localStorage.setItem(LAST_SOURCE_KEY, next.source);
    router.replace(`${pathname}?${search.toString()}`, { scroll: false });
  };

  const results = useInfiniteQuery(
    {
      queryKey: ['anime-discover', source?.id, query ? 'search' : tab, query],
      enabled: Boolean(source),
      initialPageParam: undefined as string | undefined,
      queryFn: ({ pageParam, signal }) =>
        query
          ? searchSourceMangaPage(source!.id, { query, cursor: pageParam }, signal)
          : getSourceMangaPage(source!.id, { category: tab, cursor: pageParam }, signal),
      getNextPageParam: (last) => (last.hasMore ? last.nextCursor : undefined),
      retry: false,
    },
    queryClient,
  );

  // A title already in the library opens its library page instead of a preview.
  const libraryIds = useMemo(
    () => new Map(library.map((item) => [`${item.source}\0${item.slug}`, item.id])),
    [library],
  );
  const items = useMemo(() => {
    const seen = new Set<string>();
    return (results.data?.pages ?? [])
      .flatMap((page) => page.items)
      .filter((item) => !seen.has(item.slug) && seen.add(item.slug));
  }, [results.data]);

  // The next page loads as the end of the grid comes into view.
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = sentinel.current;
    if (!node || !results.hasNextPage) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !results.isFetchingNextPage) void results.fetchNextPage();
      },
      { rootMargin: '600px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [results]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    navigate({ q: draft.trim() || undefined });
  };

  const viewSwitch = (
    <nav aria-label="Discover anime" className="mt-4 inline-flex rounded-full bg-muted p-1">
      {(
        [
          ['browse', 'Browse', Compass],
          ['extensions', 'Extensions', Puzzle],
        ] as const
      ).map(([value, label, Icon]) => (
        <button
          key={value}
          type="button"
          aria-current={view === value ? 'page' : undefined}
          onClick={() =>
            router.replace(value === 'extensions' ? `${pathname}?view=extensions` : pathname, {
              scroll: false,
            })
          }
          className={cn(
            'inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-sm transition',
            view === value ? 'bg-background font-medium shadow-sm' : 'text-muted-foreground',
          )}
        >
          <Icon className="h-4 w-4" aria-hidden />
          {label}
          {value === 'browse' && sources.length > 0 && (
            <span className="text-xs text-muted-foreground">{sources.length}</span>
          )}
        </button>
      ))}
    </nav>
  );

  if (view === 'extensions') {
    return (
      <main className="mx-auto w-full max-w-7xl px-4 py-6">
        <h1 className="text-display text-3xl">Discover anime</h1>
        {viewSwitch}
        <AnimeExtensionCatalog />
      </main>
    );
  }

  if (!sourcesLoading && sources.length === 0) {
    return (
      <main className="mx-auto flex max-w-xl flex-col items-center gap-4 px-4 py-24 text-center">
        <Clapperboard className="h-10 w-10 text-muted-foreground" aria-hidden />
        <h1 className="text-2xl font-semibold">No anime sources yet</h1>
        <p className="text-sm text-muted-foreground">
          {sourcesError
            ? "The source list couldn't be loaded."
            : 'Anime comes from Aniyomi extensions. Install one and its titles show up here.'}
        </p>
        {sourcesError ? (
          <button
            type="button"
            onClick={() => refresh()}
            className="rounded-lg border border-border/60 px-4 py-2 text-sm hover:bg-accent"
          >
            Try again
          </button>
        ) : (
          <button
            type="button"
            onClick={() => navigate({ view: 'extensions' })}
            className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
          >
            Browse anime extensions
          </button>
        )}
      </main>
    );
  }

  return (
    <main className="mx-auto w-full max-w-7xl px-4 py-6">
      <header className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div>
          <h1 className="text-display text-3xl">Discover anime</h1>
          {viewSwitch}
        </div>
        <form onSubmit={submit} role="search" className="relative w-full md:w-80">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <input
            type="search"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={source ? `Search ${source.name}` : 'Search'}
            aria-label="Search anime"
            disabled={!source}
            className="h-10 w-full rounded-full border border-border/60 bg-background pl-9 pr-9 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary"
          />
          {query && (
            <button
              type="button"
              onClick={() => navigate({ q: undefined })}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1 text-muted-foreground hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </form>
      </header>

      {sources.length > 1 && (
        <nav aria-label="Anime sources" className="-mx-4 mt-5 overflow-x-auto px-4">
          <ul className="flex gap-2 pb-1">
            {sources.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  aria-pressed={item.id === source?.id}
                  onClick={() => navigate({ source: item.id })}
                  className={cn(
                    'whitespace-nowrap rounded-full border px-3 py-1.5 text-sm transition',
                    item.id === source?.id
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border/60 hover:bg-accent',
                  )}
                >
                  {item.name}
                  <span className="ml-1.5 text-xs opacity-70">{item.lang}</span>
                </button>
              </li>
            ))}
          </ul>
        </nav>
      )}

      <div className="mt-5 flex items-center justify-between gap-3">
        {query ? (
          <p className="text-sm">
            Results for <span className="font-medium">“{query}”</span>
          </p>
        ) : (
          <div role="tablist" aria-label="Browse" className="inline-flex rounded-full bg-muted p-1">
            {(['popular', 'latest'] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={tab === value}
                onClick={() => navigate({ tab: value === 'popular' ? undefined : value })}
                className={cn(
                  'rounded-full px-4 py-1.5 text-sm capitalize transition',
                  tab === value ? 'bg-background font-medium shadow-sm' : 'text-muted-foreground',
                )}
              >
                {value}
              </button>
            ))}
          </div>
        )}
        {results.isFetching && !results.isFetchingNextPage && items.length > 0 && (
          <RefreshCw className="h-4 w-4 animate-spin text-muted-foreground" aria-label="Updating" />
        )}
      </div>

      {results.isError ? (
        <div role="alert" className="mt-16 flex flex-col items-center gap-3 text-center">
          <p className="text-sm text-muted-foreground">
            {source?.name} didn&apos;t answer: {(results.error as Error).message}
          </p>
          <button
            type="button"
            onClick={() => void results.refetch()}
            className="rounded-lg border border-border/60 px-4 py-2 text-sm hover:bg-accent"
          >
            Try again
          </button>
        </div>
      ) : results.isPending || sourcesLoading ? (
        <PosterGrid>
          {Array.from({ length: 18 }, (_, index) => (
            <li key={index} aria-hidden className="space-y-2">
              <div className="aspect-[2/3] animate-pulse rounded-xl bg-muted" />
              <div className="h-3 w-3/4 animate-pulse rounded bg-muted" />
            </li>
          ))}
        </PosterGrid>
      ) : items.length === 0 ? (
        <p className="mt-16 text-center text-sm text-muted-foreground">
          {query ? `Nothing on ${source?.name} matches “${query}”.` : 'This list is empty.'}
        </p>
      ) : (
        <>
          <PosterGrid>
            {items.map((item, index) => {
              const libraryId = libraryIds.get(`${source!.id}\0${item.slug}`);
              return (
                <li key={item.slug}>
                  <Link
                    href={
                      libraryId ? `/manga/${libraryId}` : animePreviewHref(source!.id, item.slug)
                    }
                    className="group block rounded-xl focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary"
                  >
                    <div className="relative overflow-hidden rounded-xl transition duration-200 group-hover:-translate-y-0.5 group-hover:shadow-lg">
                      <Cover
                        src={
                          item.thumbnail_url
                            ? buildImageProxyUrl(item.thumbnail_url, source!.id)
                            : null
                        }
                        sourceId={source!.id}
                        className="aspect-[2/3] w-full"
                        rounded="rounded-xl"
                        priority={index < 6}
                      />
                      {libraryId && (
                        <span className="absolute left-2 top-2 rounded-full bg-primary px-2 py-0.5 text-[10px] font-semibold text-primary-foreground">
                          In library
                        </span>
                      )}
                    </div>
                    <p className="mt-2 line-clamp-2 text-sm font-medium leading-snug group-hover:text-primary">
                      {item.title}
                    </p>
                  </Link>
                </li>
              );
            })}
          </PosterGrid>
          <div ref={sentinel} className="mt-8 flex justify-center">
            {results.hasNextPage && (
              <button
                type="button"
                disabled={results.isFetchingNextPage}
                onClick={() => void results.fetchNextPage()}
                className="rounded-lg border border-border/60 px-4 py-2 text-sm hover:bg-accent disabled:opacity-50"
              >
                {results.isFetchingNextPage ? 'Loading…' : 'Load more'}
              </button>
            )}
          </div>
        </>
      )}
    </main>
  );
}

function PosterGrid({ children }: { children: React.ReactNode }) {
  return (
    <ul className="mt-5 grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
      {children}
    </ul>
  );
}
