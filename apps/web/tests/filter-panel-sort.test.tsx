import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FilterPanel } from '@/components/discover/filter-panel';
import type { MangaFilter } from '@projekt-manga/types';

describe('FilterPanel directional sort toggle', () => {
  const sortField: MangaFilter = {
    label: 'Sort By',
    value: 'f1',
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

  it('renders each sort option once without arrow text bloat and toggles icon direction on click', () => {
    const onApply = vi.fn();
    render(<FilterPanel fields={[sortField]} values={{}} onApply={onApply} />);

    // Unique buttons with clean labels (no ↓/↑ text bloat or duplicate entries).
    const relevance = screen.getByRole('button', { name: 'Relevance' });
    const latest = screen.getByRole('button', { name: 'Latest update' });
    const title = screen.getByRole('button', { name: 'Title' });
    expect(relevance).toHaveTextContent(/^Relevance$/);
    expect(latest).toHaveTextContent(/^Latest update$/);
    expect(title).toHaveTextContent(/^Title$/);
    expect(relevance).not.toHaveAttribute('data-sort-direction');

    // First click selects descending (icon flips to ArrowDown).
    fireEvent.click(relevance);
    expect(relevance).toHaveAttribute('aria-pressed', 'true');
    expect(relevance).toHaveAttribute('data-sort-direction', 'desc');

    // Clicking Relevance again flips direction to ascending (ArrowUp) in place.
    fireEvent.click(relevance);
    expect(relevance).toHaveAttribute('aria-pressed', 'true');
    expect(relevance).toHaveAttribute('data-sort-direction', 'asc');

    // Switching to another sort criterion activates it in descending order.
    fireEvent.click(latest);
    expect(relevance).toHaveAttribute('aria-pressed', 'false');
    expect(latest).toHaveAttribute('aria-pressed', 'true');
    expect(latest).toHaveAttribute('data-sort-direction', 'desc');

    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    expect(onApply).toHaveBeenCalledWith({ f1: '1:desc' });
  });
});
