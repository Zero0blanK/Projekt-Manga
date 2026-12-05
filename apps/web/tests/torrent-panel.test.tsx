import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { CONTENT_KIND_VALUES } from '@projekt-manga/types';

const getTorrentSettings = vi.fn();
const updateTorrentSettings = vi.fn();
const testTorrentEngine = vi.fn();
const getTorrentStatus = vi.fn();
const listTorrentIndexers = vi.fn();
const createTorrentIndexer = vi.fn();
const updateTorrentIndexer = vi.fn();
const deleteTorrentIndexer = vi.fn();

const testQueryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
const invalidateQueriesSpy = vi.spyOn(testQueryClient, 'invalidateQueries');

vi.mock('@projekt-manga/api-client', () => ({
  buildInstalledExtensionIconUrl: (id: string) => `/api/extensions/${id}/icon`,
  getTorrentSettings: (...args: unknown[]) => getTorrentSettings(...args),
  updateTorrentSettings: (...args: unknown[]) => updateTorrentSettings(...args),
  testTorrentEngine: (...args: unknown[]) => testTorrentEngine(...args),
  getTorrentStatus: (...args: unknown[]) => getTorrentStatus(...args),
  listTorrentIndexers: (...args: unknown[]) => listTorrentIndexers(...args),
  createTorrentIndexer: (...args: unknown[]) => createTorrentIndexer(...args),
  updateTorrentIndexer: (...args: unknown[]) => updateTorrentIndexer(...args),
  deleteTorrentIndexer: (...args: unknown[]) => deleteTorrentIndexer(...args),
}));

vi.mock('@/hooks/use-confirm', () => ({
  useConfirm: () => ({ confirm: async () => true, dialog: null }),
}));

vi.mock('@/lib/query-client', () => ({
  queryClient: testQueryClient,
  queryKeys: { sources: ['sources'] },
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

const { TorrentPanel } = await import('@/components/settings/torrent-panel');
const { InstalledSourceCard } = await import('@/components/discover/installed-source-card');

const DEFAULT_KIND = CONTENT_KIND_VALUES[CONTENT_KIND_VALUES.length - 1] ?? CONTENT_KIND_VALUES[0];

describe('TorrentPanel settings UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testQueryClient.clear();
    getTorrentSettings.mockResolvedValue({
      torrserver_url: '',
      has_auth: false,
      username: null,
      allow_local_indexers: false,
    });
    getTorrentStatus.mockResolvedValue({
      engine: 'unconfigured',
      connected: false,
      version: null,
      error: null,
      indexer_count: 0,
      enabled_indexer_count: 0,
    });
    listTorrentIndexers.mockResolvedValue([]);
  });

  afterEach(cleanup);

  it('saves TorrServer settings with Basic Auth, tests connection, and clears the password input', async () => {
    const user = userEvent.setup();
    const savedResponse = {
      torrserver_url: 'http://127.0.0.1:8090',
      has_auth: true,
      username: 'torr',
      allow_local_indexers: false,
    };
    updateTorrentSettings.mockImplementation(async () => {
      getTorrentSettings.mockResolvedValue(savedResponse);
      return savedResponse;
    });
    testTorrentEngine.mockResolvedValue({
      engine: 'torrserver',
      connected: true,
      version: 'MatriX.134',
      error: null,
      indexer_count: 0,
      enabled_indexer_count: 0,
    });

    render(<TorrentPanel />);

    const urlInput = await screen.findByLabelText('TorrServer URL');
    await user.type(urlInput, 'http://127.0.0.1:8090');
    await user.type(screen.getByLabelText('TorrServer username (optional)'), 'torr');
    await user.type(screen.getByLabelText('TorrServer password (optional)'), 'secret-pass');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(updateTorrentSettings).toHaveBeenCalledWith({
        torrserver_url: 'http://127.0.0.1:8090',
        username: 'torr',
        password: 'secret-pass',
        allow_local_indexers: false,
      }),
    );

    await screen.findByText(/Connected to TorrServer \(MatriX\.134\)/);
    expect(screen.getByLabelText('TorrServer password (optional)')).toHaveValue('');
    expect(document.body.textContent).not.toContain('secret-pass');
    expect(invalidateQueriesSpy).toHaveBeenCalledWith({ queryKey: ['sources'] });

    // Explicit Test connection button triggers testTorrentEngine again
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    await waitFor(() => expect(testTorrentEngine).toHaveBeenCalledTimes(2));
  });

  it('adds, toggles, and deletes Torznab/RSS indexers', async () => {
    const user = userEvent.setup();
    const existingIndexer = {
      id: 'idx1',
      name: 'My Prowlarr',
      url: 'http://127.0.0.1:9696/1/api',
      format: 'torznab' as const,
      kind: DEFAULT_KIND,
      lang: 'en',
      isNSFW: false,
      enabled: true,
      has_api_key: true,
      created_at: '2026-01-01T00:00:00.000Z',
    };
    listTorrentIndexers.mockResolvedValue([existingIndexer]);
    createTorrentIndexer.mockResolvedValue({
      ...existingIndexer,
      id: 'idx2',
      name: 'Custom RSS',
      url: 'https://feeds.example.org/rss.xml',
    });
    updateTorrentIndexer.mockResolvedValue({ ...existingIndexer, enabled: false });
    deleteTorrentIndexer.mockResolvedValue(null);

    render(<TorrentPanel />);

    await screen.findByText('My Prowlarr');
    expect(screen.getByText('API key saved')).toBeInTheDocument();

    // Add a new indexer
    await user.type(screen.getByLabelText('Indexer name'), 'Custom RSS');
    await user.type(screen.getByLabelText('Indexer URL'), 'https://feeds.example.org/rss.xml');
    await user.type(screen.getByLabelText('API key (optional)'), 'my-key');
    await user.click(screen.getByRole('button', { name: 'Add indexer' }));

    await waitFor(() =>
      expect(createTorrentIndexer).toHaveBeenCalledWith({
        name: 'Custom RSS',
        url: 'https://feeds.example.org/rss.xml',
        format: 'torznab',
        kind: DEFAULT_KIND,
        lang: 'en',
        isNSFW: false,
        enabled: true,
        api_key: 'my-key',
      }),
    );

    // Toggle existing indexer off
    await user.click(screen.getByRole('switch', { name: 'Enable My Prowlarr' }));
    await waitFor(() =>
      expect(updateTorrentIndexer).toHaveBeenCalledWith('idx1', { enabled: false }),
    );

    // Delete existing indexer
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(deleteTorrentIndexer).toHaveBeenCalledWith('idx1'));
  });
});

describe('InstalledSourceCard for torrent sources', () => {
  afterEach(cleanup);

  it('displays Torrent label instead of Version unavailable for provider="torrent"', () => {
    render(
      <InstalledSourceCard
        source={{
          id: 'torrent-abc123',
          name: 'Local Torznab',
          lang: 'en',
          base_url: 'http://127.0.0.1:9696',
          isNSFW: false,
          provider: 'torrent',
          kind: DEFAULT_KIND,
          accent: '#123456',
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

    expect(screen.getByText(/Torrent/)).toBeInTheDocument();
    expect(screen.queryByText(/Version unavailable/)).toBeNull();
  });
});
