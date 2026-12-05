'use client';

import { useRef, type ComponentType, type KeyboardEvent } from 'react';
import { cn } from '@/lib/utils';

export type SegmentedTabOption<T extends string> = {
  value: T;
  label: string;
  icon?: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  count?: number;
  disabled?: boolean;
};

/**
 * Pill-style segmented tab bar shared by kind switches (Manga · Anime), section switches
 * (Browse · Extensions), and Popular / Latest tabs.
 * Implements WAI-ARIA tabs: `role="tablist"`, `role="tab"`, `aria-selected`, roving tabindex,
 * and ArrowLeft / ArrowRight / Home / End keyboard navigation.
 */
export function SegmentedTabs<T extends string>({
  label,
  options,
  value,
  onChange,
  size = 'md',
  className,
}: {
  label: string;
  options: readonly SegmentedTabOption<T>[];
  value: T;
  onChange: (value: T) => void;
  size?: 'sm' | 'md';
  className?: string;
}) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const enabledIndices = options
    .map((option, index) => (option.disabled ? -1 : index))
    .filter((index) => index >= 0);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (enabledIndices.length <= 1) return;
    const pos = enabledIndices.indexOf(currentIndex);
    if (pos < 0) return;

    let nextPos: number;
    if (event.key === 'ArrowRight') nextPos = (pos + 1) % enabledIndices.length;
    else if (event.key === 'ArrowLeft')
      nextPos = (pos - 1 + enabledIndices.length) % enabledIndices.length;
    else if (event.key === 'Home') nextPos = 0;
    else if (event.key === 'End') nextPos = enabledIndices.length - 1;
    else return;

    event.preventDefault();
    const targetIndex = enabledIndices[nextPos];
    buttonRefs.current[targetIndex]?.focus();
    const nextOption = options[targetIndex];
    if (nextOption && nextOption.value !== value) {
      onChange(nextOption.value);
    }
  };

  return (
    <div
      role="tablist"
      aria-label={label}
      className={cn('inline-flex items-center rounded-full bg-muted p-1', className)}
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        const Icon = option.icon;
        return (
          <button
            key={option.value}
            ref={(element) => {
              buttonRefs.current[index] = element;
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            disabled={option.disabled}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => onKeyDown(event, index)}
            className={cn(
              'inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50',
              size === 'sm' ? 'px-3 py-1 text-xs' : 'px-4 py-1.5 text-sm',
              selected
                ? 'bg-background font-medium text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {Icon && <Icon className={size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4'} aria-hidden />}
            <span>{option.label}</span>
            {option.count !== undefined && (
              <span className="text-xs tabular-nums text-muted-foreground">{option.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
