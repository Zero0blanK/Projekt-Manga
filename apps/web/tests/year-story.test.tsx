import { beforeAll, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { YearInManga } from '@/lib/reading-stats';

vi.mock('@/components/manga-detail/source-name', () => ({
  SourceName: ({ sourceId }: { sourceId: string }) => <>{sourceId}</>,
}));
const saveYearCard = vi.fn(() => Promise.resolve());
vi.mock('@/lib/year-card', async (original) => ({
  ...(await original<typeof import('@/lib/year-card')>()),
  saveYearCard,
}));

const { YearStory } = await import('@/components/year/year-story');

beforeAll(() => {
  // Reduced motion: numbers show at once, so the slides can be read straight away.
  window.matchMedia = ((query: string) => ({
    matches: query.includes('reduce'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

const stats: YearInManga = {
  year: 2026,
  chapters: 120,
  titles: 6,
  pages: 2400,
  hours: 14.5,
  longestStreak: 9,
  readingDays: 40,
  busiestDay: { date: '2026-03-14', chapters: 12 },
  months: [10, 0, 30, 0, 0, 0, 20, 0, 0, 0, 30, 30],
  hoursOfDay: Array.from({ length: 24 }, (_, hour) => (hour === 23 ? 80 : hour === 20 ? 40 : 0)),
  topTitles: [
    { title: 'Ember Parade', chapters: 50, manga_slug: 'ember-parade' },
    { title: 'Night Ferry', chapters: 30, manga_slug: 'night-ferry' },
  ],
  topGenres: [
    { genre: 'Fantasy', chapters: 80 },
    { genre: 'Drama', chapters: 40 },
  ],
  topSources: [{ source: 'Lantern Press', chapters: 120 }],
  newTitles: 4,
  kind: 'night-owl',
  covers: {
    all: [
      { title: 'Ember Parade', chapters: 50, manga_slug: 'ember-parade' },
      { title: 'Night Ferry', chapters: 30, manga_slug: 'night-ferry' },
    ],
    busiestDay: [{ title: 'Night Ferry', chapters: 30, manga_slug: 'night-ferry' }],
    biggestMonth: [{ title: 'Ember Parade', chapters: 50, manga_slug: 'ember-parade' }],
    genres: { Fantasy: [{ title: 'Ember Parade', chapters: 50, manga_slug: 'ember-parade' }] },
    sources: {},
    newTitles: [{ title: 'Night Ferry', chapters: 30, manga_slug: 'night-ferry' }],
  },
};

describe('YearStory', () => {
  it('walks through the year a slide at a time and ends on the card to save', () => {
    render(<YearStory stats={stats} open onOpenChange={() => {}} />);
    expect(screen.getByRole('dialog', { name: 'Your 2026 in manga' })).toBeInTheDocument();
    expect(screen.getByText('2026')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('120')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Your most read')).toBeInTheDocument();
    expect(screen.getAllByText('Ember Parade').length).toBeGreaterThan(0);

    // The keyboard moves on too, all the way to the summary.
    const dialog = screen.getByRole('dialog');
    for (let i = 0; i < 12; i++) fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    expect(screen.getByText('My 2026 in manga')).toBeInTheDocument();
    expect(screen.getAllByText('The Night Owl').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /Save as image/ }));
    expect(saveYearCard).toHaveBeenCalledWith(stats, {
      isBlurred: expect.any(Function),
      content: 'manga',
    });

    fireEvent.click(screen.getByRole('button', { name: /Watch again/ }));
    expect(screen.getByText('2026')).toBeInTheDocument();
  });

  it('lets Space press a focused button instead of moving on', () => {
    render(<YearStory stats={stats} open onOpenChange={() => {}} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Pause' }), { key: ' ' });
    expect(screen.getByText('1 / 11')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: ' ' });
    expect(screen.getByText('2 / 11')).toBeInTheDocument();
  });

  it('leaves out slides the year has nothing for', () => {
    render(
      <YearStory
        stats={{ ...stats, topGenres: [], topSources: [], newTitles: 0 }}
        open
        onOpenChange={() => {}}
      />,
    );
    const dialog = screen.getByRole('dialog');
    for (let i = 0; i < 12; i++) fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    // Intro, chapters, top title, month, streak, hour, kind, summary.
    expect(screen.getByText('8 / 8')).toBeInTheDocument();
  });

  it('tells a month as a month, with its days in place of the months', () => {
    const month: YearInManga = {
      ...stats,
      month: 2,
      days: Array.from({ length: 31 }, (_, day) => (day === 13 ? 12 : 1)),
    };
    render(<YearStory stats={month} open onOpenChange={() => {}} />);
    const dialog = screen.getByRole('dialog', { name: 'Your March 2026 in manga' });
    const seen: string[] = [];
    for (let i = 0; i < 12; i++) {
      seen.push(dialog.textContent ?? '');
      fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    }
    const story = seen.join(' ');
    expect(story).toContain('Your biggest day');
    expect(story).toContain('New to you in March');
    expect(story).not.toMatch(/this year|your year|biggest month/i);
    expect(screen.getByText('My March 2026 in manga')).toBeInTheDocument();
  });

  it('moves on one slide at a time by itself, even after one was skipped by hand', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    try {
      render(<YearStory stats={stats} open onOpenChange={() => {}} />);
      act(() => vi.advanceTimersByTime(3000));
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'ArrowRight' });
      expect(screen.getByText('2 / 11')).toBeInTheDocument();
      act(() => vi.advanceTimersByTime(7100));
      expect(screen.getByText('3 / 11')).toBeInTheDocument();
      act(() => vi.advanceTimersByTime(7100));
      expect(screen.getByText('4 / 11')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
