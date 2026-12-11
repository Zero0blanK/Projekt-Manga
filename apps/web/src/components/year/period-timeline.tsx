'use client';

import { useId } from 'react';
import { cn } from '@/lib/utils';

/** The whole year, or one month of it (0 = January). */
export type Scope = 'year' | number;

/**
 * The year's months as bars, which are also how a period is picked. Radios, so it is one
 * tab stop and the arrow keys move through the months. A month with nothing in it can't be
 * opened.
 */
export function PeriodTimeline({
  months,
  year,
  scope,
  onChange,
  unitLower,
  unitsLower,
}: {
  months: readonly number[];
  year: number;
  scope: Scope;
  onChange: (scope: Scope) => void;
  unitLower: string;
  unitsLower: string;
}) {
  const name = useId();
  const max = Math.max(1, ...months);
  const monthName = (month: number, length: 'long' | 'short' | 'narrow') =>
    new Date(year, month).toLocaleDateString(undefined, { month: length });

  return (
    <div
      role="radiogroup"
      aria-label="Period"
      className="flex flex-col gap-4 sm:flex-row sm:items-end sm:gap-6"
    >
      <label className="relative shrink-0 cursor-pointer self-start sm:self-end">
        <input
          type="radio"
          name={name}
          checked={scope === 'year'}
          onChange={() => onChange('year')}
          className="peer sr-only"
        />
        <span className="block rounded-full border border-border/70 px-4 py-1.5 text-sm text-muted-foreground transition hover:text-foreground peer-checked:border-primary peer-checked:bg-primary/15 peer-checked:font-medium peer-checked:text-foreground peer-focus-visible:ring-2 peer-focus-visible:ring-primary">
          All of {year}
        </span>
      </label>
      <div className="flex min-w-0 flex-1 items-stretch gap-1 sm:gap-2">
        {months.map((count, month) => {
          const selected = scope === month;
          const bar = !count
            ? 'bg-muted-foreground/30'
            : selected
              ? 'bg-primary'
              : scope === 'year'
                ? 'bg-primary/70 group-hover:bg-primary'
                : 'bg-primary/30 group-hover:bg-primary/60';
          return (
            <label
              key={month}
              className={cn(
                'group relative flex min-w-0 flex-1 flex-col items-center justify-end',
                count ? 'cursor-pointer' : 'opacity-50',
              )}
            >
              <input
                type="radio"
                name={name}
                checked={selected}
                disabled={!count}
                onChange={() => onChange(month)}
                aria-label={`${monthName(month, 'long')}: ${count} ${count === 1 ? unitLower : unitsLower}`}
                className="peer sr-only"
              />
              <span
                aria-hidden
                className={cn(
                  'mb-1 text-[11px] tabular-nums transition-opacity',
                  selected
                    ? 'font-semibold text-foreground'
                    : 'text-muted-foreground opacity-0 group-hover:opacity-100',
                )}
              >
                {count}
              </span>
              <span aria-hidden className="flex h-14 w-full items-end">
                <span
                  className={cn('block w-full rounded-t-md transition-colors duration-200', bar)}
                  style={{ height: count ? `${Math.max(10, (count / max) * 100)}%` : 2 }}
                />
              </span>
              <span
                aria-hidden
                className={cn(
                  'w-full rounded-b-md border-t border-border py-1.5 text-center text-xs peer-focus-visible:ring-2 peer-focus-visible:ring-primary',
                  selected ? 'font-semibold text-foreground' : 'text-muted-foreground',
                )}
              >
                <span className="sm:hidden">{monthName(month, 'narrow')}</span>
                <span className="hidden sm:inline">{monthName(month, 'short')}</span>
              </span>
            </label>
          );
        })}
      </div>
    </div>
  );
}
