'use client';

import { memo, type ComponentPropsWithoutRef, type MouseEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { Cover } from '@/components/cover';
import { cn } from '@/lib/utils';

export type PosterBadgeTone = 'primary' | 'destructive' | 'muted' | 'new';
export type PosterBadgePosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export type PosterBadge = {
  label: string;
  tone?: PosterBadgeTone;
  position?: PosterBadgePosition;
  title?: string;
};

const BADGE_TONE_CLASSES: Record<PosterBadgeTone, string> = {
  primary: 'bg-primary text-primary-foreground shadow-sm',
  destructive: 'bg-destructive text-destructive-foreground shadow-sm',
  muted: 'bg-black/75 text-white',
  new: 'bg-emerald-600 text-white shadow-sm',
};

const POSITION_CLASSES: Record<PosterBadgePosition, string> = {
  'top-left': 'left-2 top-2',
  'top-right': 'right-2 top-2',
  'bottom-left': 'bottom-2 left-2',
  'bottom-right': 'bottom-2 right-2',
};

export interface PosterCardProps {
  href: string;
  title: string;
  coverSrc: string | null;
  sourceId?: string;
  mangaId?: string;
  badges?: PosterBadge[];
  subtitle?: ReactNode;
  rank?: number;
  priority?: boolean;
  /** Compact mode places the title over the bottom of the cover instead of below it. */
  compact?: boolean;
  /** Optional custom overlay inside the cover container (e.g. loading, selection ring, badges). */
  overlay?: ReactNode;
  /** Optional floating interactive control rendered outside `<Link>` so buttons aren't nested in anchors. */
  action?: ReactNode;
  /** Extra line rendered below the title/subtitle (or inside the compact cover scrim). */
  belowTitle?: ReactNode;
  /** Extra elements inside the `<Link>` (such as a Next.js LinkPending status probe). */
  linkChildren?: ReactNode;
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
  onContextMenu?: (event: MouseEvent<HTMLAnchorElement>) => void;
  linkProps?: Omit<
    ComponentPropsWithoutRef<typeof Link>,
    'href' | 'className' | 'children' | 'onClick' | 'onContextMenu'
  > &
    Partial<Record<`data-${string}`, string | number | boolean | undefined>>;
  className?: string;
}

/**
 * The shared 2:3 poster card used across Discover and Library for every media kind.
 * Hover lifts the poster slightly, focus draws a visible primary ring, and titles clamp to 2 lines.
 */
export const PosterCard = memo(function PosterCard({
  href,
  title,
  coverSrc,
  sourceId,
  mangaId,
  badges = [],
  subtitle,
  rank,
  priority = false,
  compact = false,
  overlay,
  action,
  belowTitle,
  linkChildren,
  onClick,
  onContextMenu,
  linkProps,
  className,
}: PosterCardProps) {
  const byPosition = new Map<PosterBadgePosition, PosterBadge[]>();
  for (const badge of badges) {
    const pos = badge.position ?? 'top-left';
    const list = byPosition.get(pos) ?? [];
    list.push(badge);
    byPosition.set(pos, list);
  }

  return (
    <div className={cn('pm-grid-card group relative flex flex-col', className)}>
      <Link
        {...linkProps}
        href={href}
        onClick={onClick}
        onContextMenu={onContextMenu}
        className="block rounded-xl focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary"
      >
        <div className="@container relative overflow-hidden rounded-xl shadow-cover transition-transform duration-200 group-hover:-translate-y-0.5">
          <Cover
            src={coverSrc}
            alt={title}
            sourceId={sourceId}
            mangaId={mangaId}
            className="aspect-[2/3] w-full"
            rounded="rounded-xl"
            priority={priority}
          />
          {rank !== undefined && (
            <span className="absolute left-2 top-2 z-10 grid h-6 min-w-6 place-items-center rounded-full bg-primary px-1.5 text-[10px] font-bold tabular-nums text-primary-foreground shadow-glow">
              #{rank}
            </span>
          )}
          {Array.from(byPosition.entries()).map(([position, group]) => (
            <div
              key={position}
              className={cn(
                'pointer-events-none absolute z-10 flex flex-wrap items-center gap-1',
                POSITION_CLASSES[position],
                position === 'top-left' && rank !== undefined && 'top-9',
              )}
            >
              {group.map((badge, index) => (
                <span
                  key={`${badge.label}-${index}`}
                  title={badge.title}
                  className={cn(
                    'rounded-full px-2 py-0.5 text-[10px] font-semibold leading-tight',
                    BADGE_TONE_CLASSES[badge.tone ?? 'primary'],
                  )}
                >
                  {badge.label}
                </span>
              ))}
            </div>
          ))}
          {overlay}
          {compact && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 rounded-b-xl bg-linear-to-t from-black/85 via-black/50 to-transparent px-2.5 pb-2 pt-8">
              <h3 className="line-clamp-2 text-xs font-semibold text-white">{title}</h3>
              {belowTitle}
            </div>
          )}
        </div>
        {!compact && (
          <div className="mt-2 px-0.5">
            <h3 className="line-clamp-2 text-sm font-medium leading-snug text-foreground transition-colors group-hover:text-primary">
              {title}
            </h3>
            {subtitle && (
              <p className="mt-0.5 truncate text-xs text-muted-foreground">{subtitle}</p>
            )}
            {belowTitle}
          </div>
        )}
        {linkChildren}
      </Link>
      {action}
    </div>
  );
});
