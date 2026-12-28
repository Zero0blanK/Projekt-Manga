'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { buildImageProxyUrl, type AnimeMetadata } from '@projekt-manga/api-client';
import type { ContentKind } from '@projekt-manga/types';
import { Calendar, Clock, ExternalLink, Film, Radio, Star, Tv } from 'lucide-react';
import { Cover } from '@/components/cover';
import { useCoverBlur } from '@/components/discover/cover-privacy-provider';
import { KIND_META } from '@/lib/content-kinds';
import { coverAtWidth } from '@/lib/cover-url';
import { cn } from '@/lib/utils';
import { GenrePillList } from './genre-pill';
import { StatusPill, normalizeStatus } from './status-pill';

export interface AnimeHeroProps {
  title: string;
  kind: ContentKind;
  coverUrl?: string | null;
  sourceId?: string;
  mangaId?: string;
  /** Optional custom poster node (e.g. MangaCoverDialog on library detail). */
  poster?: ReactNode;
  /** Optional fallback accent tint used when no backdrop image is shown. */
  accent?: string;
  status?: string | null;
  sourceLabel?: ReactNode;
  /** Source-reported episode count. */
  unitCount?: number;
  /** Source-reported studios / authors to merge with AniList studios. */
  authors?: string[] | null;
  /** Optional extra stats slot (e.g. library rating/updated timestamp). */
  stats?: ReactNode;
  genres?: string[];
  genreHrefFor?: (genre: string) => string;
  maxGenres?: number;
  synopsis?: string | null;
  /** Live AniList enrichment metadata (optional; degrades cleanly when null/loading). */
  metadata?: AnimeMetadata | null;
  actions?: ReactNode;
  className?: string;
}

const FORMAT_LABELS: Record<string, string> = {
  TV: 'TV',
  TV_SHORT: 'TV Short',
  MOVIE: 'Movie',
  SPECIAL: 'Special',
  OVA: 'OVA',
  ONA: 'ONA',
  MUSIC: 'Music',
  MANGA: 'Manga',
  NOVEL: 'Novel',
  ONE_SHOT: 'One-shot',
};

/** A comic's AniList type: its format, with a manga from Korea or China named as such. */
export function formatTitleFormat(
  raw: string | null | undefined,
  country: string | null | undefined,
): string | null {
  if (raw?.trim().toUpperCase() === 'MANGA') {
    const origin = country?.trim().toUpperCase();
    if (origin === 'KR') return 'Manhwa';
    if (origin === 'CN' || origin === 'TW') return 'Manhua';
  }
  return formatAnimeFormat(raw);
}

const SEASON_LABELS: Record<string, string> = {
  WINTER: 'Winter',
  SPRING: 'Spring',
  SUMMER: 'Summer',
  FALL: 'Fall',
};

const YOUTUBE_ID_PATTERN = /^[A-Za-z0-9_-]{6,32}$/;

function formatAnimeFormat(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const key = raw.trim().toUpperCase();
  return FORMAT_LABELS[key] ?? raw;
}

export function formatSeasonYear(
  season: string | null | undefined,
  year: number | null | undefined,
): string | null {
  const seasonLabel = season ? (SEASON_LABELS[season.trim().toUpperCase()] ?? season) : null;
  if (seasonLabel && year) return `${seasonLabel} ${year}`;
  if (year) return String(year);
  return seasonLabel;
}

function normalizeAniListStatus(status: string | null | undefined): string | null {
  if (!status) return null;
  const upper = status.trim().toUpperCase();
  if (upper === 'RELEASING') return 'ONGOING';
  if (upper === 'FINISHED') return 'COMPLETED';
  if (upper === 'HIATUS') return 'HIATUS';
  if (upper === 'CANCELLED') return 'CANCELLED';
  return null;
}

