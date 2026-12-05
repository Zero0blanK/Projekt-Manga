import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ContentKind } from '@projekt-manga/types';

const api = vi.hoisted(() => ({
  getSuwayomiSettings: vi.fn(),
  getExtensionEngine: vi.fn(),
  getAnimeEngine: vi.fn(),
}));

vi.mock('@projekt-manga/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@projekt-manga/api-client')>()),
  ...api,
}));
vi.mock('@/lib/source-health-status', () => ({ useSourceHealthStatus: () => 'ok' }));
vi.mock('@/lib/extensions-store', () => ({ extensionActions: { install: vi.fn() } }));
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));
vi.mock('@/lib/library-store', () => ({
  useSourceCapabilities: () => ({ capabilities: { latest: true, languageFilter: false } }),
  useSourceFilters: () => ({ filters: [] }),
}));
vi.mock('@/lib/source-display-language', () => ({
  useSourceDisplayLanguage: () => ['all', vi.fn()],
  sourceLanguageFilter: () => null,
}));
vi.mock('@/components/settings/extension-engine', () => ({
  ExtensionEngine: () => <div data-testid="manga-engine-body">Manga engine controls</div>,
}));
vi.mock('@/components/settings/anime-engine', () => ({
  AnimeEngine: () => <div data-testid="anime-engine-body">Anime engine controls</div>,
}));

const { DiscoverKindShell } = await import('@/components/discover/kind-shell');
const { InstalledSourceCard } = await import('@/components/discover/installed-source-card');
const { EnginesPanel } = await import('@/components/settings/engines-panel');
const { SettingsSearch } = await import('@/components/settings/settings-search');
const { queryClient } = await import('@/lib/query-client');

beforeEach(() => {
  queryClient.clear();
  api.getSuwayomiSettings.mockReset();
  api.getExtensionEngine.mockReset();
  api.getAnimeEngine.mockReset();
});

afterEach(cleanup);

describe('DiscoverKindShell dynamic title', () => {
  it.each<[ContentKind, string]>([
    ['manga', 'Discover Manga'],
    ['anime', 'Discover Anime'],
  ])('renders "%s" heading as "%s"', (kind, heading) => {
    render(
      <DiscoverKindShell kind={kind} onKindChange={vi.fn()} view="browse" onViewChange={vi.fn()}>
        <div>Body</div>
      </DiscoverKindShell>,
    );
    expect(screen.getByRole('heading', { level: 1, name: heading })).toBeInTheDocument();
  });
});

describe('InstalledSourceCard redesigned hierarchy & anime attribution', () => {
  it('renders anime icon, repository author, and Popular/Latest/website footer without "Extension engine"', () => {
    render(
      <InstalledSourceCard
        source={{
          id: 'aniyomi-9001',
          name: 'HiAnime',
          lang: 'en',
          base_url: 'https://hianime.example',
          isNSFW: false,
          provider: 'anime-engine',
          kind: 'anime',
          icon_url:
            'https://raw.githubusercontent.com/yuzono/anime-repo/repo/icon/eu.kanade.tachiyomi.animeextension.en.hianime.png',
          repo: 'https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json',
          accent: '#6366f1',
        }}
        author="@yuzono"
        pinned={false}
        privateReading={false}
        onTogglePin={vi.fn()}
        onToggleIncognito={vi.fn()}
        canMoveUp={false}
        canMoveDown={false}
        onMovePin={vi.fn()}
      />,
    );

    expect(screen.getByRole('heading', { level: 3, name: 'HiAnime' })).toBeInTheDocument();
    expect(screen.getByText('@yuzono · English')).toBeInTheDocument();
    expect(screen.queryByText(/Extension engine/i)).toBeNull();
    expect(screen.queryByText(/Version unavailable/i)).toBeNull();

    const icon = document.querySelector('img');
    expect(icon?.getAttribute('src')).toContain('image-proxy');
    expect(decodeURIComponent(icon?.getAttribute('src') ?? '')).toContain(
      'eu.kanade.tachiyomi.animeextension.en.hianime.png',
    );

    expect(screen.getByRole('link', { name: 'Popular' })).toHaveAttribute(
      'href',
      '/discover/popular?source=aniyomi-9001&kind=anime',
    );
    expect(screen.getByRole('link', { name: 'Latest' })).toHaveAttribute(
      'href',
      '/discover/latest?source=aniyomi-9001&kind=anime',
    );
    expect(screen.getByRole('link', { name: 'Open HiAnime website' })).toHaveAttribute(
      'href',
      'https://hianime.example/',
    );
  });

  it('falls back to "Anime repository" (never "Extension engine" or brand names) when an anime-engine source has no author', () => {
    render(
      <InstalledSourceCard
        source={{
          id: 'aniyomi-9002',
          name: 'AnimeOnsen',
          lang: 'all',
          base_url: 'https://animeonsen.example',
          isNSFW: false,
          provider: 'anime-engine',
          kind: 'anime',
          accent: '#6366f1',
        }}
        pinned={false}
        privateReading={false}
        onTogglePin={vi.fn()}
        onToggleIncognito={vi.fn()}
        canMoveUp={false}
        canMoveDown={false}
        onMovePin={vi.fn()}
      />,
    );

    expect(screen.getByText(/Anime repository/)).toBeInTheDocument();
    expect(screen.queryByText(/Extension engine|Aniyomi|Mihon|Keiyoushi/i)).toBeNull();
    expect(screen.queryByText(/Version unavailable/i)).toBeNull();
  });
});

