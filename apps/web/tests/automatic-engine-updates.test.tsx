import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type {
  AnimeEngineStatus,
  ExtensionEngineStatus,
  SuwayomiSettings,
} from '@projekt-manga/api-client';
import { queryClient } from '@/lib/query-client';

const api = vi.hoisted(() => ({
  getAnimeEngine: vi.fn<() => Promise<AnimeEngineStatus>>(),
  getExtensionEngine: vi.fn<() => Promise<ExtensionEngineStatus>>(),
  getSuwayomiSettings: vi.fn<() => Promise<SuwayomiSettings>>(),
}));

const toastMock = vi.hoisted(() => vi.fn());
const showNotificationMock = vi.hoisted(() => vi.fn(() => true));
const pushMock = vi.hoisted(() => vi.fn());
const settingsMap = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock('@projekt-manga/api-client', () => api);
vi.mock('@/hooks/use-toast', () => ({ toast: toastMock }));
vi.mock('@/lib/window-notification', () => ({
  defaultDesktopNotificationsEnabled: () => false,
  showWindowNotification: showNotificationMock,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: pushMock }) }));
vi.mock('@/lib/app-store', () => ({
  useSetting: (key: string, fallback: unknown) =>
    key in settingsMap.current ? settingsMap.current[key] : fallback,
}));
vi.mock('@/components/settings/extension-engine', () => ({
  ExtensionEngine: () => <div>ExtensionEnginePanel</div>,
}));
vi.mock('@/components/settings/anime-engine', () => ({
  AnimeEngine: () => <div>AnimeEnginePanel</div>,
}));

const { AutomaticEngineUpdates } = await import('@/components/automatic-engine-updates');
const { EnginesPanel } = await import('@/components/settings/engines-panel');

const animeBase = (overrides: Partial<AnimeEngineStatus> = {}): AnimeEngineStatus => ({
  state: 'running',
  supported: true,
  external: false,
  version: 'v0.3.0',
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

const mangaBase = (overrides: Partial<ExtensionEngineStatus> = {}): ExtensionEngineStatus => ({
  state: 'running',
  supported: true,
  installed: { server: 'v2.0.0', runtime: '21.0.11+9' },
  download: null,
  update: null,
  error: null,
  lastLines: [],
  diskBytes: 200 * 1024 * 1024,
  memoryMb: 1024,
  startWithServer: true,
  licenses: [],
  cloudflareBypass: {
    supported: false,
    installed: null,
    running: false,
    error: null,
    downloadBytes: null,
    license: { name: 'FlareSolverr', license: 'MIT', url: 'https://example.com' },
  },
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  window.sessionStorage.clear();
  settingsMap.current = {};
});

afterEach(cleanup);

describe('AutomaticEngineUpdates & EnginesPanel update notifications', () => {
  it('notifies once per discovered anime engine update and sends desktop notification when enabled', async () => {
    settingsMap.current = { notifyDesktop: true };
    api.getAnimeEngine.mockResolvedValue(
      animeBase({
        update: {
          version: 'v0.3.1',
          runtime: '21.0.11+9',
          downloadBytes: 489 * 1024,
          incremental: true,
        },
      }),
    );
    api.getSuwayomiSettings.mockResolvedValue({ mode: 'off', url: null });

    const { rerender } = render(<AutomaticEngineUpdates />);

    await waitFor(() => expect(toastMock).toHaveBeenCalledTimes(1));
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'ProMa-Engines v0.3.1 available',
        description: '489 KB quick update ready in Settings.',
      }),
    );
    expect(showNotificationMock).toHaveBeenCalledWith({
      title: 'ProMa-Engines v0.3.1 available',
      body: '489 KB quick update ready in Settings.',
      tag: 'anime-engine-update',
      destination: '/settings#extensions',
    });

    // Re-rendering in the same session does not nag again for the same offer.
    rerender(<AutomaticEngineUpdates />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(toastMock).toHaveBeenCalledTimes(1);
  });

  it('notifies when the built-in manga engine has an update and highlights the tab in EnginesPanel', async () => {
    api.getAnimeEngine.mockResolvedValue(animeBase());
    api.getSuwayomiSettings.mockResolvedValue({ mode: 'built-in', url: null });
    api.getExtensionEngine.mockResolvedValue(
      mangaBase({ update: { server: 'v2.1.0', runtime: '21.0.11+9' } }),
    );

    render(
      <>
        <AutomaticEngineUpdates />
        <EnginesPanel />
      </>,
    );

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Manga engine v2.1.0 available',
        }),
      ),
    );
    expect(await screen.findByText('Update available')).toBeInTheDocument();
  });
});
