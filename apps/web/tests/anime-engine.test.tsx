import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AnimeEngineStatus } from '@projekt-manga/api-client';
import { queryClient } from '@/lib/query-client';

const api = vi.hoisted(() => ({
  getAnimeEngine: vi.fn<() => Promise<AnimeEngineStatus>>(),
  installAnimeEngine: vi.fn<() => Promise<AnimeEngineStatus>>(),
  cancelAnimeEngineInstall: vi.fn<() => Promise<AnimeEngineStatus>>(),
  checkAnimeEngineUpdates: vi.fn<() => Promise<AnimeEngineStatus>>(),
  updateAnimeEngine: vi.fn<() => Promise<AnimeEngineStatus>>(),
  startAnimeEngine: vi.fn<() => Promise<AnimeEngineStatus>>(),
  stopAnimeEngine: vi.fn<() => Promise<AnimeEngineStatus>>(),
  removeAnimeEngine: vi.fn<() => Promise<AnimeEngineStatus>>(),
  setAnimeEngineStartWithServer: vi.fn<() => Promise<AnimeEngineStatus>>(),
}));

vi.mock('@projekt-manga/api-client', () => api);
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }));

const { AnimeEngine } = await import('@/components/settings/anime-engine');

const baseStatus = (overrides: Partial<AnimeEngineStatus> = {}): AnimeEngineStatus => ({
  state: 'running',
  supported: true,
  external: false,
  version: 'v0.1.0',
  runtime: '21.0.11+9',
  update: null,
  download: null,
  error: null,
  lastLines: [],
  diskBytes: 180 * 1024 * 1024,
  startWithServer: true,
  repository: 'Zero0blanK/projektmanga-anime-engine',
  licenses: [],
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
});

afterEach(cleanup);

describe('AnimeEngine update check', () => {
  it('shows "You have the latest versions." when Check for updates finds no newer release', async () => {
    const current = baseStatus();
    api.getAnimeEngine.mockResolvedValue(current);
    api.checkAnimeEngineUpdates.mockResolvedValue(current);

    const user = userEvent.setup();
    render(<AnimeEngine />);

    const checkBtn = await screen.findByRole('button', { name: 'Check for updates' });
    await user.click(checkBtn);

    expect(api.checkAnimeEngineUpdates).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('You have the latest versions.')).toBeInTheDocument();
  });

  it('offers Update to <version> when Check for updates finds a newer release and triggers updateAnimeEngine', async () => {
    const initial = baseStatus();
    const offered = baseStatus({ update: { version: 'v0.2.0', runtime: '21.0.11+9' } });
    const downloading = baseStatus({
      state: 'downloading',
      download: { step: 'engine', received: 50, total: 100 },
    });

    api.getAnimeEngine
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(offered)
      .mockResolvedValue(downloading);
    api.checkAnimeEngineUpdates.mockResolvedValue(offered);
    api.updateAnimeEngine.mockResolvedValue(downloading);

    const user = userEvent.setup();
    render(<AnimeEngine />);

    await user.click(await screen.findByRole('button', { name: 'Check for updates' }));
    const updateBtn = await screen.findByRole('button', { name: 'Update to v0.2.0' });
    await user.click(updateBtn);

    expect(api.updateAnimeEngine).toHaveBeenCalledTimes(1);
  });

  it('shows the incremental download size on the update button when provided', async () => {
    const offered = baseStatus({
      update: {
        version: 'v0.3.1',
        runtime: '21.0.11+9',
        downloadBytes: 320 * 1024,
        incremental: true,
      },
    });
    api.getAnimeEngine.mockResolvedValue(offered);

    render(<AnimeEngine />);
    expect(
      await screen.findByRole('button', { name: 'Update to v0.3.1 (320 KB)' }),
    ).toBeInTheDocument();
  });
});
