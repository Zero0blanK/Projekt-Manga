'use client';

import type { ReactNode } from 'react';
import type { AnimeMetadata } from '@projekt-manga/api-client';
import { StatusPill, normalizeStatus } from './status-pill';
import { formatNextAiringCountdown, formatSeasonYear, formatTitleFormat } from './anime-hero';
import { kindOf, metaOf } from '@/lib/content-kinds';
import type { Manga } from '@/lib/manga-data';
import { cn } from '@/lib/utils';

/**
 * A title's facts as label/value rows: the source's values first, AniList filling the gaps.
 * Rows with nothing to say are left out. `counts: false` drops Rating and the unit count,
 * for a page that already shows them as tiles.
 */
export function TitleFacts({
  manga,
  metadata,
  unitCount,
  counts = true,
  className,
}: {
  manga: Manga;
  metadata: AnimeMetadata | null | undefined;
  /** How many episodes or chapters the source lists. */
  unitCount?: number | null;
  counts?: boolean;
  className?: string;
}) {
  const kind = kindOf(manga);
  const meta = metaOf(manga);
  const total =
    kind === 'anime' ? metadata?.episodes || unitCount : metadata?.chapters || unitCount;
  const status = normalizeStatus(manga.status) ?? normalizeStatus(metadata?.status);
  const next = metadata?.nextAiringEpisode;
  const countdown = next ? formatNextAiringCountdown(next.airingAt, Date.now()) : null;
  const facts: Array<[string, ReactNode]> = [
    ['Format', formatTitleFormat(metadata?.format, metadata?.countryOfOrigin)],
    // The source's status, else AniList's; no row when neither is one we can name, since
    // the pill renders nothing for those.
    ['Status', status ? <StatusPill key="status" status={status} kind={kind} /> : null],
    [meta.units, counts && total ? String(total) : null],
    ['Volumes', kind === 'manga' && metadata?.volumes ? String(metadata.volumes) : null],
    ['Rating', counts && metadata?.averageScore ? `${metadata.averageScore} / 100` : null],
    ['Duration', metadata?.duration ? `${metadata.duration} min` : null],
    ['Season', formatSeasonYear(metadata?.season, metadata?.seasonYear ?? metadata?.startYear)],
    ['Next', next && countdown ? `Ep ${next.episode} in ${countdown}` : null],
    ['Studios', metadata?.studios.length ? metadata.studios.join(', ') : null],
    ['Country', metadata?.countryOfOrigin ?? null],
  ];

  return (
    <dl className={cn('grid gap-y-1.5 text-sm', className)}>
      {facts
        .filter(([, value]) => value)
        .map(([label, value]) => (
          <div key={label} className="flex items-baseline gap-2">
            <dt className="w-20 shrink-0 text-muted-foreground">{label}</dt>
            <dd
              className="min-w-0 truncate font-medium text-foreground"
              title={typeof value === 'string' ? value : undefined}
            >
              {value}
            </dd>
          </div>
        ))}
    </dl>
  );
}
