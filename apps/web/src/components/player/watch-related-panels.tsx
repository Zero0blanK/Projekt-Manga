'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { buildImageProxyUrl, type TitleRelation } from '@projekt-manga/api-client';
import { Star } from 'lucide-react';
import { formatTitleFormat } from '@/components/media';
import { useTitleRelations } from '@/lib/use-anime-metadata';
import { cn } from '@/lib/utils';

const KIND_BY_TYPE = { ANIME: 'anime', MANGA: 'manga' } as const;

/** AniList entries aren't in the library, so each one opens a search for it across sources. */
const searchHref = (entry: TitleRelation) =>
  `/discover?kind=${KIND_BY_TYPE[entry.type]}&q=${encodeURIComponent(entry.title)}`;

const relationLabel = (relation: string | null) =>
  relation ? relation.charAt(0) + relation.slice(1).replace(/_/g, ' ').toLowerCase() : null;

const entryLine = (entry: TitleRelation) =>
  [
    formatTitleFormat(entry.format, null),
    entry.startYear,
    entry.episodes && `${entry.episodes} eps`,
  ]
    .filter(Boolean)
    .join(' · ');

const coverSrc = (entry: TitleRelation) =>
  entry.coverImage ? buildImageProxyUrl(entry.coverImage) : null;

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="rounded-2xl border border-border/50 bg-card/60 p-3">
      <h2 className="px-0.5 pb-2.5 text-sm font-semibold text-foreground">{title}</h2>
      {children}
    </section>
  );
}

function EntryRow({ entry, tag }: { entry: TitleRelation; tag: ReactNode }) {
  const src = coverSrc(entry);
  return (
    <li>
      <Link
        href={searchHref(entry)}
        className="flex items-center gap-3 rounded-xl p-1.5 transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      >
        {src ? (
          // An AniList cover through the image proxy; next/image can't optimize the proxy.
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={src}
            alt=""
            loading="lazy"
            className="h-16 w-11 shrink-0 rounded-md object-cover"
          />
        ) : (
          <span className="h-16 w-11 shrink-0 rounded-md bg-muted" />
        )}
        <span className="min-w-0 flex-1">
          {tag && (
            <span className="block text-[11px] font-medium uppercase tracking-wide text-primary">
              {tag}
            </span>
          )}
          <span className="line-clamp-2 text-sm leading-snug text-foreground">{entry.title}</span>
          <span className="block truncate text-xs text-muted-foreground">{entryLine(entry)}</span>
        </span>
      </Link>
    </li>
  );
}

function SeasonTile({ entry }: { entry: TitleRelation }) {
  const src = coverSrc(entry);
  const body = (
    <>
      {src && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt=""
          loading="lazy"
          className="absolute inset-0 h-full w-full object-cover opacity-50 transition group-hover:opacity-70"
        />
      )}
      <span className="absolute inset-0 bg-black/50" aria-hidden />
      <span className="relative line-clamp-2 text-xs font-semibold leading-snug text-white">
        {entry.title}
      </span>
      <span className="relative text-[11px] text-white/75">
        {entry.current ? 'Watching' : entryLine(entry)}
      </span>
    </>
  );
  const tile =
    'group relative flex h-20 flex-col justify-end gap-0.5 overflow-hidden rounded-xl bg-muted p-2.5';
  return entry.current ? (
    <div aria-current="true" className={cn(tile, 'ring-2 ring-primary')}>
      {body}
    </div>
  ) : (
    <Link
      href={searchHref(entry)}
      className={cn(
        tile,
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
      )}
    >
      {body}
    </Link>
  );
}

/**
 * Seasons, related entries and recommendations from AniList, under the episode list in the
 * Panels watch layout. Nothing shows until AniList knows the title; empty lists hide.
 */
export function WatchRelatedPanels({ anilistId }: { anilistId: number | null | undefined }) {
  const { data, isLoading } = useTitleRelations(anilistId);

  if (isLoading) {
    return (
      <div
        aria-busy
        aria-label="Loading related titles"
        className="space-y-1 rounded-2xl border border-border/50 bg-card/60 p-3"
      >
        <div className="mb-2 h-4 w-24 animate-pulse rounded bg-muted" />
        {[0, 1, 2].map((item) => (
          <div key={item} className="flex gap-3 p-1.5">
            <div className="h-16 w-11 animate-pulse rounded-md bg-muted" />
            <div className="flex-1 space-y-2 py-1">
              <div className="h-3 w-3/4 animate-pulse rounded bg-muted" />
              <div className="h-3 w-1/2 animate-pulse rounded bg-muted" />
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (!data) return null;
  const { seasons, related, recommendations } = data;

  return (
    <>
      {seasons.length > 0 && (
        <Panel title="Seasons">
          <ol className="grid grid-cols-2 gap-2">
            {seasons.map((entry) => (
              <li key={entry.anilistId}>
                <SeasonTile entry={entry} />
              </li>
            ))}
          </ol>
        </Panel>
      )}
      {related.length > 0 && (
        <Panel title="Related">
          <ul className="space-y-0.5">
            {related.map((entry) => (
              <EntryRow key={entry.anilistId} entry={entry} tag={relationLabel(entry.relation)} />
            ))}
          </ul>
        </Panel>
      )}
      {recommendations.length > 0 && (
        <Panel title="Recommendations">
          <ul className="space-y-0.5">
            {recommendations.map((entry) => (
              <EntryRow
                key={entry.anilistId}
                entry={entry}
                tag={
                  entry.averageScore ? (
                    <span className="inline-flex items-center gap-1">
                      <Star className="h-3 w-3 fill-current" aria-hidden />
                      {entry.averageScore}%
                    </span>
                  ) : null
                }
              />
            ))}
          </ul>
        </Panel>
      )}
    </>
  );
}
