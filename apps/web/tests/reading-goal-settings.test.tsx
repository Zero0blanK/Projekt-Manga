import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { HistoryEntry } from '@projekt-manga/api-client';
import { actions } from '@/lib/app-store';
import { ReadingGoalSettingsCard } from '@/components/settings/reading-goal-card';
import { ReadingGoalProgress } from '@/components/library/reading-goal';
import { MAX_GOAL_COUNT, READING_GOAL_COUNT, READING_GOAL_PERIOD } from '@/lib/reading-stats';

function makeHistory(count: number, daysAgo = 0): HistoryEntry[] {
  const base = new Date();
  base.setDate(base.getDate() - daysAgo);
  base.setHours(9, 0, 0, 0);
  return Array.from({ length: count }, (_, i) => ({
    id: `h-${daysAgo}-${i}`,
    source: 'mangadex',
    manga_slug: 'frieren',
    manga_id: 'frieren',
    title: 'Frieren',
    chapter_id: `ch-${daysAgo}-${i}`,
    chapter_number: i + 1,
    last_read: new Date(base.getTime() + i * 1000).toISOString(),
    read_at: new Date(base.getTime() + i * 1000).toISOString(),
    pages_read: 20,
    time_read: 180_000,
    is_read: true,
  }));
}

beforeEach(() => {
  actions.setSetting(READING_GOAL_COUNT, 0);
  actions.setSetting(READING_GOAL_PERIOD, 'Week');
});

describe('ReadingGoalSettingsCard', () => {
  it('shows the off state and activates when selecting a high-volume monthly or yearly preset', () => {
    render(
      <ReadingGoalSettingsCard
        history={makeHistory(42)}
        unitsLabel="Chapters"
        verbLabel="Read"
        yearHref="/year?kind=manga"
        yearTitle="Your year in manga"
      />,
    );

    expect(screen.getByText('No reading goal active')).toBeInTheDocument();

    // Switch cadence to Monthly and pick 500 chapters.
    fireEvent.click(screen.getByRole('radio', { name: 'Monthly' }));
    fireEvent.click(screen.getByRole('button', { name: '500' }));

    expect(screen.getByRole('progressbar', { name: 'Reading goal progress' })).toHaveAttribute(
      'aria-valuemax',
      '500',
    );
    expect(screen.getByText('/ 500 chapters this month')).toBeInTheDocument();

    // Switch cadence to Yearly and pick 5,000 chapters.
    fireEvent.click(screen.getByRole('radio', { name: 'Yearly' }));
    fireEvent.click(screen.getByRole('button', { name: '5,000' }));

    expect(screen.getByRole('progressbar', { name: 'Reading goal progress' })).toHaveAttribute(
      'aria-valuemax',
      '5000',
    );
    expect(screen.getByText('/ 5,000 chapters this year')).toBeInTheDocument();
  });

  it('supports custom targets above 100, clamps at MAX_GOAL_COUNT, and steps by period increment', () => {
    render(
      <ReadingGoalSettingsCard
        history={[]}
        unitsLabel="Chapters"
        verbLabel="Read"
        yearHref="/year?kind=manga"
        yearTitle="Your year in manga"
      />,
    );

    fireEvent.click(screen.getByRole('radio', { name: 'Monthly' }));
    const input = screen.getByLabelText('Custom target (chapters per month)');
    fireEvent.change(input, { target: { value: '1250' } });
    fireEvent.blur(input);

    expect(input).toHaveValue('1250');
    expect(screen.getByText('/ 1,250 chapters this month')).toBeInTheDocument();

    // Monthly step is +/-25.
    fireEvent.click(screen.getByRole('button', { name: 'Increase goal by 25' }));
    expect(input).toHaveValue('1275');

    fireEvent.click(screen.getByRole('button', { name: 'Decrease goal by 25' }));
    expect(input).toHaveValue('1250');

    // Clamp extreme numbers to MAX_GOAL_COUNT.
    fireEvent.change(input, { target: { value: '999999' } });
    fireEvent.blur(input);
    expect(input).toHaveValue(String(MAX_GOAL_COUNT));
  });

  it('celebrates reached goals, lets the user raise the target, and remembers target across toggle off/on', () => {
    const history = makeHistory(120);
    render(
      <ReadingGoalSettingsCard
        history={history}
        unitsLabel="Chapters"
        verbLabel="Read"
        yearHref="/year?kind=manga"
        yearTitle="Your year in manga"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '100' }));
    expect(screen.getByText('Goal reached · +20')).toBeInTheDocument();

    // Weekly stretch step is +10 -> Raise to 110.
    fireEvent.click(screen.getByRole('button', { name: 'Raise to 110' }));
    expect(screen.getByText('/ 110 chapters this week')).toBeInTheDocument();

    // Turn off, then re-enable restores 110.
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    expect(screen.getByText('No reading goal active')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Enable goal' }));
    expect(screen.getByText('/ 110 chapters this week')).toBeInTheDocument();
  });

  it('offers a pace-based suggestion from reading history and applies it on click', () => {
    render(
      <ReadingGoalSettingsCard
        history={makeHistory(60)}
        unitsLabel="Chapters"
        verbLabel="Read"
        yearHref="/year?kind=manga"
        yearTitle="Your year in manga"
      />,
    );

    const suggest = screen.getByRole('button', { name: /Match your pace \(70\)/ });
    fireEvent.click(suggest);
    expect(screen.getByText('/ 70 chapters this week')).toBeInTheDocument();
  });
});

describe('ReadingGoalProgress pill', () => {
  it('formats large targets and natural period phrases for Day and Year goals', () => {
    actions.setSetting(READING_GOAL_COUNT, 2000);
    actions.setSetting(READING_GOAL_PERIOD, 'Year');

    const { rerender } = render(<ReadingGoalProgress history={makeHistory(12)} compact />);
    expect(
      screen.getByRole('link', { name: 'Reading goal: 12 of 2,000 chapters this year' }),
    ).toBeInTheDocument();

    act(() => {
      actions.setSetting(READING_GOAL_COUNT, 25);
      actions.setSetting(READING_GOAL_PERIOD, 'Day');
    });
    rerender(<ReadingGoalProgress history={makeHistory(25)} compact />);
    expect(
      screen.getByRole('link', { name: 'Reading goal: 25 of 25 chapters today, reached' }),
    ).toBeInTheDocument();
  });
});
