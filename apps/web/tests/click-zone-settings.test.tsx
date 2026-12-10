import { afterEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { clearSetting, getSetting } from '@/lib/app-store';
import { ClickZoneFields } from '@/components/settings/reader-fields';

afterEach(() => {
  for (const key of ['readerZoneLayout', 'readerTapLeft', 'readerTapCenter', 'readerTapRight'])
    clearSetting(key);
});

describe('click zone settings', () => {
  it('picks a layout from its picture and lists only the zones it has', () => {
    render(<ClickZoneFields />);
    const group = screen.getByRole('radiogroup', { name: 'Click zone layout' });
    expect(screen.getByRole('radio', { name: 'Thirds' })).toHaveAttribute('aria-checked', 'true');
    expect(group.querySelectorAll('[role=radio]')).toHaveLength(5);
    expect(screen.getByRole('button', { name: /Center zone/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'Edges' }));
    expect(getSetting('readerZoneLayout', 'Thirds')).toBe('Edges');
    expect(screen.getByRole('radio', { name: 'Edges' })).toHaveAttribute('aria-checked', 'true');
  });

  it('hides the zone actions while click zones are off', () => {
    render(<ClickZoneFields />);
    fireEvent.click(screen.getByRole('radio', { name: 'Off' }));
    expect(screen.queryByRole('button', { name: /Left zone/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reset click zones' })).toBeInTheDocument();
  });
});
