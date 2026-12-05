import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { rememberDiscoverKind } from '@/components/discover/kind-shell';

const { pathname, push, useSources } = vi.hoisted(() => ({
  pathname: vi.fn<() => string>(),
  push: vi.fn(),
  useSources: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  usePathname: pathname,
  useRouter: () => ({ push }),
}));
vi.mock('@/lib/library-store', () => ({
  useMangaLibrary: () => ({ manga: [] }),
  useSources,
}));
vi.mock('@/lib/extensions-store', () => ({
  useInstalledExtensions: () => ({ installed: [] }),
}));
vi.mock('@/components/discover/content-privacy', () => ({
  useContentPrivacy: () => [{ hideAdult: false }, vi.fn()],
  isAdultSource: () => false,
}));
vi.mock('@/components/nav/nav-notifications', () => ({ NavNotifications: () => null }));
vi.mock('@/components/nav/nav-downloads', () => ({ NavDownloads: () => null }));

const { FloatingNav } = await import('@/components/floating-nav');

describe('floating navigation search', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState({}, '', '/');
    useSources.mockImplementation((kind?: string) => ({
      sources:
        kind === 'anime'
          ? [
              { id: 'anime-1', name: 'A1', isNSFW: false },
              { id: 'anime-2', name: 'A2', isNSFW: false },
            ]
          : [
              { id: 'manga-1', name: 'M1', isNSFW: false },
              { id: 'manga-2', name: 'M2', isNSFW: false },
              { id: 'manga-3', name: 'M3', isNSFW: false },
            ],
    }));
  });

  it('follows the active route scope, shows kind-aware source counts, and omits scope labels', async () => {
    pathname.mockReturnValue('/');
    const view = render(<FloatingNav />);
    expect(screen.getByRole('textbox', { name: 'Search library' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Search scope:/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Library' })).toHaveAttribute('aria-current', 'page');
    const nav = view.container.querySelector('nav');
    expect(nav?.className).toContain('inset-x-0');
    expect(nav?.className).toContain('mx-auto');
    expect(nav?.className).not.toContain('-translate-x-1/2');

    pathname.mockReturnValue('/discover');
    view.rerender(<FloatingNav />);
    await waitFor(() =>
      expect(
        screen.getByRole('textbox', { name: 'Search manga across 3 sources' }),
      ).toBeInTheDocument(),
    );
    expect(screen.getByRole('textbox', { name: 'Search manga across 3 sources' })).toHaveAttribute(
      'placeholder',
      expect.stringContaining('Search manga across 3 sources…'),
    );
    expect(screen.getByRole('link', { name: 'Discover' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('button', { name: /Search scope:/ })).not.toBeInTheDocument();

    act(() => {
      rememberDiscoverKind('anime');
    });
    await waitFor(() =>
      expect(
        screen.getByRole('textbox', { name: 'Search anime across 2 sources' }),
      ).toBeInTheDocument(),
    );
    expect(screen.getByRole('textbox', { name: 'Search anime across 2 sources' })).toHaveAttribute(
      'placeholder',
      expect.stringContaining('Search anime across 2 sources…'),
    );

    pathname.mockReturnValue('/settings');
    view.rerender(<FloatingNav />);
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Search settings' })).toBeInTheDocument(),
    );
    expect(screen.queryByRole('button', { name: /Search scope:/ })).not.toBeInTheDocument();
  });
});
