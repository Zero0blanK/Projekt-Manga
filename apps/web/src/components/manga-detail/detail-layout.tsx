'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { ExternalLink, Film } from 'lucide-react';
import type { AnimeMetadata } from '@projekt-manga/api-client';
import type { Manga } from '@/lib/manga-data';
import { kindOf, metaOf } from '@/lib/content-kinds';
import { useTitleMetadata } from '@/lib/use-anime-metadata';
import { AnimeBackdrop, animeAltTitle, animeTrailerHref } from '@/components/media';
import { MangaDetailBackLink } from '@/components/manga-detail/back-link';
import { MangaCoverDialog } from '@/components/manga-detail/cover-dialog';
import {
  MangaCredits,
  MangaSourceBadges,
  MangaStatTiles,
  GenrePills,
  discoverSearchHref,
} from '@/components/manga-detail/manga-info';
import { MangaSynopsis } from '@/components/manga-detail/synopsis';
import { DETAIL_FRAME } from '@/components/manga-detail/detail-frame';
import { TitleSidePanel } from '@/components/manga-detail/title-side-panel';

const known = (names: string[] | null | undefined) =>
  !!names?.some((name) => name.trim() && name.trim().toLowerCase() !== 'unknown');

/**
 * The title as the page shows it: the source's own values first, with the gaps filled from
 * AniList (a rating, Story/Art credits for an "Unknown" author, extra genres, a synopsis).
 */
function withAniList(manga: Manga, metadata: AnimeMetadata | null | undefined): Manga {
  if (!metadata) return manga;
  const staff = (role: RegExp) =>
    (metadata.staff ?? []).filter((member) => role.test(member.role)).map((m) => m.name);
  const story = staff(/story|original/i);
  const art = staff(/art/i);
  const score = metadata.averageScore ? metadata.averageScore / 10 : null;
  return {
    ...manga,
    rating: manga.rating ?? score,
    authors: known(manga.authors) || story.length === 0 ? manga.authors : story,
    artists: known(manga.artists) || art.length === 0 ? manga.artists : art,
    tags: [
      ...new Map(
        [...manga.tags, ...metadata.genres].map((genre) => [genre.trim().toLowerCase(), genre]),
      ).values(),
    ],
    synopsis: manga.synopsis?.trim() || metadata.description?.trim() || '',
  };
}

/**
 * The shared shell for library detail pages and source previews, manga and anime alike:
 * a cover card with stat tiles and details beside an info panel and chapter/episode list,
 * filling what the source leaves out from AniList.
 */
export function MangaDetailLayout({
  manga: sourceManga,
  placeholderCoverUrl,
  backHref,
  backLabel,
  actions,
  children,
}: {
  manga: Manga;
  /** Already-painted cover URL (e.g. from a browse card) kept visible while the full cover loads. */
  placeholderCoverUrl?: string | null;
  /** Only used when there's no in-app history to go back to — a deep link or new tab. */
  backHref: string;
  backLabel: string;
  actions: ReactNode;
  children: ReactNode;
}) {
  const kind = kindOf(sourceManga);
  const meta = metaOf(sourceManga);
  const source = sourceManga.source || undefined;
  const { data: metadata } = useTitleMetadata({
    title: sourceManga.title,
    kind,
    mangaId: sourceManga.inLibrary ? sourceManga.id : undefined,
  });
  const manga = withAniList(sourceManga, metadata);
  const altTitle = animeAltTitle(manga.title, metadata);
  const trailerHref = animeTrailerHref(metadata);

  return (
    <div className="relative">
      <AnimeBackdrop
        coverUrl={manga.thumbnailUrl}
        sourceId={source}
        mangaId={manga.inLibrary ? manga.id : undefined}
        accent={manga.accent}
        metadata={metadata}
      />

      <div className={DETAIL_FRAME}>
        <MangaDetailBackLink fallbackHref={backHref} fallbackLabel={backLabel} />

        <div className="mt-6 grid items-start gap-6 md:grid-cols-[260px_minmax(0,1fr)] lg:grid-cols-[320px_minmax(0,1fr)] lg:gap-8">
          {/* On phones both columns dissolve into one ordered stack, so the title and its
              Continue button come right after the cover instead of below the details. */}
          <aside className="w-full space-y-3 max-md:contents">
            <div className="mx-auto w-full max-w-[14rem] rounded-2xl border border-border/50 bg-card/60 p-2 max-md:order-1 md:max-w-none">
              <MangaCoverDialog manga={sourceManga} placeholderCoverUrl={placeholderCoverUrl} />
            </div>
            <div className="max-md:order-3">
              <MangaStatTiles manga={manga} />
            </div>
            <div className="max-md:order-4">
              <TitleSidePanel manga={manga} metadata={metadata} />
            </div>
          </aside>

          <div className="min-w-0 space-y-6 max-md:contents">
            <section className="overflow-hidden rounded-2xl border border-border/50 bg-card/60 max-md:order-2">
              <div className="p-5 sm:p-6">
                <h1 className="text-display break-words [overflow-wrap:anywhere] text-2xl leading-[1.05] text-foreground sm:text-4xl">
                  {manga.title.trim() ? (
                    <Link
                      href={discoverSearchHref(manga.title, kind)}
                      title={`Search "${manga.title}" across all sources in Discover`}
                      className="inline-block rounded-sm transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {manga.title}
                    </Link>
                  ) : (
                    manga.title
                  )}
                </h1>
                {altTitle && (
                  <p className="mt-1 truncate text-sm text-muted-foreground">{altTitle}</p>
                )}
                {meta.showMangaCredits && <MangaCredits manga={manga} />}
                <MangaSourceBadges manga={manga} />
                <GenrePills tags={manga.tags} source={source} kind={kind} />
                <MangaSynopsis synopsis={manga.synopsis} />
              </div>
              <div className="flex flex-wrap items-center gap-2 border-t border-border/50 bg-background/40 px-5 py-4 sm:px-6">
                {actions}
                {trailerHref && (
                  <a
                    href={trailerHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-background/60 px-4 py-2.5 text-sm font-medium text-foreground transition hover:border-primary/50 hover:bg-accent"
                  >
                    <Film className="h-4 w-4 text-primary" aria-hidden="true" />
                    Trailer
                    <ExternalLink
                      className="h-3.5 w-3.5 text-muted-foreground"
                      aria-hidden="true"
                    />
                  </a>
                )}
              </div>
            </section>

            <div className="min-w-0 space-y-6 max-md:order-5">{children}</div>
          </div>
        </div>
      </div>
    </div>
  );
}
