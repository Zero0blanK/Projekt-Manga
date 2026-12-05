import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { orderSearchSources } from '@/components/discover/source-search-carousel';
import { stripNumberPrefix } from '@/components/manga-detail/chapter-row';
import { PasswordInput } from '@/components/ui/input';
import { ReadingCalendar } from '@/components/year/reading-calendar';
import { yearInManga } from '@/lib/reading-stats';

describe('orderSearchSources', () => {
  const sources = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }));
  const outcomes = { a: 0, b: 3, c: null, d: 'failed' as const, e: 9 };

  it('keeps the source order when results-first is off', () => {
    expect(
      orderSearchSources(sources, outcomes, { resultsFirst: false, hideEmpty: false }).map(
        (s) => s.id,
      ),
    ).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('puts the most results first, then searching, empty and failed', () => {
    expect(
      orderSearchSources(sources, outcomes, { resultsFirst: true, hideEmpty: false }).map(
        (s) => s.id,
      ),
    ).toEqual(['e', 'b', 'c', 'a', 'd']);
  });

  it('hides empty sources but keeps failures and ones still searching', () => {
    expect(
      orderSearchSources(sources, outcomes, { resultsFirst: false, hideEmpty: true }).map(
        (s) => s.id,
      ),
    ).toEqual(['b', 'c', 'd', 'e']);
  });
});

describe('stripNumberPrefix', () => {
  it('drops a leading episode or chapter number that repeats the row number', () => {
    expect(stripNumberPrefix('Episode 1: The Journey Begins', 1)).toBe('The Journey Begins');
    expect(stripNumberPrefix('Ch. 12 - Reunion', 12)).toBe('Reunion');
    expect(stripNumberPrefix('Ep 3.5 | Recap', 3.5)).toBe('Recap');
  });

  it('leaves titles alone when the number differs or is the whole title', () => {
    expect(stripNumberPrefix('Episode 12: Finale', 1)).toBe('Episode 12: Finale');
    expect(stripNumberPrefix('Episode 1', 1)).toBe('');
    expect(stripNumberPrefix('Prologue', 1)).toBe('Prologue');
  });
});

describe('ReadingCalendar', () => {
  it('lays out a day per square and shows what was read, and when, on hover', async () => {
    const history = [
      {
        title: 'Frieren',
        manga_id: 'm1',
        manga_slug: 'f',
        chapter_number: 3,
        last_read: '2026-03-04T21:15:00',
        time_read: 0,
      },
      {
        title: 'Frieren',
        manga_id: 'm1',
        manga_slug: 'f',
        chapter_number: 4,
        last_read: '2026-03-04T22:40:00',
        time_read: 0,
      },
    ];
    const stats = yearInManga(history as never, 2026);
    expect(stats.daily['2026-03-04']!.map((read) => read.chapter)).toEqual([3, 4]);

    const onPickMonth = vi.fn();
    render(
      <ReadingCalendar
        stats={stats}
        unitsLower="chapters"
        unitShort="Ch."
        onPickMonth={onPickMonth}
      />,
    );
    // Every day of 2026 is a square.
    expect(screen.getAllByRole('button', { name: /: \d+ chapters$/ })).toHaveLength(365);
    const day = screen.getByRole('button', { name: /March 4: 2 chapters/ });
    await userEvent.hover(day);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('2 chapters');
    expect(tooltip).toHaveTextContent('Frieren · Ch. 3');
    expect(tooltip).toHaveTextContent('Frieren · Ch. 4');
    await userEvent.click(day);
    expect(onPickMonth).toHaveBeenCalledWith(2);
  });
});

describe('PasswordInput', () => {
  it('shows and hides what was typed', async () => {
    render(<PasswordInput aria-label="Password" defaultValue="secret" />);
    const field = screen.getByLabelText('Password');
    expect(field).toHaveAttribute('type', 'password');
    await userEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(field).toHaveAttribute('type', 'text');
    await userEvent.click(screen.getByRole('button', { name: 'Hide password' }));
    expect(field).toHaveAttribute('type', 'password');
  });
});
