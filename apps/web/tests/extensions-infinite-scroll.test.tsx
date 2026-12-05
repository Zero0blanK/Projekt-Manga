import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PackageCheck, PackageOpen } from 'lucide-react';
import type { CatalogEntry } from '@/lib/extensions-store';
import {
  InfiniteGroupedExtensions,
  INITIAL_EXTENSION_BATCH,
  type ExtensionSectionGroup,
} from '@/components/discover/suwayomi-extensions';

const apiMocks = vi.hoisted(() => ({
  getAnimeExtensions: vi.fn(),
  getAnimeEngine: vi.fn(),
  installAnimeExtension: vi.fn(),
  removeAnimeExtension: vi.fn(),
  startAnimeEngine: vi.fn(),
  getSuwayomiSettings: vi.fn(),
  getSuwayomiExtensions: vi.fn(),
}));

const catalogState = vi.hoisted(() => ({
  entries: [] as CatalogEntry[],
}));

vi.mock('@projekt-manga/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@projekt-manga/api-client')>()),
  ...apiMocks,
}));

vi.mock('@/lib/extensions-store', () => ({
  useSourceCatalog: () => ({
    entries: catalogState.entries,
    loading: false,
    hasNoRepositories: false,
    repositories: [{ id: 'repo-a', name: 'Test Repo', url: 'https://repo.example', sources: [] }],
  }),
  extensionActions: {
    install: vi.fn(),
    uninstall: vi.fn(),
    checkForUpdate: vi.fn(),
    refreshRepository: vi.fn(),
  },
}));

vi.mock('@/components/discover/content-privacy', () => ({
  useContentPrivacy: () => [{ hideAdult: false }],
  isAdultSource: (rating: string | null | undefined, nsfw: boolean) =>
    rating === 'nsfw' || (!rating && nsfw),
}));

vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));

const { SourceCatalog } = await import('@/components/discover/source-catalog');
const { ExtensionCatalog } = await import('@/components/discover/extension-catalog');
const { emptySourceFilters } = await import('@/components/discover/source-filters');
const { queryClient } = await import('@/lib/query-client');

function makeCatalogEntry(index: number, lang: string): CatalogEntry {
  const padded = String(index).padStart(3, '0');
  return {
    repositoryId: 'repo-a',
    repositoryName: 'Test Repo',
    entry: {
      source_key: `src-${lang}-${padded}`,
      name: `Manga Source ${padded} (${lang})`,
      lang,
      version: '1.0.0',
      base_url: 'https://example.com',
      entry_url: 'https://example.com/source.js',
      allowed_hosts: ['example.com'],
      isNSFW: false,
    },
    installedId: null,
    conflictsWithInstalled: false,
    updateAvailable: false,
  };
}

function makeAnimeExtension(index: number, lang: string) {
  const padded = String(index).padStart(3, '0');
  return {
    repository_id: 'repo-anime',
    repository_name: 'Anime Repo',
    icon_url: `https://raw.example/icon/${padded}.png`,
    pkg: `ext.anime.${lang}.${padded}`,
    name: `Anime Ext ${padded} (${lang})`,
    version: '1.2.0',
    lang,
    nsfw: false,
    installed_version: null as string | null,
  };
}

const originalIntersectionObserver = globalThis.IntersectionObserver;

beforeEach(() => {
  queryClient.clear();
  vi.clearAllMocks();
  catalogState.entries = [];
  apiMocks.getSuwayomiSettings.mockResolvedValue({
    mode: 'built-in',
    enabled: false,
    url: '',
    username: null,
    has_password: false,
    password_readable: false,
  });
  apiMocks.getSuwayomiExtensions.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  globalThis.IntersectionObserver = originalIntersectionObserver;
});

