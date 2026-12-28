import { Component, lazy, Suspense, useEffect, useMemo, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ApiError, getMangaDetailsById } from '@projekt-manga/api-client';
import type { ContentKind } from '@projekt-manga/types';
import { BackLink, PageHeader, PageShell } from '@/components/page-shell';
import { NotFoundPage, SourceNotInstalled, TitleNotFound } from '@/components/not-found-page';
import { RouteError } from '@/components/route-error';
import { SourcePreviewShell } from '@/components/discover/source-preview-shell';
import { TitlePageSkeleton, WatchPageSkeleton } from '@/components/layout-skeletons';
import { ReaderSkeleton } from '@/components/skeletons';
import { KIND_META, kindOf, toContentKind } from '@/lib/content-kinds';
import { fromMangaDetails } from '@/lib/manga-data';
import { fetchSourceTitleByKey } from '@/lib/source-title';
import AnimePreviewLoading from '@/app/anime/discover/[sourceId]/[key]/loading';
import {
  desktopRouteQueryKey,
  replaceTo,
  setActiveRouteParams,
  usePathname,
  useSearchParams,
} from './next-shims/navigation';

const LibraryTitleContent = lazy(() =>
  import('./library-title-content').then((m) => ({ default: m.LibraryTitleContent })),
);
const LibraryMigrationContent = lazy(() =>
  import('./library-title-content').then((m) => ({ default: m.LibraryMigrationContent })),
);
const BulkMigration = lazy(() =>
  import('@/components/migrate/bulk-migration').then((m) => ({ default: m.BulkMigration })),
);
const LibraryPage = lazy(() => import('@/app/page'));
const DiscoverPage = lazy(() => import('@/app/discover/page'));
const DiscoverPopularPage = lazy(() => import('@/app/discover/popular/page'));
const DiscoverLatestPage = lazy(() => import('@/app/discover/latest/page'));
const BookmarksPage = lazy(() => import('@/app/bookmarks/page'));
const DownloadsPage = lazy(() => import('@/app/downloads/page'));
const HistoryPage = lazy(() => import('@/app/history/page'));
const LocalPage = lazy(() => import('@/app/local/page'));
const LocalReaderPage = lazy(() => import('@/app/local-reader/[id]/page'));
const NotificationsPage = lazy(() => import('@/app/notifications/page'));
const SettingsPage = lazy(() => import('@/app/settings/page'));
const UpcomingPage = lazy(() => import('@/app/upcoming/page'));
const YearPage = lazy(() => import('@/app/year/page'));
const ReaderPageClient = lazy(() =>
  import('@/app/reader/[id]/client').then((m) => ({ default: m.ReaderPageClient })),
);
const WatchPageClient = lazy(() =>
  import('@/app/watch/[id]/client').then((m) => ({ default: m.WatchPageClient })),
);
const SourcePreviewClient = lazy(() =>
  import('@/app/discover/preview/[sourceId]/[mangaId]/client').then((m) => ({
    default: m.SourcePreviewClient,
  })),
);
const SourceReaderClient = lazy(() =>
  import('@/app/discover/preview/[sourceId]/[mangaId]/read/client').then((m) => ({
    default: m.SourceReaderClient,
  })),
);
const AnimePreviewClient = lazy(() =>
  import('@/app/anime/discover/[sourceId]/[key]/client').then((m) => ({
    default: m.AnimePreviewClient,
  })),
);

function NotFoundView() {
  return (
    <NotFoundPage
      title="Page not found"
      links={[
        { href: '/', label: 'Back to library' },
        { href: '/discover', label: 'Discover' },
      ]}
    >
      There&apos;s nothing at this address. The link may be mistyped, or from an older version of
      the app.
    </NotFoundPage>
  );
}

