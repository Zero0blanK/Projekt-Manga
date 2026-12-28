import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({
  getSuwayomiSettings: vi.fn(),
  getExtensionEngine: vi.fn(),
  getAnimeEngine: vi.fn(),
}));

const capabilitiesMock = vi.hoisted(() => ({
  value: {
    capabilities: { latest: true, languageFilter: false } as
      { latest: boolean; languageFilter: boolean } | undefined,
    loading: false,
  },
}));

vi.mock('@projekt-manga/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@projekt-manga/api-client')>()),
  ...api,
}));
vi.mock('@/lib/source-health-status', () => ({ useSourceHealthStatus: () => 'ok' }));
vi.mock('@/lib/extensions-store', () => ({ extensionActions: { install: vi.fn() } }));
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));
vi.mock('@/lib/library-store', () => ({
  useSourceCapabilities: () => capabilitiesMock.value,
  useSourceFilters: () => ({ filters: [] }),
}));
vi.mock('@/lib/source-display-language', () => ({
  useSourceDisplayLanguage: () => ['all', vi.fn()],
  parseDisplayLanguageList: () => [],
  sourceLanguageFilter: () => null,
}));
vi.mock('@/components/settings/extension-engine', () => ({
  ExtensionEngine: () => <div data-testid="manga-engine-body">Manga engine controls</div>,
}));
vi.mock('@/components/settings/anime-engine', () => ({
  AnimeEngine: () => <div data-testid="anime-engine-body">Anime engine controls</div>,
}));

const { InstalledSourceCard } = await import('@/components/discover/installed-source-card');
const { EnginesPanel } = await import('@/components/settings/engines-panel');
const { SettingsSearch } = await import('@/components/settings/settings-search');
const { queryClient } = await import('@/lib/query-client');

beforeEach(() => {
  queryClient.clear();
  api.getSuwayomiSettings.mockReset();
  api.getExtensionEngine.mockReset();
  api.getAnimeEngine.mockReset();
  capabilitiesMock.value = {
    capabilities: { latest: true, languageFilter: false },
    loading: false,
  };
});

afterEach(cleanup);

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
        onOpenOptions={vi.fn()}
      />,
    );

    expect(screen.getByRole('heading', { level: 3, name: 'HiAnime' })).toBeInTheDocument();
    expect(screen.getByText('@yuzono')).toBeInTheDocument();
    expect(screen.getByText('English')).toBeInTheDocument();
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

  it('shows the Latest button label immediately while capabilities are still loading, and hides it only when explicitly unsupported', () => {
    capabilitiesMock.value = { capabilities: undefined, loading: true };
    const { rerender } = render(
      <InstalledSourceCard
        source={{
          id: 'suwayomi-1',
          name: 'Sample Source',
          lang: 'en',
          isNSFW: false,
          accent: '#6366f1',
        }}
        pinned={false}
        privateReading={false}
        onTogglePin={vi.fn()}
        onOpenOptions={vi.fn()}
      />,
    );

    expect(screen.getByRole('link', { name: 'Latest' })).toHaveAttribute(
      'href',
      '/discover/latest?source=suwayomi-1&kind=manga',
    );

    capabilitiesMock.value = {
      capabilities: { latest: false, languageFilter: false },
      loading: false,
    };
    rerender(
      <InstalledSourceCard
        source={{
          id: 'suwayomi-1',
          name: 'Sample Source',
          lang: 'en',
          isNSFW: false,
          accent: '#6366f1',
        }}
        pinned={false}
        privateReading={false}
        onTogglePin={vi.fn()}
        onOpenOptions={vi.fn()}
      />,
    );
    expect(screen.queryByRole('link', { name: 'Latest' })).toBeNull();
  });
});

describe('EnginesPanel unified ProMa-Engines card', () => {
  it('renders ProMa-Engines as one primary card and collapses External Suwayomi when off', async () => {
    api.getSuwayomiSettings.mockResolvedValue({ mode: 'off', enabled: false, url: null });
    api.getAnimeEngine.mockResolvedValue({
      state: 'running',
      supported: true,
      external: false,
      version: '0.4.0',
      runtime: 'rust-proma-engines',
      download: null,
      error: null,
      lastLines: [],
      diskBytes: 2048,
      startWithServer: true,
      repository: 'Zero0blanK/ProMa-Engines',
      licenses: [],
    });

    const user = userEvent.setup();
    render(<EnginesPanel />);

    expect(screen.getByRole('region', { name: 'ProMa-Engines' })).toBeInTheDocument();
    expect(screen.getByTestId('anime-engine-body')).toBeInTheDocument();
    expect(await screen.findByText('Running')).toBeInTheDocument();
    expect(screen.getByText('Rust host')).toBeInTheDocument();
    expect(await screen.findByText('Off')).toBeInTheDocument();
    expect(api.getExtensionEngine).not.toHaveBeenCalled();

    // External Suwayomi server is collapsed by default when mode is 'off'
    const suwayomiToggle = screen.getByRole('button', { name: /External Suwayomi server/ });
    expect(suwayomiToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('manga-engine-body')).toBeNull();

    // Expanding it reveals the optional Suwayomi controls
    await user.click(suwayomiToggle);
    expect(suwayomiToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('manga-engine-body')).toBeInTheDocument();
  });

  it('auto-expands the Suwayomi section when built-in or external Suwayomi is active', async () => {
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
      version: '0.4.0',
      download: null,
      error: null,
      lastLines: [],
      diskBytes: 2048,
      startWithServer: false,
      repository: 'Zero0blanK/ProMa-Engines',
      licenses: [],
    });

    render(<EnginesPanel />);

    expect(await screen.findByText('Stopped')).toBeInTheDocument();
    expect(await screen.findByText('Running')).toBeInTheDocument();
    const suwayomiToggle = screen.getByRole('button', { name: /External Suwayomi server/ });
    expect(suwayomiToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('manga-engine-body')).toBeInTheDocument();
  });

  it('shows External status when ProMa-Engines is configured externally', async () => {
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
      repository: 'Zero0blanK/ProMa-Engines',
      licenses: [],
    });

    render(<EnginesPanel />);

    expect(await screen.findByText('External')).toBeInTheDocument();
    expect(await screen.findByText('Off')).toBeInTheDocument();
    expect(api.getExtensionEngine).not.toHaveBeenCalled();
  });
});

describe('SettingsSearch engine entries', () => {
  it('maps "ProMa-Engines" and "Anime engine" to the extensions section', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<SettingsSearch query="ProMa-Engines" onSelect={onSelect} />);
    const buttons = screen.getAllByRole('button');
    expect(buttons.length).toBeGreaterThan(0);
    await user.click(buttons[0]);
    expect(onSelect).toHaveBeenCalledWith('extensions', expect.any(String));
  });
});