describe('InfiniteGroupedExtensions', () => {
  const buildSections = (
    counts: Array<{ label: string; lang: string; count: number; Icon: typeof PackageOpen }>,
  ): ExtensionSectionGroup<{ id: string; label: string }>[] =>
    counts.map(({ label, lang, count, Icon }) => ({
      label,
      Icon,
      totalCount: count,
      languages: [
        {
          languageKey: lang,
          languageLabel: lang === 'en' ? 'English' : 'Japanese',
          items: Array.from({ length: count }, (_, i) => ({
            id: `${label}-${lang}-${i}`,
            label: `${label} item ${i + 1}`,
          })),
        },
      ],
    }));

  it('caps initial render at 30 across multiple sections and loads more via button and IntersectionObserver', async () => {
    const callbacks: IntersectionObserverCallback[] = [];
    class MockIntersectionObserver {
      callback: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.callback = cb;
        callbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.IntersectionObserver =
      MockIntersectionObserver as unknown as typeof IntersectionObserver;

    const sections = buildSections([
      { label: 'Installed', lang: 'en', count: 15, Icon: PackageCheck },
      { label: 'Available', lang: 'ja', count: 65, Icon: PackageOpen },
    ]);

    const { rerender } = render(
      <InfiniteGroupedExtensions
        sections={sections}
        resetKey="all"
        cardGridClassName="grid"
        renderItem={(item) => <li key={item.id}>{item.label}</li>}
      />,
    );

    // Total items = 80, initial global budget = 30 (15 Installed + 15 Available).
    expect(screen.getAllByRole('listitem')).toHaveLength(INITIAL_EXTENSION_BATCH);
    expect(screen.getByText('Showing 30 of 80')).toBeInTheDocument();
    // Section headers still display accurate full totals.
    expect(
      within(screen.getByRole('region', { name: 'Available extensions' })).getByText('65'),
    ).toBeInTheDocument();

    // IntersectionObserver intersection appends +30 -> 60.
    act(() => {
      callbacks[callbacks.length - 1]?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    expect(screen.getAllByRole('listitem')).toHaveLength(60);
    expect(screen.getByText('Showing 60 of 80')).toBeInTheDocument();

    // Fallback button loads the final 20 -> 80 and hides the sentinel.
    await userEvent.click(screen.getByRole('button', { name: 'Load more (20 remaining)' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(80);
    expect(screen.queryByRole('button', { name: /Load more/ })).toBeNull();

    // Changing resetKey resets visible count back to 30 immediately.
    rerender(
      <InfiniteGroupedExtensions
        sections={sections}
        resetKey="filtered"
        cardGridClassName="grid"
        renderItem={(item) => <li key={item.id}>{item.label}</li>}
      />,
    );
    expect(screen.getAllByRole('listitem')).toHaveLength(INITIAL_EXTENSION_BATCH);
    expect(screen.getByText('Showing 30 of 80')).toBeInTheDocument();
  });
});

describe('Discover › Extensions infinite loading (Manga + Anime)', () => {
  it('infinite-loads Manga SourceCatalog across many language groups instead of mounting 100+ cards at once', async () => {
    const langs = ['en', 'ja', 'es', 'fr', 'de', 'pt-br', 'id', 'ko', 'zh', 'vi'];
    catalogState.entries = Array.from({ length: 120 }, (_, i) =>
      makeCatalogEntry(i + 1, langs[i % langs.length]!),
    );

    const { rerender } = render(<SourceCatalog filters={emptySourceFilters} />);

    expect(screen.getByRole('status')).toHaveTextContent('120 catalog results');
    expect(screen.getAllByRole('listitem')).toHaveLength(30);
    expect(screen.getByText('Showing 30 of 120')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Load more (90 remaining)' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(60);
    expect(screen.getByText('Showing 60 of 120')).toBeInTheDocument();

    // Changing filters resets the batch back to 30 (or filtered total if smaller).
    rerender(<SourceCatalog filters={{ ...emptySourceFilters, name: 'Manga Source' }} />);
    expect(screen.getAllByRole('listitem')).toHaveLength(30);
  });

  it('infinite-loads Anime ExtensionCatalog instead of mounting 100+ cards at once', async () => {
    const langs = ['en', 'ja', 'es', 'fr', 'pt-br'];
    apiMocks.getAnimeExtensions.mockResolvedValue({
      engine: true,
      available: Array.from({ length: 105 }, (_, i) =>
        makeAnimeExtension(i + 1, langs[i % langs.length]!),
      ),
    });

    render(<ExtensionCatalog kind="anime" />);

    expect(await screen.findByText('105 catalog results')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(30);
    expect(screen.getByText('Showing 30 of 105')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Load more (75 remaining)' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(60);
    expect(screen.getByText('Showing 60 of 105')).toBeInTheDocument();
  });
});
