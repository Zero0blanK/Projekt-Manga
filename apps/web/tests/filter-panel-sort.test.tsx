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

  it('toggles direction icon right inside the dropdown container with no external button or arrow text bloat', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    render(<FilterPanel fields={[sortField]} values={{}} onApply={onApply} />);

    // Single dropdown trigger showing "Any" — no separate external toggle button.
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

    // First click on Relevance selects descending right inside the open dropdown.
    await user.click(screen.getByRole('menuitem', { name: 'Relevance' }));
    expect(screen.getByRole('menuitem', { name: 'Relevance' })).toHaveAttribute(
      'data-sort-direction',
      'desc',
    );
    const activeTrigger = screen.getByRole('button', { name: 'Sort By: Relevance' });
    expect(activeTrigger).toHaveTextContent(/^Relevance$/);
    expect(activeTrigger).toHaveAttribute('data-sort-direction', 'desc');

    // Second click on Relevance flips direction icon to ascending right inside the dropdown.
    await user.click(screen.getByRole('menuitem', { name: 'Relevance' }));
    expect(screen.getByRole('menuitem', { name: 'Relevance' })).toHaveAttribute(
      'data-sort-direction',
      'asc',
    );
    expect(activeTrigger).toHaveAttribute('data-sort-direction', 'asc');

    // No external toggle button outside the dropdown.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: /switch to/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    expect(onApply).toHaveBeenCalledWith({ f0: '0:asc' });
  });
});