function useLibraryTitle(id: string) {
  return useQuery({
    queryKey: [...desktopRouteQueryKey, 'library', id],
    queryFn: async ({ signal }) => {
      try {
        const details = await getMangaDetailsById(id, signal);
        return details
          ? { manga: fromMangaDetails(details), chapters: details.chapters ?? [] }
          : null;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    networkMode: 'always',
    retry: false,
    staleTime: 0,
  });
}

function LibraryLoadError({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <RouteError
      error={error}
      retry={retry}
      title="This title didn't load"
      hint="The library is temporarily unavailable. Try again in a moment."
    />
  );
}

function TitleDetailRoute({ id, route }: { id: string; route: ContentKind }) {
  const query = useLibraryTitle(id);
  const manga = query.data?.manga;

  useEffect(() => {
    if (manga && kindOf(manga) !== route) {
      replaceTo(KIND_META[kindOf(manga)].detailHref(manga.id));
    }
  }, [manga, route]);

  if (query.isPending) return <TitlePageSkeleton />;
  if (query.isLoadingError) return <LibraryLoadError error={query.error} retry={query.refetch} />;
  if (!manga) return <TitleNotFound kind={route} />;
  if (kindOf(manga) !== route) return <TitlePageSkeleton />;

  return (
    <Suspense fallback={<TitlePageSkeleton />}>
      <LibraryTitleContent manga={manga} />
    </Suspense>
  );
}

function TitleMigrationRoute({ id }: { id: string }) {
  const query = useLibraryTitle(id);
  if (query.isPending) return <TitlePageSkeleton />;
  if (query.isLoadingError) return <LibraryLoadError error={query.error} retry={query.refetch} />;
  if (!query.data) return <TitleNotFound />;

  return (
    <Suspense fallback={<TitlePageSkeleton />}>
      <LibraryMigrationContent manga={query.data.manga} />
    </Suspense>
  );
}

function BulkMigrationRoute() {
  const searchParams = useSearchParams();
  const kind = toContentKind(searchParams.get('kind') ?? undefined);
  const source = searchParams.get('source') ?? undefined;
  const label = KIND_META[kind].label.toLowerCase();
  return (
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
          <BulkMigration key={kind} kind={kind} initialSource={source} />
        </div>
      </div>
    </PageShell>
  );
}

function ReaderRoute({ id }: { id: string }) {
  const query = useLibraryTitle(id);
  if (query.isPending) return <ReaderSkeleton />;
  if (query.isLoadingError) return <LibraryLoadError error={query.error} retry={query.refetch} />;
  if (!query.data) return <TitleNotFound />;
  return (
    <Suspense fallback={<ReaderSkeleton />}>
      <ReaderPageClient manga={query.data.manga} />
    </Suspense>
  );
}

function WatchRoute({ id }: { id: string }) {
  const query = useLibraryTitle(id);
  if (query.isPending) return <WatchPageSkeleton />;
  if (query.isLoadingError) return <LibraryLoadError error={query.error} retry={query.refetch} />;
  if (!query.data) return <TitleNotFound kind="anime" />;
  return (
    <Suspense fallback={<WatchPageSkeleton />}>
      <WatchPageClient manga={query.data.manga} initialChapters={query.data.chapters} />
    </Suspense>
  );
}

function SourceTitleRoute({
  sourceId,
  titleKey,
  view,
}: {
  sourceId: string;
  titleKey: string;
  view: 'manga' | 'reader' | 'anime';
}) {
  const query = useQuery({
    queryKey: [...desktopRouteQueryKey, 'source', sourceId, titleKey],
    queryFn: ({ signal }) => fetchSourceTitleByKey(sourceId, titleKey, signal),
    networkMode: 'always',
    retry: false,
    staleTime: 0,
  });
  const fallback =
    view === 'reader' ? (
      <ReaderSkeleton />
    ) : view === 'anime' ? (
      <AnimePreviewLoading />
    ) : (
      <SourcePreviewShell />
    );
  if (query.isPending) return fallback;
  if (query.isLoadingError) {
    return (
      <RouteError
        error={query.error}
        retry={query.refetch}
        title="This title didn't load"
        hint="The source may be slow or temporarily unavailable. Try again in a moment."
        backHref={view === 'anime' ? '/discover?kind=anime' : '/discover'}
        backLabel="Back to Discover"
      />
    );
  }
  const result = query.data;
  if (result.status === 'missing-source') return <SourceNotInstalled />;
  if (result.status === 'missing-title') return <NotFoundView />;

  const Page =
    view === 'reader'
      ? SourceReaderClient
      : view === 'anime'
        ? AnimePreviewClient
        : SourcePreviewClient;
  return (
    <Suspense fallback={fallback}>
      <Page sourceId={sourceId} details={result.details} />
    </Suspense>
  );
}

function LocalReaderRoute({ id }: { id: string }) {
  const params = useMemo(() => Promise.resolve({ id }), [id]);
  return (
    <Suspense fallback={<ReaderSkeleton />}>
      <LocalReaderPage params={params} />
    </Suspense>
  );
}

function RedirectRoute({ to }: { to: string }) {
  useEffect(() => {
    replaceTo(to);
  }, [to]);
  return null;
}

function AnimeDiscoverRedirectRoute() {
  const searchParams = useSearchParams();
  useEffect(() => {
    const next = new URLSearchParams(searchParams);
    next.set('kind', 'anime');
    replaceTo(`/discover?${next.toString()}`);
  }, [searchParams]);
  return null;
}

function matchSegments(pattern: RegExp, pathname: string): string[] | undefined {
  try {
    return pattern.exec(pathname)?.slice(1).map(decodeURIComponent);
  } catch {
    return undefined;
  }
}

function matchPath(pathname: string): { params: Record<string, string>; element: ReactNode } {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;

  switch (clean) {
    case '/':
      return { params: {}, element: <LibraryPage /> };
    case '/anime':
      return { params: {}, element: <RedirectRoute to="/?kind=anime" /> };
    case '/anime/discover':
      return { params: {}, element: <AnimeDiscoverRedirectRoute /> };
    case '/discover':
      return { params: {}, element: <DiscoverPage /> };
    case '/discover/popular':
      return { params: {}, element: <DiscoverPopularPage /> };
    case '/discover/latest':
      return { params: {}, element: <DiscoverLatestPage /> };
    case '/bookmarks':
      return { params: {}, element: <BookmarksPage /> };
    case '/downloads':
      return { params: {}, element: <DownloadsPage /> };
    case '/history':
      return { params: {}, element: <HistoryPage /> };
    case '/local':
      return { params: {}, element: <LocalPage /> };
    case '/migrate':
      return { params: {}, element: <BulkMigrationRoute /> };
    case '/notifications':
      return { params: {}, element: <NotificationsPage /> };
    case '/recents':
      return { params: {}, element: <RedirectRoute to="/history" /> };
    case '/settings':
      return { params: {}, element: <SettingsPage /> };
    case '/upcoming':
      return { params: {}, element: <UpcomingPage /> };
    case '/year':
      return { params: {}, element: <YearPage /> };
    default:
      break;
  }

  let match: string[] | undefined;

  match = matchSegments(/^\/discover\/preview\/([^/]+)\/([^/]+)\/read$/, clean);
  if (match) {
    const [sourceId, mangaId] = match;
    return {
      params: { sourceId, mangaId },
      element: <SourceTitleRoute sourceId={sourceId} titleKey={mangaId} view="reader" />,
    };
  }

  match = matchSegments(/^\/discover\/preview\/([^/]+)\/([^/]+)$/, clean);
  if (match) {
    const [sourceId, mangaId] = match;
    return {
      params: { sourceId, mangaId },
      element: <SourceTitleRoute sourceId={sourceId} titleKey={mangaId} view="manga" />,
    };
  }

  match = matchSegments(/^\/anime\/discover\/([^/]+)\/([^/]+)$/, clean);
  if (match) {
    const [sourceId, key] = match;
    return {
      params: { sourceId, key },
      element: <SourceTitleRoute sourceId={sourceId} titleKey={key} view="anime" />,
    };
  }

  match = matchSegments(/^\/manga\/([^/]+)\/migrate$/, clean);
  if (match) {
    const [id] = match;
    return { params: { id }, element: <TitleMigrationRoute id={id} /> };
  }

  match = matchSegments(/^\/manga\/([^/]+)$/, clean);
  if (match) {
    const [id] = match;
    return { params: { id }, element: <TitleDetailRoute id={id} route="manga" /> };
  }

  match = matchSegments(/^\/anime\/([^/]+)$/, clean);
  if (match) {
    const [id] = match;
    return { params: { id }, element: <TitleDetailRoute id={id} route="anime" /> };
  }

  match = matchSegments(/^\/reader\/([^/]+)$/, clean);
  if (match) {
    const [id] = match;
    return { params: { id }, element: <ReaderRoute id={id} /> };
  }

  match = matchSegments(/^\/watch\/([^/]+)$/, clean);
  if (match) {
    const [id] = match;
    return { params: { id }, element: <WatchRoute id={id} /> };
  }

  match = matchSegments(/^\/local-reader\/([^/]+)$/, clean);
  if (match) {
    const [id] = match;
    return { params: { id }, element: <LocalReaderRoute id={id} /> };
  }

  return { params: {}, element: <NotFoundView /> };
}

class DesktopRouteBoundary extends Component<
  { children: ReactNode },
  { failure: { error: unknown } | null }
> {
  state: { failure: { error: unknown } | null } = { failure: null };

  static getDerivedStateFromError(error: unknown) {
    return { failure: { error } };
  }

  render() {
    if (!this.state.failure) return this.props.children;
    return (
      <RouteError
        error={this.state.failure.error}
        retry={() => this.setState({ failure: null })}
        title="This page didn't load"
        hint="Try loading the page again."
      />
    );
  }
}

export function SpaRouter() {
  const pathname = usePathname();
  const matched = useMemo(() => matchPath(pathname), [pathname]);
  setActiveRouteParams(matched.params);
  return (
    <DesktopRouteBoundary key={pathname}>
      <Suspense
        fallback={
          <p role="status" className="p-8 text-center text-sm text-muted-foreground">
            Loading…
          </p>
        }
      >
        {matched.element}
      </Suspense>
    </DesktopRouteBoundary>
  );
}
