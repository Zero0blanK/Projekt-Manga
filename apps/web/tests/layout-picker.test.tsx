import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import {
  LayoutPicker,
  WatchClassicPreview,
  WatchPanelsPreview,
} from '@/components/settings/layout-picker';
import { WATCH_LAYOUT_SETTING } from '@/components/player/watch-helpers';
import { actions, getSetting } from '@/lib/app-store';

afterEach(() => actions.resetAll());

const picker = () =>
  render(
    <LayoutPicker
      settingKey={WATCH_LAYOUT_SETTING}
      label="Watch page"
      hint="Where things sit"
      defaultValue="Panels"
      options={[
        { value: 'Panels', label: 'Panels', hint: 'New', preview: <WatchPanelsPreview /> },
        { value: 'Classic', label: 'Classic', hint: 'Old', preview: <WatchClassicPreview /> },
      ]}
    />,
  );

it('shows each layout as a preview card and saves the one picked', () => {
  picker();
  expect(screen.getByRole('radiogroup', { name: 'Watch page' })).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: /Panels/ })).toHaveAttribute('aria-checked', 'true');

  fireEvent.click(screen.getByRole('radio', { name: /Classic/ }));
  expect(getSetting(WATCH_LAYOUT_SETTING, 'Panels')).toBe('Classic');
  expect(screen.getByRole('radio', { name: /Classic/ })).toHaveAttribute('aria-checked', 'true');
  expect(screen.getByRole('radio', { name: /Panels/ })).toHaveAttribute('aria-checked', 'false');
});

it('falls back to the default for a value no option has', () => {
  actions.setSetting(WATCH_LAYOUT_SETTING, 'Retired');
  picker();
  expect(screen.getByRole('radio', { name: /Panels/ })).toHaveAttribute('aria-checked', 'true');
});
