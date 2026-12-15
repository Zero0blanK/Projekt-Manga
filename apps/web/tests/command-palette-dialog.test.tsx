import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Manga } from '@/lib/manga-data';

const { push, library, updateLibrary } = vi.hoisted(() => ({
  push: vi.fn(),
  library: [] as Manga[],
  updateLibrary: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));
vi.mock('@/lib/library-store', () => ({
  useMangaLibrary: () => ({ manga: library }),
}));
vi.mock('@/components/library/update-library-button', () => ({
  useUpdateLibrary: () => ({ updateLibrary, running: false, titleCount: library.length }),
}));

import CommandPaletteDialog from '@/components/command-palette-dialog';

const makeTitle = (overrides: Partial<Manga>): Manga =>
  ({
    id: 'm1',
    slug: 'm1',
    title: 'Sample Manga',
    kind: 'manga',
    source: 'src',
    authors: null,
    artists: null,
    groups: null,
    chapters: 10,
    latestChapter: '10',
    latestChapterNum: 10,
    updatedAt: new Date().toISOString(),
    status: 'Ongoing',
    tags: [],
    color: '',
    accent: '',
    synopsis: '',
    rating: null,
    thumbnailUrl: null,
    inLibrary: true,
    ...overrides,
  }) as Manga;

const originalResizeObserver = globalThis.ResizeObserver;
const originalScrollIntoView = Element.prototype.scrollIntoView;

beforeEach(() => {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView = vi.fn();
  push.mockReset();
  updateLibrary.mockReset();
  library.splice(
    0,
    library.length,
    makeTitle({ id: 'manga-1', title: 'Vagabond', kind: 'manga' }),
    makeTitle({ id: 'anime-1', title: 'Frieren', kind: 'anime' }),
  );
});

afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = originalResizeObserver;
  Element.prototype.scrollIntoView = originalScrollIntoView;
});

describe('CommandPaletteDialog', () => {
  it('renders an accessible dialog with Bookmarks in Go to and routes manga vs anime via titleHref', async () => {
    const user = userEvent.setup();
    const setOpen = vi.fn();

    render(<CommandPaletteDialog open={true} setOpen={setOpen} />);

    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeInTheDocument();

    await user.click(screen.getByText('Bookmarks'));
    expect(push).toHaveBeenCalledWith('/bookmarks');

    await user.click(screen.getByText('Vagabond'));
    expect(push).toHaveBeenCalledWith('/manga/manga-1');

    await user.click(screen.getByText('Frieren'));
    expect(push).toHaveBeenCalledWith('/anime/anime-1');
  });

  it('routes random library title using titleHref for anime', async () => {
    const user = userEvent.setup();
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.9);
    try {
      render(<CommandPaletteDialog open={true} setOpen={vi.fn()} />);
      await user.click(screen.getByText('Random library title'));
      expect(push).toHaveBeenCalledWith('/anime/anime-1');
    } finally {
      randomSpy.mockRestore();
    }
  });
});
