'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ComponentType } from 'react';
import { scrollToTop } from '@/lib/scroll-to-top';

export type NavItem = {
  label: string;
  to: string;
  icon: ComponentType<{ size?: number; className?: string }>;
};

/** Dimensions shared by nav items and their outer wrappers (e.g. NavNotifications). */
export const NAV_WRAPPER_SIZE =
  'h-11 min-w-0 flex-1 sm:w-11 sm:flex-none sm:shrink-0 nav-labels:h-14 nav-labels:sm:w-[4.75rem] nav-sidebar:mx-auto nav-sidebar:h-11 nav-sidebar:w-11 nav-sidebar:nav-labels:mx-0 nav-sidebar:nav-labels:h-10 nav-sidebar:nav-labels:w-full';

/**
 * A nav bar item's box: 44px tall everywhere; on a phone the items share the bar's width,
 * so the bar stays one row even where a scrollbar or a small screen leaves less than the
 * seven 44px circles need. From sm up each is a 44px circle (or a full-width row in Sidebar
 * mode when labels are on).
 */
export const NAV_ITEM_SIZE = `${NAV_WRAPPER_SIZE} nav-labels:content-center nav-labels:gap-1 nav-labels:rounded-xl nav-sidebar:rounded-xl nav-sidebar:nav-labels:flex! nav-sidebar:nav-labels:items-center nav-sidebar:nav-labels:justify-start nav-sidebar:nav-labels:gap-3 nav-sidebar:nav-labels:px-3`;

/**
 * The item's name under its icon (or beside it in Sidebar mode), shown when labels are on.
 * On a phone seven items share the width, so a long name gives a `short` one there; the
 * item's accessible name must still contain it (so "Alerts" can be said to a voice control).
 */
export function NavLabel({ children, short }: { children: string; short?: string }) {
  const text =
    'hidden max-w-full truncate text-[10px] font-medium leading-none tracking-tight sm:px-0.5 sm:text-[11px] sm:tracking-normal nav-sidebar:nav-labels:px-0 nav-sidebar:nav-labels:text-sm nav-sidebar:nav-labels:leading-snug';
  return short ? (
    <>
      <span aria-hidden className={`${text} nav-labels:block sm:nav-labels:hidden`}>
        {short}
      </span>
      <span aria-hidden className={`${text} sm:nav-labels:block`}>
        {children}
      </span>
    </>
  ) : (
    <span aria-hidden className={`${text} nav-labels:block`}>
      {children}
    </span>
  );
}

/** The name on hover, for when labels are off. Pops below on top bar, to the right on sidebar. */
export const NAV_TOOLTIP =
  'pointer-events-none absolute -bottom-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md border border-border/60 bg-popover px-2 py-1 text-[10px] font-medium text-foreground opacity-0 shadow-sm transition group-hover:opacity-100 group-focus-visible:opacity-100 nav-labels:hidden nav-sidebar:bottom-auto nav-sidebar:left-[calc(100%+0.625rem)] nav-sidebar:top-1/2 nav-sidebar:translate-x-0 nav-sidebar:-translate-y-1/2';

export function NavButton({ item, active }: { item: NavItem; active: boolean }) {
  const Icon = item.icon;
  const pathname = usePathname();
  return (
    <Link
      href={item.to}
      aria-label={item.label}
      aria-current={active ? 'page' : undefined}
      onClick={(event) => {
        // Clicked again on its own page without query-string sub-state (e.g. ?view=extensions):
        // back to the top rather than a reload. If query params are active on the page, let
        // Link navigate cleanly to the base route so filters/tabs reset.
        if (
          pathname !== item.to ||
          (typeof window !== 'undefined' &&
            window.location.search !== '' &&
            !item.to.includes('?')) ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey
        ) {
          return;
        }
        event.preventDefault();
        scrollToTop();
      }}
      className={`group relative grid ${NAV_ITEM_SIZE} place-items-center rounded-full transition focus-visible:outline-2 focus-visible:outline-primary ${
        active
          ? 'bg-primary/15 text-primary'
          : 'text-muted-foreground hover:bg-accent hover:text-foreground'
      }`}
    >
      <Icon size={20} />
      <NavLabel>{item.label}</NavLabel>
      <span className={NAV_TOOLTIP}>{item.label}</span>
    </Link>
  );
}
