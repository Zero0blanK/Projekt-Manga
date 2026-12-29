import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  getPreviousLocation,
  isTransientBackPath,
  labelForPath,
  setLastVisitedPath,
  setPreviousLocation,
} from '@/lib/nav-history';
import { queryClient } from '@/lib/query-client';

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  pathname: '/anime/discover/aniyomi-1/one-piece',
  getAnimeExtensions: vi.fn(),
  installAnimeExtension: vi.fn(),
  getSuwayomiExtensions: vi.fn(),
  changeSuwayomiExtension: vi.fn(),
  sources: [] as Array<{
    id: string;
    name: string;
    lang: string;
    kind?: 'manga' | 'anime';
    provider?: string;
  }>,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace, back: mocks.back }),
  usePathname: () => mocks.pathname,
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@projekt-manga/api-client', () => ({
  buildImageProxyUrl: (url: string) => url,
  getAnimeExtensions: (...args: unknown[]) => mocks.getAnimeExtensions(...args),
  installAnimeExtension: (...args: unknown[]) => mocks.installAnimeExtension(...args),
  getSuwayomiExtensions: (...args: unknown[]) => mocks.getSuwayomiExtensions(...args),
  changeSuwayomiExtension: (...args: unknown[]) => mocks.changeSuwayomiExtension(...args),
  listExtensionRepositories: vi.fn(async () => []),
}));

vi.mock('@/lib/library-store', () => ({
  useSources: () => ({ sources: mocks.sources, loading: false, error: null, refresh: vi.fn() }),
}));

vi.mock('@/lib/extensions-store', () => ({
  useSourceCatalog: () => ({ repositories: [], loading: false }),
  extensionActions: { install: vi.fn() },
}));

vi.mock('@/hooks/use-unsigned-install-confirm', () => ({
  useUnsignedInstallConfirm: () => ({
    confirmUnsigned: vi.fn(async () => true),
    dialog: null,
  }),
}));

vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));

const { MangaDetailBackLink } = await import('@/components/manga-detail/back-link');
const { MangaSourceBadges } = await import('@/components/manga-detail/manga-info');

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  queryClient.clear();
  mocks.pathname = '/anime/discover/aniyomi-1/one-piece';
  mocks.sources = [];
  mocks.getAnimeExtensions.mockResolvedValue({ engine: true, available: [] });
  mocks.getSuwayomiExtensions.mockResolvedValue([]);
  mocks.installAnimeExtension.mockResolvedValue({ ok: true });
});

describe('nav-history and MangaDetailBackLink watch/preview transitions', () => {
  it('treats anime detail and preview routes as transient and labels all app roots', () => {
    expect(isTransientBackPath('/anime/abc123')).toBe(true);
    expect(isTransientBackPath('/anime/discover/aniyomi-1/slug')).toBe(true);
    expect(isTransientBackPath('/watch/abc123')).toBe(true);
    expect(isTransientBackPath('/anime')).toBe(false);
    expect(labelForPath('/anime')).toBe('library');
    expect(labelForPath('/recents')).toBe('Recents');
    expect(labelForPath('/upcoming')).toBe('Upcoming');
    expect(labelForPath('/year')).toBe('Year in review');

    setPreviousLocation('/discover?kind=anime');
    setPreviousLocation('/anime/abc123');
    setPreviousLocation('/watch/abc123');
    expect(getPreviousLocation()).toEqual({ href: '/discover?kind=anime', label: 'Discover' });
  });

  it('never renders "Back to back" even when stale sessionStorage has label "back"', () => {
    window.sessionStorage.setItem(
      'projekt-manga:nav:previous',
      JSON.stringify({ href: '/anime/abc123', label: 'back' }),
    );
    expect(getPreviousLocation()).toBeNull();

    render(<MangaDetailBackLink fallbackHref="/discover?kind=anime" fallbackLabel="Discover" />);
    expect(screen.queryByText(/Back to back/i)).toBeNull();
    expect(screen.getByRole('link', { name: /Back to Discover/ })).toBeInTheDocument();
  });

  it('skips the watch page when returning from Watch to Preview and clicking back', () => {
    setPreviousLocation('/discover?kind=anime');
    setLastVisitedPath('/watch/row-1');

    render(<MangaDetailBackLink fallbackHref="/discover?kind=anime" fallbackLabel="Discover" />);
    fireEvent.click(screen.getByRole('button', { name: /Back to Discover/ }));
    expect(mocks.push).toHaveBeenCalledWith('/discover?kind=anime');
    expect(mocks.back).not.toHaveBeenCalled();
  });
});

describe('MangaSourceBadges uninstalled source install modal', () => {
  it('identifies the repository for an uninstalled Aniyomi source and installs it from the modal', async () => {
    mocks.getAnimeExtensions.mockResolvedValue({
      engine: true,
      available: [
        {
          repository_id: 'repo-yuzono',
          repository_name: 'yuzono',
          repository_url: 'https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json',
          pkg: 'eu.kanade.tachiyomi.animeextension.en.hianime',
          name: 'HiAnime',
          version: '1.4.2',
          lang: 'en',
          nsfw: false,
          installed_version: null,
          icon_url: '',
          sources: [{ id: 'aniyomi-1023516189537091690', name: 'HiAnime', lang: 'en' }],
        },
      ],
    });

    render(
      <MangaSourceBadges
        manga={{
          id: 'm1',
          slug: 'one-piece',
          title: 'One Piece',
          source: 'aniyomi-1023516189537091690',
          kind: 'anime',
          inLibrary: false,
          status: 'ONGOING',
          authors: [],
          artists: [],
          tags: [],
          synopsis: '',
          rating: null,
          chapters: 0,
          updatedAt: '',
          thumbnailUrl: '',
          accent: '#38bdf8',
          color: '#1e293b',
        }}
      />,
    );

    const pillButton = await screen.findByRole('button', { name: /HiAnime \(not installed\)/ });
    expect(screen.queryByRole('link', { name: /From/ })).toBeNull();

    fireEvent.click(pillButton);
    expect(await screen.findByRole('heading', { name: 'Install HiAnime?' })).toBeInTheDocument();
    expect(screen.getByText('@yuzono')).toBeInTheDocument();
    expect(screen.getByText('eu.kanade.tachiyomi.animeextension.en.hianime')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Install extension' }));
    await waitFor(() =>
      expect(mocks.installAnimeExtension).toHaveBeenCalledWith(
        'repo-yuzono',
        'eu.kanade.tachiyomi.animeextension.en.hianime',
      ),
    );
  });
});
