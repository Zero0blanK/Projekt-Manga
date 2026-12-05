'use client';

import type { ReactNode } from 'react';
import { ExternalLink, Film } from 'lucide-react';
import type { AnimeMetadata } from '@projekt-manga/api-client';
import type { Manga } from '@/lib/manga-data';
import { kindOf, metaOf } from '@/lib/content-kinds';
import { useSetting } from '@/lib/app-store';
import { useTitleMetadata } from '@/lib/use-anime-metadata';
import { AnimeBackdrop, AnimeHero, animeAltTitle, animeTrailerHref } from '@/components/media';
import { MangaDetailBackLink } from '@/components/manga-detail/back-link';
import { MangaCoverDialog } from '@/components/manga-detail/cover-dialog';
import {
  MangaStatusLabel,
  MangaCredits,
  MangaSourceBadges,
  MangaStats,
  MangaStatTiles,
  GenrePills,
  genreHref,
} from '@/components/manga-detail/manga-info';
import { MangaSynopsis } from '@/components/manga-detail/synopsis';
import { DETAIL_FRAME, DETAIL_GRID } from '@/components/manga-detail/detail-frame';
import { SourceName } from '@/components/manga-detail/source-name';
import { TitleSidePanel } from '@/components/manga-detail/title-side-panel';

/** The setting that picks the title page layout: 'Classic' or 'Panels'. */
export const TITLE_LAYOUT_SETTING = 'titlePageLayout';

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
 * The shared shell for library detail pages and source previews, manga and anime alike.
 * Classic: the open `DETAIL_GRID` for manga and the cinematic `AnimeHero` for anime.
 * Panels (Settings › Appearance): a cover card with stat tiles beside an info panel.
 * Both fill what the source leaves out from AniList.
 */
export function MangaDetailLayout({
  manga: sourceManga,
  backHref,
  backLabel,
  actions,
  children,
}: {
  manga: Manga;
  /** Only used when there's no in-app history to go back to — a deep link or new tab. */
  backHref: string;
  backLabel: string;
  actions: ReactNode;
  children: ReactNode;
}) {
  const kind = kindOf(sourceManga);
  const meta = metaOf(sourceManga);
  const isCinematic = meta.detailHeroStyle === 'cinematic';
  const source = sourceManga.source || undefined;
  const { data: metadata } = useTitleMetadata({
    title: sourceManga.title,
    kind,
    mangaId: sourceManga.inLibrary ? sourceManga.id : undefined,
  });
  // Settings › Appearance › Library page › Title page layout.
  const panels = useSetting(TITLE_LAYOUT_SETTING, 'Classic') === 'Panels';
  const manga = withAniList(sourceManga, metadata);
  const altTitle = animeAltTitle(manga.title, metadata);
  const backdrop = (
    <AnimeBackdrop
      coverUrl={manga.thumbnailUrl}
      sourceId={source}
      mangaId={manga.inLibrary ? manga.id : undefined}
      accent={manga.accent}
      metadata={metadata}
    />
  );

  if (panels) {
    const trailerHref = animeTrailerHref(metadata);
    return (
      <div className="relative">
        {backdrop}

        <div className={DETAIL_FRAME}>
          <MangaDetailBackLink fallbackHref={backHref} fallbackLabel={backLabel} />

          <div className="mt-6 grid items-start gap-6 md:grid-cols-[260px_minmax(0,1fr)] lg:grid-cols-[320px_minmax(0,1fr)] lg:gap-8">
            <aside className="mx-auto w-full max-w-[20rem] space-y-3 md:max-w-none">
              <div className="rounded-2xl border border-border/50 bg-card/60 p-2">
                <MangaCoverDialog manga={sourceManga} />
              </div>
              <MangaStatTiles manga={manga} />
              <TitleSidePanel manga={manga} metadata={metadata} />
            </aside>

            <div className="min-w-0 space-y-6">
              <section className="overflow-hidden rounded-2xl border border-border/50 bg-card/60">
                <div className="p-5 sm:p-6">
                  <h1 className="text-display text-2xl leading-[1.05] text-foreground sm:text-4xl">
                    {manga.title}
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

              {children}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (isCinematic) {
    return (
      <div className="relative">
        {backdrop}

        <div className={DETAIL_FRAME}>
          <MangaDetailBackLink fallbackHref={backHref} fallbackLabel={backLabel} />

          <AnimeHero
            className="mt-4"
            title={sourceManga.title}
            kind={kind}
            coverUrl={sourceManga.thumbnailUrl}
            sourceId={source}
            mangaId={sourceManga.inLibrary ? sourceManga.id : undefined}
            accent={sourceManga.accent}
            poster={<MangaCoverDialog manga={sourceManga} />}
            status={sourceManga.status}
            sourceLabel={source ? <SourceName sourceId={source} /> : undefined}
            unitCount={sourceManga.chapters}
            authors={sourceManga.authors}
            stats={sourceManga.inLibrary ? <MangaStats manga={sourceManga} /> : undefined}
            genres={sourceManga.tags}
            genreHrefFor={source ? (tag) => genreHref(source, tag, kind) : undefined}
            synopsis={sourceManga.synopsis}
            metadata={metadata}
            actions={actions}
          />

          {children}
        </div>
      </div>
    );
  }

  return (
    <div className="relative">
      {backdrop}

      <div className={DETAIL_FRAME}>
        <MangaDetailBackLink fallbackHref={backHref} fallbackLabel={backLabel} />

        {/* On phones the cover sits beside the title instead of above it, and the rest
            spans the full width below, so the chapter list isn't pushed far down. From md
            up the info column runs beside the cover. */}
        <div className={DETAIL_GRID}>
          <div className="md:row-span-2">
            <MangaCoverDialog manga={sourceManga} />
          </div>

          <div className="min-w-0">
            <MangaStatusLabel status={manga.status} />
            <h1 className="mt-2 text-display text-2xl leading-[1.05] text-foreground sm:text-4xl md:text-5xl md:leading-[1.02]">
              {manga.title}
            </h1>
            {altTitle && <p className="mt-1 truncate text-sm text-muted-foreground">{altTitle}</p>}
            <MangaCredits manga={manga} />
            <MangaSourceBadges manga={manga} />
          </div>

          <div className="col-span-2 min-w-0 md:col-span-1 md:col-start-2">
            <MangaStats manga={manga} />
            <GenrePills tags={manga.tags} source={source} kind={kind} />
            <MangaSynopsis synopsis={manga.synopsis} />
            <div className="mt-6 flex flex-wrap items-center gap-2">{actions}</div>
          </div>
        </div>

        {children}
      </div>
    </div>
  );
}
