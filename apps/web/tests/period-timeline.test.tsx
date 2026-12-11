import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PeriodTimeline } from '@/components/year/period-timeline';

it('picks a month or the whole year, and leaves empty months closed', async () => {
  const onChange = vi.fn();
  render(
    <PeriodTimeline
      months={[4, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]}
      year={2026}
      scope={0}
      onChange={onChange}
      unitLower="chapter"
      unitsLower="chapters"
    />,
  );
  expect(screen.getByRole('radio', { name: 'January: 4 chapters' })).toBeChecked();
  expect(screen.getByRole('radio', { name: 'February: 0 chapters' })).toBeDisabled();
  await userEvent.click(screen.getByRole('radio', { name: 'March: 1 chapter' }));
  expect(onChange).toHaveBeenLastCalledWith(2);
  await userEvent.click(screen.getByRole('radio', { name: 'All of 2026' }));
  expect(onChange).toHaveBeenLastCalledWith('year');
});