describe('EnginesPanel unified card', () => {
  it('renders both Manga and Anime engines in one tablist with live statuses and switches panels', async () => {
    api.getSuwayomiSettings.mockResolvedValue({ mode: 'built-in', enabled: true, url: null });
    api.getExtensionEngine.mockResolvedValue({
      state: 'running',
      supported: true,
      installed: { server: 'v1.1.1', runtime: '21' },
      download: null,
      error: null,
      lastLines: [],
      diskBytes: 1024,
      startWithServer: true,
      memoryMb: 512,
      update: null,
      licenses: [],
      cloudflareBypass: {
        supported: false,
        installed: null,
        running: false,
        downloadBytes: null,
        error: null,
        license: { name: 'FlareSolverr', license: 'MIT', url: 'https://example.test' },
      },
    });
    api.getAnimeEngine.mockResolvedValue({
      state: 'stopped',
      supported: true,
      external: false,
      version: '0.2.0',
      download: null,
      error: null,
      lastLines: [],
      diskBytes: 2048,
      startWithServer: false,
      repository: 'org/anime-engine',
      licenses: [],
    });

    const user = userEvent.setup();
    render(<EnginesPanel />);

    const tablist = screen.getByRole('tablist', { name: 'Extension engines' });
    expect(tablist).toBeInTheDocument();

    const mangaTab = screen.getByRole('tab', { name: /Manga engine/ });
    const animeTab = screen.getByRole('tab', { name: /Anime engine/ });

    expect(mangaTab).toHaveAttribute('aria-selected', 'true');
    expect(animeTab).toHaveAttribute('aria-selected', 'false');
    expect(screen.queryByText(/Keiyoushi|Mihon|Aniyomi/i)).toBeNull();
    expect(screen.getByTestId('manga-engine-body')).toBeInTheDocument();
    expect(screen.queryByTestId('anime-engine-body')).toBeNull();

    // Live status badges update once queries resolve
    expect(await screen.findByText('Running')).toBeInTheDocument();
    expect(await screen.findByText('Stopped')).toBeInTheDocument();

    await user.click(animeTab);
    expect(animeTab).toHaveAttribute('aria-selected', 'true');
    expect(mangaTab).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByTestId('anime-engine-body')).toBeInTheDocument();
    expect(screen.queryByTestId('manga-engine-body')).toBeNull();
  });

  it('shows Off and External statuses accurately', async () => {
    api.getSuwayomiSettings.mockResolvedValue({ mode: 'off', enabled: false, url: null });
    api.getAnimeEngine.mockResolvedValue({
      state: 'running',
      supported: true,
      external: true,
      version: null,
      download: null,
      error: null,
      lastLines: [],
      diskBytes: 0,
      startWithServer: null,
      repository: 'org/anime-engine',
      licenses: [],
    });

    render(<EnginesPanel />);

    expect(await screen.findByText('Off')).toBeInTheDocument();
    expect(await screen.findByText('External')).toBeInTheDocument();
    expect(api.getExtensionEngine).not.toHaveBeenCalled();
  });
});

describe('SettingsSearch engine entries', () => {
  it.each([
    'Extension engines',
    'Extension engine',
    'Manga engine',
    'Anime engine',
    'External server',
  ])('maps "%s" to the extensions section', async (query) => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<SettingsSearch query={query} onSelect={onSelect} />);
    const buttons = screen.getAllByRole('button');
    expect(buttons.length).toBeGreaterThan(0);
    await user.click(buttons[0]);
    expect(onSelect).toHaveBeenCalledWith('extensions', expect.any(String));
  });
});
