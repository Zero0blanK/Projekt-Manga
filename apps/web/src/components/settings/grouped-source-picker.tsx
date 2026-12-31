'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Search } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  filterSourceGroups,
  formatSourceLangCode,
  groupSourcesByName,
  summarizeSelectedSources,
  type SourceGroup,
  type SourceOption,
} from '@/lib/source-groups';
import { sourceLanguageName } from '@/lib/source-language';
import { cn } from '@/lib/utils';

/**
 * Decluttered source dropdown: single-language sources appear directly while multi-language
 * sources collapse into one row (`Source A >`) that opens a hover/focus side container where
 * languages (`EN`, `JA`, etc.) can be multi-selected.
 */
export function GroupedSourceDropdown({
  sources,
  value,
  onChange,
  label,
  emptyLabel = 'No match',
  disabled = false,
  className,
}: {
  sources: readonly SourceOption[];
  value: readonly string[];
  onChange: (ids: string[]) => void;
  label: string;
  emptyLabel?: string;
  disabled?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const groups = useMemo(() => groupSourcesByName(sources), [sources]);
  const filteredGroups = useMemo(() => filterSourceGroups(groups, query), [groups, query]);
  const selectedSet = useMemo(() => new Set(value), [value]);
  const summary = useMemo(
    () => summarizeSelectedSources(value, sources, emptyLabel),
    [value, sources, emptyLabel],
  );

  const toggleId = (id: string) => {
    if (selectedSet.has(id)) {
      onChange(value.filter((item) => item !== id));
    } else {
      onChange([...value, id]);
    }
  };

  const toggleGroupAll = (group: SourceGroup) => {
    const editionIds = group.editions.map((edition) => edition.id);
    const allSelected = editionIds.every((id) => selectedSet.has(id));
    if (allSelected) {
      const remove = new Set(editionIds);
      onChange(value.filter((id) => !remove.has(id)));
    } else {
      const next = [...value];
      for (const id of editionIds) {
        if (!selectedSet.has(id)) next.push(id);
      }
      onChange(next);
    }
  };

  return (
    <DropdownMenu
      modal={false}
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) setQuery('');
      }}
    >
      <DropdownMenuTrigger
        disabled={disabled}
        aria-label={`${label}: ${summary}`}
        className={cn(
          'flex h-8 min-w-40 cursor-pointer items-center justify-between gap-2 rounded-lg border border-border/60 bg-background px-3 py-1.5 text-xs text-foreground outline-none transition hover:border-border focus:border-primary/60 disabled:cursor-not-allowed disabled:opacity-50',
          className,
        )}
      >
        <span className="truncate">{summary}</span>
        <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 opacity-50" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60 max-w-[calc(100vw-2rem)] p-1">
        {groups.length > 8 && (
          <div
            className="mb-1 flex items-center gap-1.5 rounded-md border border-border/60 bg-background/80 px-2 py-1"
            onClick={(event) => event.stopPropagation()}
          >
            <Search size={12} aria-hidden="true" className="shrink-0 text-muted-foreground" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => event.stopPropagation()}
              placeholder="Filter sources…"
              aria-label={`Filter options for ${label}`}
              className="h-5 min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
            />
          </div>
        )}

        <div className="max-h-64 overflow-y-auto">
          {!query.trim() && (
            <>
              <DropdownMenuCheckboxItem
                checked={value.length === 0}
                onSelect={() => onChange([])}
                className={cn('text-xs', value.length === 0 && 'text-primary')}
              >
                {emptyLabel}
              </DropdownMenuCheckboxItem>
              {filteredGroups.length > 0 && <DropdownMenuSeparator />}
            </>
          )}

          {filteredGroups.length === 0 ? (
            <div className="px-2 py-3 text-center text-xs text-muted-foreground">
              No sources match.
            </div>
          ) : (
            filteredGroups.map((group) => {
              if (group.editions.length === 1) {
                const edition = group.editions[0];
                const isSelected = selectedSet.has(edition.id);
                return (
                  <DropdownMenuCheckboxItem
                    key={edition.id}
                    checked={isSelected}
                    onSelect={(event) => {
                      // Keep menu open when multi-selecting additional sources; close when
                      // replacing an empty selection with one single-language source.
                      if (value.length > 0) event.preventDefault();
                      toggleId(edition.id);
                    }}
                    className={cn('gap-2 text-xs', isSelected && 'text-primary')}
                  >
                    <span className="min-w-0 flex-1 truncate">{group.name}</span>
                    <span className="ml-auto shrink-0 rounded bg-muted/80 px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
                      {formatSourceLangCode(edition.lang)}
                    </span>
                  </DropdownMenuCheckboxItem>
                );
              }

              const selectedCount = group.editions.filter((edition) =>
                selectedSet.has(edition.id),
              ).length;
              const allSelected = selectedCount === group.editions.length;

              return (
                <DropdownMenuSub key={group.key}>
                  <DropdownMenuSubTrigger
                    className={cn('gap-2 pr-2 text-xs', selectedCount > 0 && 'text-primary')}
                  >
                    <span className="min-w-0 flex-1 truncate font-medium">{group.name}</span>
                    <span
                      className={cn(
                        'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums',
                        selectedCount > 0
                          ? 'bg-primary/15 text-primary'
                          : 'bg-muted/80 text-muted-foreground',
                      )}
                    >
                      {selectedCount > 0
                        ? `${selectedCount}/${group.editions.length}`
                        : `${group.editions.length}`}
                    </span>
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent sideOffset={2} alignOffset={-4} className="w-56 p-1">
                    <div className="flex items-center justify-between gap-2 px-2 py-1.5">
                      <span className="truncate text-[11px] font-semibold text-foreground">
                        {group.name}
                      </span>
                      <button
                        type="button"
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          toggleGroupAll(group);
                        }}
                        className="shrink-0 cursor-pointer text-[11px] font-medium text-primary hover:underline"
                      >
                        {allSelected ? 'Clear' : 'Select all'}
                      </button>
                    </div>
                    <DropdownMenuSeparator />
                    <div className="max-h-56 overflow-y-auto">
                      {group.editions.map((edition) => {
                        const isSelected = selectedSet.has(edition.id);
                        return (
                          <DropdownMenuCheckboxItem
                            key={edition.id}
                            checked={isSelected}
                            onSelect={(event) => {
                              event.preventDefault();
                              toggleId(edition.id);
                            }}
                            className={cn('gap-2 text-xs', isSelected && 'text-primary')}
                          >
                            <span className="inline-flex min-w-8 shrink-0 justify-center rounded bg-muted/80 px-1 py-0.5 font-mono text-[10px] font-semibold text-foreground/85">
                              {formatSourceLangCode(edition.lang)}
                            </span>
                            <span className="min-w-0 flex-1 truncate">
                              {sourceLanguageName(edition.lang)}
                            </span>
                          </DropdownMenuCheckboxItem>
                        );
                      })}
                    </div>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              );
            })
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Compact list row for a multi-language source inside `SourceOrderList`: hovering (or
 * clicking/pressing ArrowRight) reveals a portaled side container with checkboxes so
 * multiple languages (`EN`, `JA`, etc.) can be selected in one pass without cluttering
 * the parent list.
 */