export function formatNextAiringCountdown(airingAtSec: number, nowMs: number): string | null {
  const diffSec = Math.floor(airingAtSec - nowMs / 1000);
  if (diffSec <= 0) return null;
  const days = Math.floor(diffSec / 86_400);
  const hours = Math.floor((diffSec % 86_400) / 3_600);
  const minutes = Math.floor((diffSec % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${Math.max(1, minutes)}m`;
}

function dedupeStrings(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const value = raw?.trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

/** A YouTube link for the AniList trailer, or null when there is none we can link to. */
export function animeTrailerHref(metadata?: AnimeMetadata | null): string | null {
  const trailer = metadata?.trailer;
  if (!trailer) return null;
  if (trailer.site.trim().toLowerCase() !== 'youtube') return null;
  if (!YOUTUBE_ID_PATTERN.test(trailer.id)) return null;
  return `https://www.youtube.com/watch?v=${encodeURIComponent(trailer.id)}`;
}

const CHIP =
  'inline-flex items-center gap-1 rounded-full border border-border/60 bg-background/60 px-2.5 py-1 text-foreground/85 backdrop-blur-sm';

/**
 * The AniList strip under a title: score, status, type, season or start year, episode
 * length, how many episodes or chapters (and volumes), and the next episode's countdown.
 * Each chip shows only when known.
 */
export function TitleMetaChips({
  kind,
  status,
  unitCount,
  metadata,
}: {
  kind: ContentKind;
  status?: string | null;
  /** Source-reported episode count. */
  unitCount?: number;
  metadata?: AnimeMetadata | null;
}) {
  const meta = KIND_META[kind];
  const resolvedStatus = normalizeStatus(status)
    ? status
    : normalizeAniListStatus(metadata?.status);
  const isUpcoming =
    !resolvedStatus && metadata?.status?.trim().toUpperCase() === 'NOT_YET_RELEASED';
  const scoreText =
    typeof metadata?.averageScore === 'number' && metadata.averageScore > 0
      ? (metadata.averageScore / 10).toFixed(1)
      : null;
  const formatText = formatTitleFormat(metadata?.format, metadata?.countryOfOrigin);
  const seasonText =
    formatSeasonYear(metadata?.season, metadata?.seasonYear) ??
    (metadata?.startYear ? String(metadata.startYear) : null);
  const volumesText =
    typeof metadata?.volumes === 'number' && metadata.volumes > 0
      ? `${metadata.volumes} ${metadata.volumes === 1 ? 'volume' : 'volumes'}`
      : null;
  const durationText =
    typeof metadata?.duration === 'number' && metadata.duration > 0
      ? `${metadata.duration}m`
      : null;

  const unitWord = (n: number) => (n === 1 ? meta.unit : meta.units).toLowerCase();
  // AniList fills `episodes` for anime and `chapters` for manga, never both.
  const metaTotal = metadata?.episodes || metadata?.chapters;
  const metaEpisodes = typeof metaTotal === 'number' && metaTotal > 0 ? metaTotal : null;
  const episodesText =
    unitCount !== undefined && unitCount > 0
      ? metaEpisodes && metaEpisodes > unitCount
        ? `${unitCount} / ${metaEpisodes} ${meta.units.toLowerCase()}`
        : `${unitCount} ${unitWord(unitCount)}`
      : metaEpisodes
        ? `${metaEpisodes} ${unitWord(metaEpisodes)}`
        : null;

  const [nowMs, setNowMs] = useState(() => Date.now());
  const nextAiringAt = metadata?.nextAiringEpisode?.airingAt ?? null;
  useEffect(() => {
    if (!nextAiringAt) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [nextAiringAt]);
  const next = metadata?.nextAiringEpisode;
  const countdown = next ? formatNextAiringCountdown(next.airingAt, nowMs) : null;
  const nextAiringLabel = next && countdown ? `Ep ${next.episode} in ${countdown}` : null;

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs font-medium">
      {scoreText && (
        <span
          title="AniList average score"
          className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2.5 py-1 text-amber-600 dark:text-amber-300"
        >
          <Star className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
          <span className="tabular-nums font-semibold">{scoreText}</span>
        </span>
      )}

      {resolvedStatus && (
        <span className="inline-flex items-center rounded-full border border-border/60 bg-background/60 px-2.5 py-1 backdrop-blur-sm">
          <StatusPill status={resolvedStatus} kind={kind} className="text-xs" />
        </span>
      )}

      {isUpcoming && (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/15 px-2.5 py-1 text-sky-600 dark:text-sky-300">
          Upcoming
        </span>
      )}

      {formatText && (
        <span className={CHIP}>
          <Tv className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
          {formatText}
        </span>
      )}

      {seasonText && (
        <span className={CHIP}>
          <Calendar className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
          {seasonText}
        </span>
      )}

      {durationText && (
        <span className={cn(CHIP, 'tabular-nums')}>
          <Clock className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
          {durationText}
        </span>
      )}

      {episodesText && <span className={cn(CHIP, 'tabular-nums')}>{episodesText}</span>}

      {volumesText && <span className={cn(CHIP, 'tabular-nums')}>{volumesText}</span>}

      {nextAiringLabel && (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/35 bg-primary/15 px-2.5 py-1 tabular-nums font-semibold text-primary">
          <Radio className="h-3 w-3" aria-hidden="true" />
          {nextAiringLabel}
        </span>
      )}
    </div>
  );
}

/** The other names of an anime (English or romaji, and native) that differ from `title`. */
export function animeAltTitle(title: string, metadata?: AnimeMetadata | null): string | null {
  if (!metadata) return null;
  const primaryLower = title.trim().toLowerCase();
  const parts: string[] = [];
  const english = metadata.titleEnglish?.trim();
  const romaji = metadata.titleRomaji?.trim();
  const native = metadata.titleNative?.trim();

  if (english && english.toLowerCase() !== primaryLower) {
    parts.push(english);
  } else if (romaji && romaji.toLowerCase() !== primaryLower) {
    parts.push(romaji);
  }

  if (
    native &&
    native.toLowerCase() !== primaryLower &&
    !parts.some((p) => p.toLowerCase() === native.toLowerCase())
  ) {
    parts.push(native);
  }

  return parts.length > 0 ? parts.join(' · ') : null;
}

export interface AnimeBackdropProps {
  coverUrl?: string | null;
  sourceId?: string;
  mangaId?: string;
  accent?: string;
  metadata?: AnimeMetadata | null;
}

/**
 * Full-bleed top backdrop scoped to the entire width and top of the page (extending
 * behind the floating navigation bar) and dissolving smoothly into `bg-background` so
 * there are no hard horizontal or top edges.
 */
export function AnimeBackdrop({
  coverUrl,
  sourceId,
  mangaId,
  accent,
  metadata,
}: AnimeBackdropProps) {
  const blurCover = useCoverBlur(sourceId, mangaId);
  const [bannerFailed, setBannerFailed] = useState(false);
  const [bannerLoaded, setBannerLoaded] = useState(false);

  const bannerUrl = useMemo(() => {
    if (!metadata?.bannerImage || blurCover) return null;
    return buildImageProxyUrl(metadata.bannerImage);
  }, [metadata?.bannerImage, blurCover]);

  useEffect(() => {
    setBannerFailed(false);
    setBannerLoaded(false);
  }, [bannerUrl]);

  const effectiveCoverUrl = useMemo(() => {
    if (coverUrl) return coverUrl;
    if (metadata?.coverImage) return buildImageProxyUrl(metadata.coverImage);
    return null;
  }, [coverUrl, metadata?.coverImage]);

  // Downscale local cached covers for the heavily blurred ambient backdrop to cut GPU texture RAM.
  const blurredBackdropUrl = useMemo(
    () => (effectiveCoverUrl ? coverAtWidth(effectiveCoverUrl, 200) : null),
    [effectiveCoverUrl],
  );

  const showBanner = Boolean(bannerUrl) && !bannerFailed && !blurCover;
  const showBlurredPoster = Boolean(blurredBackdropUrl) && !blurCover;

  if (!showBanner && !showBlurredPoster && !accent) return null;

  return (
    <div
      aria-hidden="true"
      data-testid="anime-top-backdrop"
      className="pointer-events-none absolute inset-x-0 -top-24 h-[26rem] overflow-hidden nav-labels:-top-28 nav-bottom-phone:-top-6 nav-sidebar:-top-6 nav-sidebar:nav-labels:-top-6 sm:h-[30rem]"
    >
      {showBlurredPoster && (
        // Keep the blurred cover underneath while an AniList banner downloads so the backdrop
        // never flashes blank when metadata arrives.
        // eslint-disable-next-line @next/next/no-img-element -- full-bleed ambient poster atmosphere
        <img
          src={blurredBackdropUrl!}
          alt=""
          className={`absolute inset-0 h-full w-full scale-110 object-cover object-center blur-3xl saturate-125 transition-opacity duration-300 ${
            showBanner && bannerLoaded ? 'opacity-0' : 'opacity-20 dark:opacity-25'
          }`}
        />
      )}
      {showBanner && (
        // eslint-disable-next-line @next/next/no-img-element -- full-bleed top anime banner
        <img
          src={bannerUrl!}
          alt=""
          onLoad={() => setBannerLoaded(true)}
          onError={() => setBannerFailed(true)}
          className={`absolute inset-0 h-full w-full object-cover object-center transition-opacity duration-300 ${
            bannerLoaded ? 'opacity-35 dark:opacity-30' : 'opacity-0'
          }`}
        />
      )}
      {showBanner || showBlurredPoster ? (
        <>
          <div className="absolute inset-0 bg-gradient-to-b from-background/25 via-background/70 to-background" />
          <div className="absolute inset-x-0 bottom-0 h-32 bg-gradient-to-t from-background via-background/70 to-transparent" />
        </>
      ) : (
        <div
          className="h-full w-full opacity-65"
          style={{
            background: `radial-gradient(60% 100% at 30% 0%, ${accent}44, transparent 70%)`,
          }}
        />
      )}
    </div>
  );
}

/**
 * Modern cinematic anime header used on Anime Preview and Anime Library Detail pages.
 * Renders a crisp 2:3 poster, rich AniList metadata strip (score, format, season/year,
 * status, duration, episodes, next airing countdown), deduplicated studios, enriched
 * genres & synopsis, optional YouTube trailer link, and actions slot.
 *
 * Pair with `<AnimeBackdrop />` on the outer full-width page wrapper so the banner spans
 * edge-to-edge across the top of the viewport without clipping like a card.
 */
export function AnimeHero({
  title,
  kind,
  coverUrl,
  sourceId,
  mangaId,
  poster,
  status,
  sourceLabel,
  unitCount,
  authors,
  stats,
  genres = [],
  genreHrefFor,
  maxGenres = 12,
  synopsis,
  metadata,
  actions,
  className,
}: AnimeHeroProps) {
  const meta = KIND_META[kind];

  const effectiveCoverUrl = useMemo(() => {
    if (coverUrl) return coverUrl;
    if (metadata?.coverImage) return buildImageProxyUrl(metadata.coverImage);
    return null;
  }, [coverUrl, metadata?.coverImage]);

  const altSubtitle = useMemo(() => animeAltTitle(title, metadata), [title, metadata]);

  const studios = useMemo(() => {
    const cleanedAuthors = (authors ?? []).filter(
      (a) => a.trim().length > 0 && a.trim().toLowerCase() !== 'unknown',
    );
    return dedupeStrings([...(metadata?.studios ?? []), ...cleanedAuthors]);
  }, [authors, metadata?.studios]);

  const resolvedGenres = useMemo(() => {
    return dedupeStrings([...genres, ...(metadata?.genres ?? [])]);
  }, [genres, metadata?.genres]);

  const synopsisText = useMemo(() => {
    const primary = synopsis?.trim();
    if (primary) return primary;
    return metadata?.description?.trim() ?? '';
  }, [synopsis, metadata?.description]);

  const trailerHref = animeTrailerHref(metadata);

  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const synopsisRef = useRef<HTMLParagraphElement>(null);

  useLayoutEffect(() => {
    const element = synopsisRef.current;
    if (!element || expanded) return;
    const measure = () => {
      if (element.clientHeight === 0 && element.scrollHeight === 0) {
        setOverflows(synopsisText.length > 280);
      } else {
        setOverflows(element.scrollHeight > element.clientHeight + 1);
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [synopsisText, expanded]);

  return (
    <section className={cn('relative', className)}>
      <div className="grid gap-6 py-2 md:grid-cols-[15rem_minmax(0,1fr)] md:gap-8 lg:grid-cols-[17.5rem_minmax(0,1fr)] lg:gap-10 xl:grid-cols-[19rem_minmax(0,1fr)]">
        <div className="mx-auto w-44 shrink-0 sm:w-52 md:mx-0 md:w-full">
          {poster ?? (
            <div className="relative aspect-[2/3] w-full overflow-hidden rounded-xl border border-border/50 bg-muted shadow-md dark:shadow-lg">
              <Cover
                src={effectiveCoverUrl}
                alt=""
                sourceId={sourceId}
                mangaId={mangaId}
                className="h-full w-full"
                rounded="rounded-xl"
                priority
              />
            </div>
          )}
        </div>

        <div className="min-w-0 space-y-4">
          <div className="space-y-2.5">
            {sourceLabel && (
              <div className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-background/65 px-2.5 py-0.5 text-xs font-medium text-muted-foreground backdrop-blur-sm">
                {sourceLabel}
              </div>
            )}

            <div>
              <h1 className="text-display text-3xl leading-[1.06] text-foreground sm:text-4xl lg:text-[2.6rem]">
                {title}
              </h1>
              {altSubtitle && (
                <p className="mt-1 truncate text-sm text-muted-foreground">{altSubtitle}</p>
              )}
            </div>

            <TitleMetaChips kind={kind} status={status} unitCount={unitCount} metadata={metadata} />

            {studios.length > 0 && (
              <p className="text-sm text-muted-foreground">
                <span className="font-medium text-foreground/80">
                  {studios.length === 1 ? 'Studio' : 'Studios'}:
                </span>{' '}
                {studios.join(', ')}
              </p>
            )}

            {stats}

            {resolvedGenres.length > 0 && (
              <GenrePillList
                genres={resolvedGenres}
                hrefFor={genreHrefFor}
                max={maxGenres}
                className="pt-0.5"
              />
            )}
          </div>

          {(actions || trailerHref) && (
            <div className="flex flex-wrap items-center gap-2">
              {actions}
              {trailerHref && (
                <a
                  href={trailerHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-background/60 px-4 py-2.5 text-sm font-medium text-foreground backdrop-blur-sm transition hover:border-primary/50 hover:bg-accent"
                >
                  <Film className="h-4 w-4 text-primary" aria-hidden="true" />
                  Trailer
                  <ExternalLink className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                </a>
              )}
            </div>
          )}

          {synopsisText && (
            <div>
              <p
                ref={synopsisRef}
                className={cn(
                  'max-w-3xl whitespace-pre-line text-sm leading-relaxed text-muted-foreground',
                  !expanded && 'line-clamp-4',
                )}
              >
                {synopsisText}
              </p>
              {(overflows || expanded) && (
                <button
                  type="button"
                  onClick={() => setExpanded((value) => !value)}
                  aria-expanded={expanded}
                  className="mt-1 text-sm font-medium text-primary hover:underline pointer-coarse:inline-flex pointer-coarse:min-h-6 pointer-coarse:items-center"
                >
                  {expanded ? 'Show less' : 'Show more'}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
