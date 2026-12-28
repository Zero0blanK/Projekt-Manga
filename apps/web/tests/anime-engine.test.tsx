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
  setAnimeEngineAutoUpdate: vi.fn<() => Promise<AnimeEngineStatus>>(),
  saveAnimeEngineSolverSettings: vi.fn<() => Promise<AnimeEngineStatus>>(),
  installAnimeEngineSolver: vi.fn<() => Promise<AnimeEngineStatus>>(),
  uninstallAnimeEngineSolver: vi.fn<() => Promise<AnimeEngineStatus>>(),
  testAnimeEngineSolver: vi.fn(),
}));

const toast = vi.hoisted(() => vi.fn());
vi.mock('@projekt-manga/api-client', () => api);
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }));
vi.mock('@/hooks/use-toast', () => ({ toast }));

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
  repository: 'Zero0blanK/ProMa-Engines',
  licenses: [],
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
});

afterEach(cleanup);

describe('AnimeEngine update check', () => {
  it('shows a toast when Check for updates finds no newer release instead of inline text', async () => {
    const current = baseStatus();
    api.getAnimeEngine.mockResolvedValue(current);
    api.checkAnimeEngineUpdates.mockResolvedValue(current);

    const user = userEvent.setup();
    render(<AnimeEngine />);

    const checkBtn = await screen.findByRole('button', { name: 'Check for updates' });
    await user.click(checkBtn);

    expect(api.checkAnimeEngineUpdates).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith({ description: 'You have the latest versions.' });
    expect(screen.queryByText('You have the latest versions.')).toBeNull();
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

  it('displays Rust host runtime, repository attribution, and license credits', async () => {
    api.getAnimeEngine.mockResolvedValue(
      baseStatus({
        version: 'v0.4.0',
        runtime: 'rust-proma-engines',
        licenses: [
          {
            name: 'ProMa-Engines',
            license: 'MPL-2.0',
            url: 'https://github.com/Zero0blanK/ProMa-Engines/blob/main/LICENSE',
          },
          {
            name: 'Suwayomi-Server',
            license: 'MPL-2.0',
            url: 'https://github.com/Suwayomi/Suwayomi-Server',
          },
        ],
      }),
    );

    render(<AnimeEngine />);

    expect(await screen.findByText('Rust host · 0 MB Java idle')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Zero0blanK/ProMa-Engines' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Suwayomi-Server' })).toBeInTheDocument();
  });

  it('switches between Off, FlareSolverr, and Byparr and tests Byparr connectivity', async () => {
    const solverBase = {
      provider: 'off' as const,
      flareSolverrMode: 'managed' as const,
      flareSolverrUrl: 'http://127.0.0.1:8191',
      byparrUrl: 'http://127.0.0.1:8191',
      timeoutSecs: 120,
      asResponseFallback: true,
      managedFlareSolverr: {
        supported: true,
        installed: null,
        running: false,
        downloading: false,
        downloadBytes: 378_000_000,
        error: null,
        license: {
          name: 'FlareSolverr',
          license: 'MIT',
          url: 'https://github.com/FlareSolverr/FlareSolverr/blob/master/LICENSE',
        },
      },
      byparr: {
        defaultUrl: 'http://127.0.0.1:8191',
        license: {
          name: 'Byparr',
          license: 'MIT',
          url: 'https://github.com/ThePhaseless/Byparr/blob/main/LICENSE',
        },
      },
    };
    const withOff = baseStatus({ cloudflareBypass: solverBase });
    const withByparr = baseStatus({
      cloudflareBypass: { ...solverBase, provider: 'byparr' },
    });

    api.getAnimeEngine.mockResolvedValueOnce(withOff).mockResolvedValue(withByparr);
    api.saveAnimeEngineSolverSettings.mockResolvedValue(withByparr);
    api.testAnimeEngineSolver.mockResolvedValue({
      ok: true,
      url: 'http://127.0.0.1:8191',
      detectedProvider: 'byparr',
      version: '2.1.0',
      message: 'Byparr is working!',
      latencyMs: 38,
      warning: null,
    });

    const user = userEvent.setup();
    render(<AnimeEngine />);

    const byparrRadio = await screen.findByRole('radio', { name: 'Byparr' });
    await user.click(byparrRadio);

    expect(api.saveAnimeEngineSolverSettings).toHaveBeenCalledWith({ provider: 'byparr' });

    const testBtn = await screen.findByRole('button', { name: 'Test connection' });
    await user.click(testBtn);

    expect(api.testAnimeEngineSolver).toHaveBeenCalledWith(
      { provider: 'byparr', url: 'http://127.0.0.1:8191' },
      expect.objectContaining({ aborted: false }),
    );
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent(/Connected to byparr v2\.1\.0/);

    api.testAnimeEngineSolver.mockReturnValueOnce(new Promise(() => {}));
    await user.click(testBtn);
    const signal = api.testAnimeEngineSolver.mock.calls.at(-1)?.[1];
    await user.click(await screen.findByRole('button', { name: 'Cancel test' }));
    expect(signal.aborted).toBe(true);
    expect(screen.queryByText(/Connected to byparr/)).toBeNull();
  });
});
