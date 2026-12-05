'use client';

import { useRef, useState } from 'react';
import {
  Bookmark,
  CheckCheck,
  CircleDot,
  Download,
  LayoutGrid,
  List,
  Search,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';

/** The chapter-list status filters, shared by library titles and source previews. */
export const STATUS_FILTERS = ['All', 'Unread', 'Read', 'Downloaded', 'Bookmarked'] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

const STATUS_ICONS = {
  Unread: CircleDot,
  Read: CheckCheck,
  Downloaded: Download,
  Bookmarked: Bookmark,
} as const;

const PILL = 'rounded-full border text-xs font-medium transition';
const PILL_ON = 'border-transparent bg-primary text-primary-foreground shadow-glow';
const PILL_OFF =
  'border-border/60 bg-surface/40 text-muted-foreground hover:border-border hover:text-foreground';

/** A search button that opens into a field, and stays open while it holds a query. */
export function ChapterSearch({
  label,
  query,
  onQueryChange,
}: {
  label: string;
  query: string;
  onQueryChange: (query: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  if (!open && !query) {
    return (
      <button
        type="button"
        onClick={() => {
          setOpen(true);
          requestAnimationFrame(() => input.current?.focus());
        }}
        aria-label={label}
        title={label}
        className={cn(PILL, PILL_OFF, 'grid h-8 w-8 place-items-center')}
      >
        <Search className="h-3.5 w-3.5" aria-hidden />
      </button>
    );
  }
  return (
    <div className="flex h-8 items-center gap-1.5 rounded-full border border-border/60 bg-surface/40 px-3 text-xs text-muted-foreground focus-within:border-primary/50">
      <Search className="h-3.5 w-3.5" aria-hidden />
      <input
        ref={input}
        autoFocus
        aria-label={label}
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onBlur={() => {
          if (!query) setOpen(false);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            onQueryChange('');
            setOpen(false);
          }
        }}
        placeholder={`${label}…`}
        className="w-32 bg-transparent text-foreground outline-none placeholder:text-muted-foreground pointer-coarse:min-h-6"
      />
      {query && (
        <button
          type="button"
          onClick={() => {
            onQueryChange('');
            setOpen(false);
          }}
          aria-label="Clear search"
          className="hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}

/** "All" as a word, the other filters as icons named for screen readers and tooltips. */
export function StatusFilterButtons({
  filters,
  value,
  onChange,
  labelFor,
}: {
  filters: readonly StatusFilter[];
  value: StatusFilter;
  onChange: (filter: StatusFilter) => void;
  labelFor: (filter: StatusFilter) => string;
}) {
  return (
    <>
      {filters.map((filter) => {
        const label = labelFor(filter);
        const Icon = filter === 'All' ? null : STATUS_ICONS[filter];
        return (
          <button
            type="button"
            key={filter}
            onClick={() => onChange(filter)}
            aria-pressed={value === filter}
            aria-label={Icon ? label : undefined}
            title={Icon ? label : undefined}
            // `border-transparent` rather than no border keeps the selected pill the same
            // height as its neighbours.
            className={cn(
              PILL,
              value === filter ? PILL_ON : PILL_OFF,
              Icon ? 'grid h-8 w-8 place-items-center' : 'h-8 px-3.5',
            )}
          >
            {Icon ? <Icon className="h-3.5 w-3.5" aria-hidden /> : label}
          </button>
        );
      })}
    </>
  );
}

/** One button that flips between the list and the grid, showing the one in use. */
export function ViewModeToggle({
  value,
  onChange,
}: {
  value: 'list' | 'grid';
  onChange: (mode: 'list' | 'grid') => void;
}) {
  const grid = value === 'grid';
  const label = grid ? 'Grid view. Switch to list view' : 'List view. Switch to grid view';
  return (
    <button
      type="button"
      onClick={() => onChange(grid ? 'list' : 'grid')}
      aria-label={label}
      title={label}
      className={cn(PILL, PILL_OFF, 'grid h-8 w-8 place-items-center')}
    >
      {grid ? (
        <LayoutGrid className="h-3.5 w-3.5" aria-hidden />
      ) : (
        <List className="h-3.5 w-3.5" aria-hidden />
      )}
    </button>
  );
}
