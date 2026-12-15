import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SelectMenu } from '@/components/ui/select-menu';

const options = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta' },
];

describe('SelectMenu', () => {
  it('names itself with its current choice and reports a new one', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<SelectMenu label="Letter" value="a" options={options} onChange={onChange} />);

    await user.click(screen.getByRole('button', { name: 'Letter: Alpha' }));
    expect(await screen.findByRole('menuitemradio', { name: 'Alpha' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await user.click(screen.getByRole('menuitemradio', { name: 'Beta' }));
    expect(onChange).toHaveBeenCalledWith('b');
  });

  it('lists a repeated value once', async () => {
    const user = userEvent.setup();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <SelectMenu
        label="Genre"
        value=""
        options={[{ value: '', label: 'Any' }, { value: '', label: 'All' }, ...options]}
        onChange={vi.fn()}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Genre: Any' }));
    expect(await screen.findAllByRole('menuitemradio')).toHaveLength(3);
    expect(errors.mock.calls.some((call) => String(call[0]).includes('same key'))).toBe(false);
    errors.mockRestore();
  });

  it('draws one arrow, and falls back to the placeholder for an unlisted value', () => {
    render(
      <SelectMenu
        label="Keep"
        value="9"
        placeholder="Keep 9"
        options={options}
        onChange={vi.fn()}
      />,
    );
    const trigger = screen.getByRole('button', { name: 'Keep: Keep 9' });
    expect(trigger.querySelectorAll('svg')).toHaveLength(1);
  });

  it('renders optional group labels and separators between groups', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <SelectMenu
        label="Move titles to"
        value="s1"
        options={[
          { value: 's1', label: 'Reading', group: 'Shelves' },
          { value: 's2', label: 'Completed', group: 'Shelves' },
          { value: 'c1', label: 'Favorites', group: 'Custom categories' },
          { value: 'other', label: 'Other' },
        ]}
        onChange={onChange}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Move titles to: Reading' }));
    expect(await screen.findByText('Shelves')).toBeInTheDocument();
    expect(screen.getByText('Custom categories')).toBeInTheDocument();
    await user.click(screen.getByRole('menuitemradio', { name: 'Favorites' }));
    expect(onChange).toHaveBeenCalledWith('c1');
  });
});
