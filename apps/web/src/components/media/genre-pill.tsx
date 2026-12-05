import Link from 'next/link';
import { cn } from '@/lib/utils';

const PILL_CLASS =
  'inline-flex items-center rounded-full border border-border/60 px-2.5 py-0.5 text-xs text-muted-foreground';

/** One consistent genre chip across previews, title detail pages, watch info, and Discover. */
export function GenrePill({
  genre,
  href,
  className,
}: {
  genre: string;
  href?: string;
  className?: string;
}) {
  if (href) {
    return (
      <Link
        href={href}
        title={`More ${genre} titles`}
        className={cn(
          PILL_CLASS,
          'transition hover:border-primary/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
          className,
        )}
      >
        {genre}
      </Link>
    );
  }
  return <span className={cn(PILL_CLASS, className)}>{genre}</span>;
}

/** A wrapping list of genre pills. */
export function GenrePillList({
  genres,
  hrefFor,
  max,
  className,
}: {
  genres: string[];
  hrefFor?: (genre: string) => string;
  max?: number;
  className?: string;
}) {
  const list = max ? genres.slice(0, max) : genres;
  if (list.length === 0) return null;
  return (
    <ul className={cn('flex flex-wrap gap-1.5', className)} aria-label="Genres">
      {list.map((genre) => (
        <li key={genre}>
          <GenrePill genre={genre} href={hrefFor?.(genre)} />
        </li>
      ))}
    </ul>
  );
}
