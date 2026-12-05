'use client';

import Link from 'next/link';
import type { KeyboardEvent, ReactNode } from 'react';
import { useHoldToSelect } from '@/hooks/use-hold-to-select';

export function ChapterSelectionLink({
  href,
  children,
  selected,
  selectionMode,
  onSelect,
  onOpen,
  disabled,
  index,
  onNavigate,
  label,
  className,
}: {
  href: string;
  children: ReactNode;
  selected: boolean;
  selectionMode: boolean;
  onSelect: () => void;
  /** Optional custom open handler (e.g. lazy row creation before opening an anime preview episode). */
  onOpen?: () => void;
  disabled: boolean;
  index: number;
  onNavigate: (event: KeyboardEvent<HTMLElement>, index: number) => void;
  label: string;
  className?: string;
}) {
  const hold = useHoldToSelect({ onSelect, disabled });
  const baseClass = className ?? 'flex h-full min-w-0 flex-1 items-center gap-3 py-1 pl-2 pr-4';
  return (
    <Link
      {...hold}
      href={href}
      data-chapter-index={index}
      aria-label={`${label}${selected ? ', selected' : ', hold or press Space to select'}`}
      onKeyDown={(event) => {
        hold.onKeyDown(event);
        onNavigate(event, index);
      }}
      onClick={(event) => {
        if (selectionMode || disabled) {
          event.preventDefault();
          if (!disabled) onSelect();
          return;
        }
        if (
          onOpen &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          !event.altKey &&
          event.button === 0
        ) {
          event.preventDefault();
          onOpen();
        }
      }}
      className={`${baseClass} ${selected ? '' : 'group'}`}
    >
      {children}
    </Link>
  );
}