export function MultiLangSourceHoverRow({
  group,
  selectedIds,
  onToggle,
  onToggleAll,
  disabled = false,
}: {
  group: SourceGroup;
  selectedIds: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onToggleAll: (group: SourceGroup) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openedByHover = useRef(false);

  const clearCloseTimer = () => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };

  useEffect(() => clearCloseTimer, []);

  const scheduleClose = () => {
    clearCloseTimer();
    closeTimer.current = setTimeout(() => {
      setOpen(false);
      closeTimer.current = null;
    }, 150);
  };

  const openFromHover = () => {
    if (disabled) return;
    clearCloseTimer();
    openedByHover.current = true;
    setOpen(true);
  };

  const selectedCount = group.editions.filter((edition) => selectedIds.has(edition.id)).length;
  const allSelected = selectedCount === group.editions.length;

  return (
    <li className="px-1 py-0.5 text-xs">
      <Popover
        modal={false}
        open={open}
        onOpenChange={(nextOpen) => {
          clearCloseTimer();
          if (!nextOpen) openedByHover.current = false;
          setOpen(nextOpen);
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            aria-label={`${group.name} languages (${selectedCount} of ${group.editions.length} selected)`}
            onMouseEnter={openFromHover}
            onMouseLeave={scheduleClose}
            onClick={() => {
              clearCloseTimer();
              openedByHover.current = false;
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowRight' && !open && !disabled) {
                event.preventDefault();
                openedByHover.current = false;
                setOpen(true);
              }
            }}
            className={cn(
              'flex w-full cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-left transition hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50',
              open && 'bg-accent/70',
            )}
          >
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
              {group.name}
            </span>
            <span
              className={cn(
                'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums',
                selectedCount > 0
                  ? 'bg-primary/15 text-primary'
                  : 'bg-muted/80 text-muted-foreground',
              )}
            >
              {selectedCount > 0
                ? `${selectedCount}/${group.editions.length}`
                : `${group.editions.length} langs`}
            </span>
            <ChevronRight size={13} aria-hidden="true" className="shrink-0 text-muted-foreground" />
          </button>
        </PopoverTrigger>
        <PopoverContent
          side="right"
          align="start"
          sideOffset={6}
          collisionPadding={12}
          onMouseEnter={clearCloseTimer}
          onMouseLeave={scheduleClose}
          onOpenAutoFocus={(event) => {
            if (openedByHover.current) event.preventDefault();
          }}
          className="z-[60] w-56 rounded-lg border-border/70 p-1 shadow-lg"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border/50 px-2 py-1.5">
            <span className="truncate text-[11px] font-semibold text-foreground">{group.name}</span>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onToggleAll(group)}
              className="shrink-0 cursor-pointer text-[11px] font-medium text-primary hover:underline disabled:opacity-50"
            >
              {allSelected ? 'Clear' : 'Select all'}
            </button>
          </div>
          <div
            role="group"
            aria-label={`${group.name} languages`}
            className="mt-1 max-h-56 space-y-0.5 overflow-y-auto"
          >
            {group.editions.map((edition) => {
              const checked = selectedIds.has(edition.id);
              const langLabel = sourceLanguageName(edition.lang);
              return (
                <button
                  key={edition.id}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  aria-label={`${group.name} (${langLabel})`}
                  disabled={disabled}
                  onClick={() => onToggle(edition.id)}
                  className={cn(
                    'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50',
                    checked && 'bg-primary/[0.07] text-primary',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'grid h-3.5 w-3.5 shrink-0 place-items-center rounded border transition',
                      checked
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border/80 bg-background',
                    )}
                  >
                    {checked && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                  </span>
                  <span className="inline-flex min-w-8 shrink-0 justify-center rounded bg-muted/80 px-1 py-0.5 font-mono text-[10px] font-semibold text-foreground/85">
                    {formatSourceLangCode(edition.lang)}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{langLabel}</span>
                </button>
              );
            })}
          </div>
        </PopoverContent>
      </Popover>
    </li>
  );
}
