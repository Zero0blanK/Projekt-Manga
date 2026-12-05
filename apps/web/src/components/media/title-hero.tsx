'use client';

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ContentKind } from '@projekt-manga/types';
import { Cover } from '@/components/cover';
import { useCoverBlur } from '@/components/discover/cover-privacy-provider';
import { GenrePillList } from './genre-pill';
import { StatusPill, normalizeStatus } from './status-pill';
import { KIND_META } from '@/lib/content-kinds';
import { DEFAULT_CATEGORY_KIND } from '@/lib/category-names';
import { cn } from '@/lib/utils';

export interface TitleHeroProps {
  title: string;
  kind?: ContentKind;
  coverUrl?: string | null;
  sourceId?: string;
  mangaId?: string;
  /** Optional custom poster node (e.g. wrapped with CoverDialog trigger on library detail). */
  poster?: ReactNode;
  /** Optional fallback accent tint used when no backdrop image is displayed. */
  accent?: string;
  status?: string | null;
  sourceLabel?: ReactNode;
  /** Unit count displayed beside status/source when provided (e.g. "12 episodes"). */
  unitCount?: number;
  /** Extra credit lines under the title (e.g. author / artist / scanlator). */
  credits?: ReactNode;
  /** Extra stats line (e.g. rating, chapter count, updated timestamp). */
  stats?: ReactNode;
  genres?: string[];
  genreHrefFor?: (genre: string) => string;
  maxGenres?: number;
  synopsis?: string | null;
  actions?: ReactNode;
  className?: string;
}

/**
 * Shared title header for anime previews, manga source previews, and library detail pages.
 * Renders a blurred-poster ambient backdrop, 2:3 cover, status/source/unit metadata,
 * genre pills, clamped synopsis with Show more/less, and primary actions slot.
 */
export function TitleHero({
  title,
  kind = DEFAULT_CATEGORY_KIND,
  coverUrl,
  sourceId,
  mangaId,
  poster,
  accent,
  status,
  sourceLabel,
  unitCount,
  credits,
  stats,
  genres = [],
  genreHrefFor,
  maxGenres,
  synopsis,
  actions,
  className,
}: TitleHeroProps) {
  const blurCover = useCoverBlur(sourceId, mangaId);
  const meta = KIND_META[kind];
  const hasStatus = normalizeStatus(status) !== null;
  const synopsisText = synopsis?.trim() ?? '';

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

  const unitLabel =
    unitCount !== undefined
      ? `${unitCount} ${unitCount === 1 ? meta.unit.toLowerCase() : meta.units.toLowerCase()}`
      : null;

  const metaItems: ReactNode[] = [];
  if (sourceLabel) metaItems.push(<span key="source">{sourceLabel}</span>);
  if (hasStatus) metaItems.push(<StatusPill key="status" status={status} kind={kind} />);
  if (unitLabel) metaItems.push(<span key="units">{unitLabel}</span>);

  const showBackdropImage = Boolean(coverUrl) && !blurCover;

  return (
    <section
      className={cn(
        'relative isolate overflow-hidden rounded-3xl border border-border/50 bg-card/30',
        className,
      )}
    >
      {showBackdropImage ? (
        <div aria-hidden className="pointer-events-none absolute inset-0 -z-10">
          {/* eslint-disable-next-line @next/next/no-img-element -- decorative ambient backdrop */}
          <img
            src={coverUrl!}
            alt=""
            className="h-full w-full scale-125 object-cover opacity-35 blur-3xl saturate-150"
          />
          <div className="absolute inset-0 bg-gradient-to-b from-background/25 via-background/75 to-background" />
        </div>
      ) : accent ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 -z-10 opacity-70"
          style={{
            background: `radial-gradient(60% 100% at 25% 0%, ${accent}44, transparent 70%)`,
          }}
        />
      ) : null}

      <div className="grid gap-6 p-5 md:grid-cols-[13rem_minmax(0,1fr)] md:gap-8 md:p-8 lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-10">
        <div className="mx-auto w-40 shrink-0 md:mx-0 md:w-full">
          {poster ?? (
            <Cover
              src={coverUrl}
              alt=""
              sourceId={sourceId}
              mangaId={mangaId}
              className="aspect-[2/3] w-full shadow-2xl ring-1 ring-white/10"
              rounded="rounded-2xl"
              priority
            />
          )}
        </div>

        <div className="min-w-0 space-y-4">
          <div className="space-y-2">
            <h1 className="text-display text-3xl leading-[1.08] text-foreground sm:text-4xl">
              {title}
            </h1>

            {metaItems.length > 0 && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
                {metaItems.map((item, index) => (
                  <span key={index} className="inline-flex items-center gap-x-2">
                    {index > 0 && <span aria-hidden>·</span>}
                    {item}
                  </span>
                ))}
              </div>
            )}

            {credits}
            {stats}

            {genres.length > 0 && (
              <GenrePillList
                genres={genres}
                hrefFor={genreHrefFor}
                max={maxGenres}
                className="pt-1"
              />
            )}
          </div>

          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}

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
