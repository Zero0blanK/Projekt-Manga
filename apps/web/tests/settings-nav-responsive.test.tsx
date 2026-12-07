import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SettingsNav } from '@/components/settings/settings-nav';

describe('Settings navigation', () => {
  it('exposes the selected section to assistive tech, not just as a tint', () => {
    render(<SettingsNav active="about" onChange={vi.fn()} />);

    const current = screen.getByRole('button', { current: 'page' });
    expect(current).toHaveTextContent('About');

    // Exactly one, or "current" stops meaning anything.
    expect(screen.getAllByRole('button', { current: 'page' })).toHaveLength(1);
  });

  it('reports the chosen section', async () => {
    const onChange = vi.fn();
    render(<SettingsNav active="account" onChange={onChange} />);

    await userEvent.click(screen.getByRole('button', { name: /Privacy/ }));

    expect(onChange).toHaveBeenCalledWith('privacy');
  });
});
