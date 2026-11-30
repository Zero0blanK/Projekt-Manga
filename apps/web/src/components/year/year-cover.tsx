'use client';

import type { YearTitle } from '@/lib/reading-stats';
import { historyThumbnailUrl } from '@/lib/history-thumbnail';
import { Cover } from '@/components/cover';

/** A year title's cover, through the app's own cover component (proxy, retries, the
 * adult-cover blur setting). */
export function YearCover({ title, className }: { title: YearTitle; className: string }) {
  return (
    <Cover
      src={historyThumbnailUrl(
        title.thumbnail_url,
        title.source ?? '',
        title.manga_id,
        title.manga_slug,
      )}
      sourceId={title.source}
      mangaId={title.manga_id}
      rounded="rounded-lg"
      className={className}
    />
  );
}

const FAN_WIDTHS = {
  sm: 'w-12 sm:w-16',
  md: 'w-16 sm:w-24',
  lg: 'w-20 sm:w-32',
} as const;

/**
 * Covers fanned out like a hand of cards, the most read in the middle and on top. They
 * show what a number or a name stands for; the names are in the text beside them.
 */
export function CoverFan({
  titles,
  size = 'md',
  className = '',
}: {
  titles: readonly YearTitle[];
  size?: keyof typeof FAN_WIDTHS;
  className?: string;
}) {
  if (titles.length === 0) return null;
  // Most read in the middle, the rest alternating out to the sides: 4 2 0 1 3.
  const order = [
    ...titles.map((title, rank) => ({ title, rank })).filter(({ rank }) => rank % 2 === 0),
  ]
    .reverse()
    .concat(titles.map((title, rank) => ({ title, rank })).filter(({ rank }) => rank % 2 === 1));
  const middle = (order.length - 1) / 2;
  return (
    <div aria-hidden className={`flex items-end justify-center ${className}`}>
      {order.map(({ title, rank }, index) => {
        const offset = index - middle;
        return (
          <div
            key={title.title}
            className={`shrink-0 ${FAN_WIDTHS[size]} ${index > 0 ? '-ml-5 sm:-ml-8' : ''}`}
            style={{
              transform: `rotate(${offset * 6}deg) translateY(${Math.abs(offset) * 6}px)`,
              zIndex: titles.length - rank,
            }}
          >
            <YearCover
              title={title}
              className="aspect-[2/3] w-full shadow-2xl ring-1 ring-black/30"
            />
          </div>
        );
      })}
    </div>
  );
}
