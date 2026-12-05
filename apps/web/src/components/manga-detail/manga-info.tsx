import { Star } from 'lucide-react';
import type { ContentKind } from '@projekt-manga/types';
import { SourceName } from './source-name';
import { artistLine, authorLine, formatRelative, groupLine, type Manga } from '@/lib/manga-data';
import { metaOf } from '@/lib/content-kinds';
import { GenrePillList } from '@/components/media';

export function MangaStatusLabel({ status }: { status: Manga['status']; kind?: ContentKind }) {
  return (
    <div className="text-[10px] font-semibold uppercase leading-none tracking-[0.2em] text-primary">
      {status}
    </div>
  );
}

/** Story/Art/Scanlation credit lines — each supports multiple names. */
export function MangaCredits({ manga }: { manga: Manga }) {
  return (
    <div className="mt-2 space-y-0.5 text-sm text-muted-foreground">
      <p>Story: {authorLine(manga)}</p>
      <p>Art: {artistLine(manga)}</p>
      {groupLine(manga) && <p>Scanlation: {groupLine(manga)}</p>}
    </div>
  );
}

/** The source this title was added from — a manga belongs to exactly one source. */
export function MangaSourceBadges({ manga }: { manga: Manga }) {
  if (!manga.source) return null;

  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      From
      <span
        className="flex items-center gap-1 rounded-full border border-border/60 bg-surface/60 px-2 py-0.5 font-medium text-foreground"
        style={{ background: manga.accent + '22' }}
      >
        <SourceName sourceId={manga.source} />
      </span>
    </div>
  );
}

/** The Panels title layout's stat row under the cover: rating, count and last update. */
export function MangaStatTiles({ manga }: { manga: Manga }) {
  const meta = metaOf(manga);
  const tiles = [
    { label: 'Rating', value: manga.rating !== null ? manga.rating.toFixed(1) : '—' },
    { label: manga.chapters === 1 ? meta.unit : meta.units, value: String(manga.chapters) },
    { label: 'Updated', value: formatRelative(manga.updatedAt) },
  ];
  return (
    <dl className="grid grid-cols-3 gap-2">
      {tiles.map((tile) => (
        <div
          key={tile.label}
          className="flex min-w-0 flex-col-reverse rounded-xl border border-border/50 bg-card/60 px-2 py-2.5 text-center"
        >
          <dt className="mt-0.5 truncate text-[11px] text-muted-foreground">{tile.label}</dt>
          <dd className="truncate text-sm font-semibold tabular-nums text-foreground">
            {tile.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function MangaStats({ manga }: { manga: Manga }) {
  return (
    <div className="mt-4 flex items-center gap-4 text-xs text-muted-foreground">
      <span className="flex items-center gap-1">
        {/* An outline star for "no rating"; a filled one would look like a score. */}
        <Star
          aria-hidden="true"
          className={`h-3.5 w-3.5 ${manga.rating !== null ? 'fill-primary text-primary' : 'text-muted-foreground'}`}
        />
        <span
          className={
            manga.rating !== null
              ? 'text-foreground font-semibold tabular-nums'
              : 'text-muted-foreground'
          }
        >
          {manga.rating !== null ? manga.rating.toFixed(1) : 'Not rated'}
        </span>
      </span>
      <span>·</span>
      <span>
        {manga.chapters}{' '}
        {manga.chapters === 1
          ? metaOf(manga).unit.toLowerCase()
          : metaOf(manga).units.toLowerCase()}
      </span>
      <span>·</span>
      <span>Updated {formatRelative(manga.updatedAt)}</span>
    </div>
  );
}

/** Where a genre pill leads: the title's source, browsing that genre. */
export function genreHref(source: string, genre: string, kind?: ContentKind): string {
  const params = new URLSearchParams({ source, genre });
  if (kind) params.set('kind', kind);
  return `/discover/popular?${params}`;
}

/** The title's genres; each opens its source's titles in that genre, when it has a source. */
export function GenrePills({
  tags,
  source,
  kind,
}: {
  tags: string[];
  source?: string;
  kind?: ContentKind;
}) {
  return (
    <GenrePillList
      genres={tags}
      hrefFor={source ? (tag) => genreHref(source, tag, kind) : undefined}
      className="mt-4"
    />
  );
}
