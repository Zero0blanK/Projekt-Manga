import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

interface LibraryEntry {
  id: string;
  source: string;
  slug: string;
  title: string;
}

const {
  runLibraryUpdate,
  isLibraryUpdateRunning,
  cancelLibraryUpdate,
  setSetting,
  refresh,
  settings,
  libraryState,
  showingSaved,
  toast,
} = vi.hoisted(() => ({
  runLibraryUpdate: vi.fn(),
  isLibraryUpdateRunning: vi.fn(),
  cancelLibraryUpdate: vi.fn(),
  setSetting: vi.fn((key: string, value: unknown) => {
    settings[key] = value;
  }),
  refresh: vi.fn(),
  settings: {} as Record<string, unknown>,
  libraryState: {
    manga: [] as LibraryEntry[],
    loading: false,
    filling: false,
    fetching: false,
    /** A first load that stopped part-way: only its first pages are on screen. */
    partial: false,
  },
  showingSaved: { value: false },
  toast: vi.fn(),
}));

const shelf = {};

vi.mock('@/lib/library-store', () => ({
  useMangaLibrary: () => ({
    manga: libraryState.manga,
    loading: libraryState.loading,
    filling: libraryState.filling,
    fetching: libraryState.fetching,
    refresh,
  }),
  useLibraryState: () => ({ shelf }),
}));
vi.mock('@/lib/offline-library', () => ({
  isShowingSavedLibrary: () => showingSaved.value,
  isLibraryFilling: () => libraryState.partial,
}));
vi.mock('@/lib/library-update', () => ({
  entriesInGlobalUpdate: (entries: LibraryEntry[]) => entries,
  useGlobalUpdateRules: () => ({}),
  dueForSmartUpdate: (entries: LibraryEntry[]) => entries,
  UPDATE_SETTING: { smartUpdate: 'smartLibraryUpdate' },
}));
vi.mock('@/lib/run-library-update', () => ({
  runLibraryUpdate,
  isLibraryUpdateRunning,
  cancelLibraryUpdate,
  useLibraryUpdateProgress: () => null,
}));
vi.mock('@/lib/session-resource', () => ({
  useCurrentUser: () => ({ user: { id: 'user-1' }, loading: false }),
}));
vi.mock('@/lib/app-store', () => ({
  actions: { setSetting },
  useAppState: (
    selector: (state: {
      settings: Record<string, unknown>;
      categoryMembers: Record<string, string[]>;
    }) => unknown,
  ) => selector({ settings, categoryMembers: {} }),
  useSetting: (key: string, fallback: unknown) =>
    key === 'automaticLibraryUpdates' ? true : (settings[key] ?? fallback),
  useNumberSetting: (_key: string, fallback: number) => fallback,
}));
vi.mock('@/hooks/use-toast', () => ({ toast }));

const { AutomaticLibraryUpdates } = await import('@/components/automatic-library-updates');
const { UpdateLibraryButton } = await import('@/components/library/update-library-button');

function makeTitles(count: number): LibraryEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `manga-${idx + 1}`,
    source: 'source-a',
    slug: `slug-${idx + 1}`,
    title: `Title ${idx + 1}`,
  }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
  vi.clearAllMocks();
  for (const key of Object.keys(settings)) delete settings[key];
  libraryState.manga = [];
  libraryState.loading = false;
  libraryState.filling = false;
  libraryState.fetching = false;
  libraryState.partial = false;
  showingSaved.value = false;
  isLibraryUpdateRunning.mockReturnValue(false);
  runLibraryUpdate.mockResolvedValue({
    found: 0,
    failed: [],
    foundBySource: {},
    foundByManga: {},
    failedBySource: {},
    cancelled: false,
  });
});

afterEach(() => vi.useRealTimers());

describe('Launch auto-update waits for full library', () => {
  it('does not run on the first 60 titles while filling is true, and checks all titles once filling completes', async () => {
    const firstPage = makeTitles(60);
    const fullLibrary = makeTitles(120);

    // Progressive first page has arrived, so loading=false while filling=true.
    libraryState.manga = firstPage;
    libraryState.loading = false;
    libraryState.filling = true;
    libraryState.fetching = true;

    const view = render(<AutomaticLibraryUpdates />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(runLibraryUpdate).not.toHaveBeenCalled();

    // Remaining pages finish loading.
    libraryState.manga = fullLibrary;
    libraryState.filling = false;
    libraryState.fetching = false;
    view.rerender(<AutomaticLibraryUpdates />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(runLibraryUpdate).toHaveBeenCalledTimes(1);
    expect(runLibraryUpdate.mock.calls[0][0]).toHaveLength(120);
    view.unmount();
  });

  it('does not run on a first page left by a load that stopped part-way', async () => {
    // The fill was cut short and its retry failed: nothing is fetching any more.
    libraryState.manga = makeTitles(60);
    libraryState.partial = true;

    const view = render(<AutomaticLibraryUpdates />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(runLibraryUpdate).not.toHaveBeenCalled();

    libraryState.manga = makeTitles(120);
    libraryState.partial = false;
    view.rerender(<AutomaticLibraryUpdates />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(runLibraryUpdate.mock.calls[0][0]).toHaveLength(120);
    view.unmount();
  });

  it('waits while a saved offline snapshot is being refreshed by the server', async () => {
    const savedCopy = makeTitles(60);
    const freshCopy = makeTitles(95);

    showingSaved.value = true;
    libraryState.manga = savedCopy;
    libraryState.loading = false;
    libraryState.filling = false;
    libraryState.fetching = true;

    const view = render(<AutomaticLibraryUpdates />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(runLibraryUpdate).not.toHaveBeenCalled();

    showingSaved.value = false;
    libraryState.manga = freshCopy;
    libraryState.fetching = false;
    view.rerender(<AutomaticLibraryUpdates />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(runLibraryUpdate).toHaveBeenCalledTimes(1);
    expect(runLibraryUpdate.mock.calls[0][0]).toHaveLength(95);
    view.unmount();
  });

  it('checks only the library it sits in', async () => {
    libraryState.manga = makeTitles(3).map((entry, index) =>
      index === 0 ? { ...entry, kind: 'anime' as const } : entry,
    );
    render(<UpdateLibraryButton kind="anime" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Update library' }));
    });
    expect(runLibraryUpdate.mock.calls[0][0].map((entry: LibraryEntry) => entry.id)).toEqual([
      libraryState.manga[0].id,
    ]);
  });

  it('disables UpdateLibraryButton with a loading title while filling is true', async () => {
    libraryState.manga = makeTitles(60);
    libraryState.filling = true;
    libraryState.fetching = true;

    const view = render(<UpdateLibraryButton />);
    const button = screen.getByRole('button', { name: 'Loading full library…' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'Loading full library…');

    fireEvent.click(button);
    expect(runLibraryUpdate).not.toHaveBeenCalled();

    libraryState.manga = makeTitles(120);
    libraryState.filling = false;
    libraryState.fetching = false;
    view.rerender(<UpdateLibraryButton />);

    const readyButton = screen.getByRole('button', { name: 'Update library' });
    expect(readyButton).not.toBeDisabled();
    expect(readyButton).toHaveAttribute('title', 'Update library');

    await act(async () => {
      fireEvent.click(readyButton);
    });
    expect(runLibraryUpdate).toHaveBeenCalledTimes(1);
    expect(runLibraryUpdate.mock.calls[0][0]).toHaveLength(120);
    view.unmount();
  });
});
