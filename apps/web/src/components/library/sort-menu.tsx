import { useEffect, useRef, useState } from 'react';
import type { ContentKind } from '@projekt-manga/types';
import { actions, useAppState } from '@/lib/app-store';
import { DEFAULT_CATEGORY_KIND } from '@/lib/category-names';
import { sortsForKind } from '@/components/library/constants';
import { SortDirectionIcon } from '@/components/sort-direction-toggle';
import { ArrowUpDown } from 'lucide-react';

export function SortMenu({ kind = DEFAULT_CATEGORY_KIND }: { kind?: ContentKind } = {}) {
  const sort = useAppState((s) => s.sort);
  const sortDir = useAppState((s) => s.sortDir);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const options = sortsForKind(kind);
  const currentOption = options.find((s) => s.value === sort);

  useEffect(() => {
    if (!open) return;
    const activeIdx = Math.max(
      0,
      options.findIndex((s) => s.value === sort),
    );
    itemRefs.current[activeIdx]?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, options, sort]);

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const focusedIdx = itemRefs.current.findIndex((el) => el === document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      itemRefs.current[(focusedIdx + 1) % options.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      itemRefs.current[(focusedIdx - 1 + options.length) % options.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      itemRefs.current[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      itemRefs.current[options.length - 1]?.focus();
    }
  };

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="menu"
        className="flex items-center gap-2 rounded-lg border border-border/60 px-3 py-2 text-xs text-muted-foreground hover:text-foreground"
      >
        <ArrowUpDown className="h-3.5 w-3.5" /> {currentOption?.label ?? ''}
      </button>
      {open && (
        <>
          <button
            type="button"
            tabIndex={-1}
            aria-label="Close sort menu"
            className="fixed inset-0 z-10"
            onClick={() => setOpen(false)}
          />
          <div
            role="menu"
            aria-label="Sort library"
            onKeyDown={onMenuKeyDown}
            className="absolute right-0 top-11 z-20 w-48 overflow-hidden rounded-xl border border-border/70 bg-popover shadow-lg"
          >
            {options.map((s, index) => {
              const active = sort === s.value;
              return (
                <button
                  ref={(node) => {
                    itemRefs.current[index] = node;
                  }}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  key={s.value}
                  onClick={() => {
                    if (active) actions.setSortDir(sortDir === 'asc' ? 'desc' : 'asc');
                    else {
                      actions.setSort(s.value);
                      actions.setSortDir('desc');
                    }
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                  className={`flex w-full items-center justify-between px-3 py-2 text-left text-xs transition hover:bg-accent focus:bg-accent focus:outline-none ${
                    active ? 'text-primary' : 'text-muted-foreground'
                  }`}
                >
                  {s.label}
                  {active && <SortDirectionIcon direction={sortDir} />}
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
