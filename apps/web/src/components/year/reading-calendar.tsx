'use client';

import { Fragment, useEffect, useMemo, useState, type FocusEvent, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import type { YearInManga } from '@/lib/reading-stats';
import { cn } from '@/lib/utils';
import { YearCover } from '@/components/year/year-cover';

const dayKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

/** Empty, then four steps of how much was read, relative to the busiest day. */
// `/100`, as a plain `bg-primary` button gets an outline and a shadow in the Ink style.
const LEVELS = ['bg-muted/70', 'bg-primary/25', 'bg-primary/45', 'bg-primary/70', 'bg-primary/100'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** Reads listed in a day's details before "and N more". */
const READS_SHOWN = 8;

const levelOf = (count: number, max: number) =>
  count === 0 ? 0 : Math.min(4, Math.max(1, Math.ceil((count / max) * 4)));

/** Weeks as columns of seven days, Sunday first; days outside the range are null. */
function weeksOf(start: Date, end: Date): Array<Array<string | null>> {
  const cursor = new Date(start);
  cursor.setDate(cursor.getDate() - cursor.getDay());
  const weeks: Array<Array<string | null>> = [];
  while (cursor <= end) {
    const week: Array<string | null> = [];
    for (let day = 0; day < 7; day++) {
      week.push(cursor >= start && cursor <= end ? dayKey(cursor) : null);
      cursor.setDate(cursor.getDate() + 1);
    }
    weeks.push(week);
  }
  return weeks;
}

const longDate = (key: string) =>
  new Date(`${key}T00:00:00`).toLocaleDateString(undefined, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  });

/**
 * A calendar of reading. A year is a square per day, darker the more was read, and a
 * month's label or any of its days opens that month. A month is a wall calendar with the
 * cover of each day's most-read title. Hovering or focusing a day shows what was read and
 * at what time.
 */
export function ReadingCalendar({
  stats,
  unitLower,
  unitsLower,
  unitShort,
  doneLower,
  onPickMonth,
}: {
  stats: YearInManga;
  unitLower: string;
  unitsLower: string;
  /** "Ch." or "Ep.". */
  unitShort: string;
  /** "read" or "watched". */
  doneLower: string;
  onPickMonth: (month: number) => void;
}) {
  const monthly = stats.month !== null;
  const weeks = useMemo(
    () =>
      monthly
        ? weeksOf(new Date(stats.year, stats.month!, 1), new Date(stats.year, stats.month! + 1, 0))
        : weeksOf(new Date(stats.year, 0, 1), new Date(stats.year, 11, 31)),
    [monthly, stats.year, stats.month],
  );
  const max = Math.max(1, ...Object.values(stats.daily).map((reads) => reads.length));
  const [active, setActive] = useState<{
    key: string;
    x: number;
    top: number;
    bottom: number;
  } | null>(null);

  // The details are drawn in the page body at the day's screen position, so the scrolling
  // calendar and the card around it can't clip them.
  const show = (key: string) => (event: MouseEvent<HTMLElement> | FocusEvent<HTMLElement>) => {
    const cell = event.currentTarget.getBoundingClientRect();
    setActive({ key, x: cell.left + cell.width / 2, top: cell.top, bottom: cell.bottom });
  };
  const hide = () => setActive(null);
  // A fixed-position card would drift from its day on scroll; close it instead.
  useEffect(() => {
    if (!active) return;
    window.addEventListener('scroll', hide, true);
    return () => window.removeEventListener('scroll', hide, true);
  }, [active]);

  const activeReads = active ? (stats.daily[active.key] ?? []) : [];

  return (
    <div>
      <div className={cn('pb-2', !monthly && 'overflow-x-auto px-0.5 pt-1')} onMouseLeave={hide}>
        {monthly ? (
          <div className="grid grid-cols-7 gap-1 sm:gap-2">
            {WEEKDAYS.map((label) => (
              <span
                key={label}
                aria-hidden
                className="pb-1 text-center text-xs text-muted-foreground"
              >
                {label}
              </span>
            ))}
            {weeks.flat().map((key, index) => {
              if (!key) return <span key={index} aria-hidden />;
              const count = stats.daily[key]?.length ?? 0;
              const cover = stats.covers.days[key];
              return (
                <button
                  key={key}
                  type="button"
                  aria-label={`${longDate(key)}: ${count} ${count === 1 ? unitLower : unitsLower}`}
                  onMouseEnter={show(key)}
                  onFocus={show(key)}
                  onBlur={hide}
                  className={cn(
                    'relative aspect-[4/5] overflow-hidden rounded-lg text-left tabular-nums transition hover:ring-2 hover:ring-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:aspect-[5/4]',
                    count ? 'bg-primary/25' : 'bg-muted/50',
                  )}
                >
                  {cover && (
                    <>
                      <span aria-hidden className="absolute inset-0">
                        <YearCover title={cover} className="h-full w-full" />
                      </span>
                      {/* Fixed dark ends, whatever the theme: white text has to read on any cover. */}
                      <span
                        aria-hidden
                        className="absolute inset-0 bg-linear-to-b from-black/75 via-black/10 to-black/75"
                      />
                    </>
                  )}
                  <span
                    className={cn(
                      'absolute left-1.5 top-1 text-xs sm:left-2 sm:top-1.5',
                      count ? 'font-semibold' : 'text-muted-foreground',
                      count && (cover ? 'text-white' : 'text-foreground'),
                    )}
                  >
                    {Number(key.slice(8))}
                  </span>
                  {count > 0 && (
                    <span
                      className={cn(
                        'absolute bottom-1 right-1.5 text-xs sm:bottom-1.5 sm:right-2 sm:text-sm',
                        cover ? 'text-white' : 'text-foreground',
                      )}
                    >
                      {count}
                      <span className="hidden sm:inline">
                        {' '}
                        {count === 1 ? unitLower : unitsLower}
                      </span>
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ) : (
          // Columns of weeks that stretch to the card, and scroll once squares get too small.
          <div
            className="grid grid-flow-col gap-[3px]"
            style={{
              gridTemplateRows: 'repeat(8, auto)',
              gridTemplateColumns: `auto repeat(${weeks.length}, minmax(0.75rem, 1fr))`,
            }}
          >
            {/* Weekday labels, lined up with the rows; every other day, as GitHub does. */}
            <span />
            {WEEKDAYS.map((label, index) => (
              <span
                key={label}
                aria-hidden
                className={cn(
                  'flex items-center pr-1.5 text-[10px] leading-none text-muted-foreground',
                  index % 2 === 0 && 'invisible',
                )}
              >
                {label}
              </span>
            ))}
            {weeks.map((week, column) => {
              const firstOfMonth = week.find((key) => key?.endsWith('-01'));
              const month = firstOfMonth ? Number(firstOfMonth.slice(5, 7)) - 1 : null;
              return (
                <Fragment key={column}>
                  <span className="relative h-5">
                    {month !== null && (
                      <button
                        type="button"
                        onClick={() => onPickMonth(month)}
                        aria-label={`Open ${new Date(stats.year, month).toLocaleDateString(undefined, { month: 'long' })}`}
                        className="absolute left-0 top-0 whitespace-nowrap text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      >
                        {new Date(stats.year, month).toLocaleDateString(undefined, {
                          month: 'short',
                        })}
                      </button>
                    )}
                  </span>
                  {week.map((key, row) => {
                    if (!key) return <span key={row} aria-hidden />;
                    const count = stats.daily[key]?.length ?? 0;
                    return (
                      <button
                        key={key}
                        type="button"
                        aria-label={`${longDate(key)}: ${count} ${count === 1 ? unitLower : unitsLower}`}
                        onMouseEnter={show(key)}
                        onFocus={show(key)}
                        onBlur={hide}
                        onClick={() => onPickMonth(Number(key.slice(5, 7)) - 1)}
                        className={cn(
                          'aspect-square w-full rounded-[3px] transition hover:ring-2 hover:ring-primary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                          LEVELS[levelOf(count, max)],
                        )}
                      />
                    );
                  })}
                </Fragment>
              );
            })}
          </div>
        )}

        {active &&
          createPortal(
            <div
              role="tooltip"
              className={cn(
                'pointer-events-none fixed z-[100] w-64 -translate-x-1/2 rounded-xl border border-border/60 bg-popover p-3 text-xs shadow-xl',
                // Above the day, or below it when the day is too near the top of the window.
                active.top > 240 && '-translate-y-full',
              )}
              style={{
                // Kept inside the window at either end of the year.
                left: Math.max(136, Math.min(active.x, window.innerWidth - 136)),
                top: active.top > 240 ? active.top - 6 : active.bottom + 6,
              }}
            >
              <p className="font-semibold text-foreground">{longDate(active.key)}</p>
              <p className="text-muted-foreground">
                {activeReads.length
                  ? `${activeReads.length} ${unitsLower}`
                  : `No ${unitsLower} this day`}
              </p>
              {activeReads.length > 0 && (
                <ul className="mt-2 space-y-1">
                  {activeReads.slice(0, READS_SHOWN).map((read, index) => (
                    <li key={index} className="flex gap-2">
                      <span className="w-14 shrink-0 tabular-nums text-muted-foreground">
                        {new Date(read.at).toLocaleTimeString(undefined, {
                          hour: 'numeric',
                          minute: '2-digit',
                        })}
                      </span>
                      <span className="min-w-0 truncate text-foreground">
                        {read.title}
                        {read.chapter !== undefined && read.chapter >= 0 && (
                          <span className="text-muted-foreground">
                            {' '}
                            · {unitShort} {read.chapter}
                          </span>
                        )}
                      </span>
                    </li>
                  ))}
                  {activeReads.length > READS_SHOWN && (
                    <li className="text-muted-foreground">
                      and {activeReads.length - READS_SHOWN} more
                    </li>
                  )}
                </ul>
              )}
            </div>,
            document.body,
          )}
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
        <span>
          {stats.chapters} {stats.chapters === 1 ? unitLower : unitsLower} on {stats.readingDays}{' '}
          {stats.readingDays === 1 ? 'day' : 'days'}
        </span>
        {monthly ? (
          <span>Covers show what you {doneLower} most that day</span>
        ) : (
          <span className="flex items-center gap-1" aria-hidden>
            Less
            {LEVELS.map((level) => (
              <span key={level} className={cn('h-3 w-3 rounded-[3px]', level)} />
            ))}
            More
          </span>
        )}
      </div>
    </div>
  );
}
