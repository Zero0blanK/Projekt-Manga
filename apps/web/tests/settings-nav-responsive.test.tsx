import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SettingsNav } from '@/components/settings/settings-nav';

describe('Settings navigation', () => {
  it('exposes the selected section to assistive tech, not just as a tint', () => {
    render(<SettingsNav active="about" onChange={vi.fn()} />);

    // jsdom renders both layouts without Tailwind's responsive display rules.
    const nav = screen.getByRole('navigation', { name: 'Settings sections' });
    for (const layout of Array.from(nav.children)) {
      const current = within(layout as HTMLElement).getByRole('button', { current: 'page' });
      expect(current).toHaveTextContent('About');
    }
  });

  it('reports the chosen section', async () => {
    const onChange = vi.fn();
    render(<SettingsNav active="account" onChange={onChange} />);

    const buttons = screen.getAllByRole('button', { name: /Privacy/ });
    for (const button of buttons) {
      await userEvent.click(button);
    }
    expect(onChange.mock.calls).toEqual([['privacy'], ['privacy']]);
  });
});
