import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FilterPanel } from '@/components/discover/filter-panel';
import type { MangaFilter } from '@projekt-manga/types';

describe('FilterPanel directional sort dropdown', () => {
  const sortField: MangaFilter = {
    label: 'Sort By',
    value: 'f0',
    type: 'select',
    options: [
      { label: 'Relevance ↓', value: '0:desc' },
      { label: 'Relevance ↑', value: '0:asc' },
      { label: 'Latest update ↓', value: '1:desc' },
      { label: 'Latest update ↑', value: '1:asc' },
      { label: 'Title ↓', value: '2:desc' },
      { label: 'Title ↑', value: '2:asc' },
    ],
  };

  it('keeps Sort By as a dropdown with unique clean labels and toggles direction icon on re-click', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    render(<FilterPanel fields={[sortField]} values={{}} onApply={onApply} />);

    // Renders as a dropdown trigger showing "Any" (not pills).
    const trigger = screen.getByRole('button', { name: 'Sort By: Any' });
    await user.click(trigger);

    // Every criterion appears exactly once with no ↓/↑ arrow text bloat.
    const items = screen.getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'Any',
      'Relevance',
      'Latest update',
      'Title',
    ]);

    // Selecting Relevance chooses descending order without arrow characters in the trigger label.
    await user.click(screen.getByRole('menuitem', { name: 'Relevance' }));
    const activeTrigger = screen.getByRole('button', { name: 'Sort By: Relevance' });
    expect(activeTrigger).toHaveTextContent(/^Relevance$/);
    expect(activeTrigger).toHaveAttribute('data-sort-direction', 'desc');

    // Re-opening and clicking Relevance flips the icon to ascending in place (stays open so user sees flip).
    await user.click(activeTrigger);
    const relevanceItem = screen.getByRole('menuitem', { name: 'Relevance' });
    expect(relevanceItem).toHaveAttribute('data-sort-direction', 'desc');
    await user.click(relevanceItem);
    expect(screen.getByRole('menuitem', { name: 'Relevance' })).toHaveAttribute(
      'data-sort-direction',
      'asc',
    );

    // Close dropdown and verify the adjacent 1-click direction toggle button flips asc -> desc.
    await user.keyboard('{Escape}');
    const flipButton = screen.getByRole('button', {
      name: 'Relevance ascending — switch to descending',
    });
    expect(flipButton).toHaveAttribute('data-sort-direction', 'asc');
    fireEvent.click(flipButton);
    expect(
      screen.getByRole('button', { name: 'Relevance descending — switch to ascending' }),
    ).toHaveAttribute('data-sort-direction', 'desc');

    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    expect(onApply).toHaveBeenCalledWith({ f0: '0:desc' });
  });
});
