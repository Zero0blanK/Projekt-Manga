'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import type { AnimeMetadata } from '@projekt-manga/api-client';
import { ChevronDown, ChevronUp, Film } from 'lucide-react';
import { Cover } from '@/components/cover';
import { GenrePillList, animeAltTitle, animeTrailerHref } from '@/components/media';
import { TitleFacts } from '@/components/media/title-facts';
import type { Manga } from '@/lib/manga-data';
import { websiteUrl } from '@/lib/source-url';
import { cn } from '@/lib/utils';

const SYNOPSIS_CLAMP_THRESHOLD = 160;

const LINK_BUTTON =
  'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg border border-border/60 bg-background/60 px-2.5 text-xs font-medium text-foreground transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';

/**
 * The show under the player in the Panels watch layout: poster with trailer and AniList /
 * MyAnimeList links, then title, genres, synopsis and a grid of facts. The source's own
 * details come first; AniList fills what it leaves out.
 */
export function WatchTitleDetails({
  manga,
  metadata,
  episodeCount,
  titleHref,
  onBackToTitle,
}: {
  manga: Manga;
  metadata: AnimeMetadata | null | undefined;
  episodeCount: number | null;
  titleHref: string;
  /** Opened from a source preview that isn't in the library: go back rather than link. */
  onBackToTitle?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const toTitle = (children: ReactNode, className: string, label?: string) =>
    onBackToTitle ? (
      <button type="button" onClick={onBackToTitle} aria-label={label} className={className}>
        {children}
      </button>
    ) : (
      <Link href={titleHref} aria-label={label} className={className}>
        {children}
      </Link>
    );

  const synopsis = manga.synopsis.trim() || metadata?.description?.trim() || '';
  const canClamp = synopsis.length > SYNOPSIS_CLAMP_THRESHOLD || synopsis.includes('\n');
  const genres = manga.tags.length > 0 ? manga.tags : (metadata?.genres ?? []);
  const altTitle = animeAltTitle(manga.title, metadata);
  const trailer = animeTrailerHref(metadata);

  return (
    <article
      aria-label="Series details"
      className="flex flex-col gap-4 rounded-2xl border border-border/50 bg-card/60 p-4 sm:flex-row sm:p-5"
    >
      <div className="flex shrink-0 flex-row gap-3 sm:w-36 sm:flex-col">
        {toTitle(
          <Cover
            src={manga.thumbnailUrl}
            alt={manga.title}
            sourceId={manga.source}
            mangaId={manga.id}
            className="aspect-[2/3] w-24 sm:w-full"
            rounded="rounded-xl"
          />,
          'shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
          `View ${manga.title}`,
        )}
        <div className="flex flex-1 flex-col gap-1.5">
          {trailer && (
            <a href={trailer} target="_blank" rel="noreferrer" className={LINK_BUTTON}>
              <Film className="h-3.5 w-3.5" aria-hidden />
              Trailer
            </a>
          )}
          {metadata && (
            <div className="grid grid-cols-2 gap-1.5">
              {(() => {
                const primaryHref =
                  websiteUrl(metadata.source?.url) ??
                  (metadata.anilistId ? `https://anilist.co/anime/${metadata.anilistId}` : null);
                return primaryHref ? (
                  <a
                    href={primaryHref}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`Open on ${metadata.source?.name ?? 'AniList'}`}
                    className={LINK_BUTTON}
                  >
                    {metadata.source?.name ?? 'AniList'}
                  </a>
                ) : null;
              })()}
              {metadata.malId ? (
                <a
                  href={`https://myanimelist.net/anime/${metadata.malId}`}
                  target="_blank"
                  rel="noreferrer"
                  aria-label="Open on MyAnimeList"
                  className={LINK_BUTTON}
                >
                  MAL
                </a>
              ) : null}
            </div>
          )}
        </div>
      </div>

      <div className="min-w-0 flex-1 space-y-3">
        <div>
          <h2 className="text-lg font-semibold leading-snug text-foreground">
            {toTitle(
              manga.title,
              'text-left transition hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
            )}
          </h2>
          {altTitle && <p className="mt-0.5 text-sm italic text-muted-foreground">{altTitle}</p>}
        </div>

        {genres.length > 0 && <GenrePillList genres={genres} />}

        {synopsis && (
          <div className="rounded-xl border border-border/50 bg-background/40 p-3">
            <p
              className={cn(
                'whitespace-pre-line text-sm leading-relaxed text-muted-foreground',
                !expanded && canClamp && 'line-clamp-4',
              )}
            >
              {synopsis}
            </p>
            {canClamp && (
              <button
                type="button"
                onClick={() => setExpanded((value) => !value)}
                aria-expanded={expanded}
                className="mt-1 inline-flex min-h-8 items-center gap-1 rounded-lg px-1.5 text-xs font-medium text-primary transition hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                {expanded ? 'Show less' : 'Show more'}
                {expanded ? (
                  <ChevronUp className="h-3.5 w-3.5" aria-hidden />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden />
                )}
              </button>
            )}
          </div>
        )}

        <TitleFacts
          manga={{ ...manga, kind: 'anime' }}
          metadata={metadata}
          unitCount={episodeCount}
          className="gap-x-6 sm:grid-cols-2"
        />
      </div>
    </article>
  );
}
