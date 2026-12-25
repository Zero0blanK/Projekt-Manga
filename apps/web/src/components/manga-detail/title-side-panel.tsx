'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import {
  buildImageProxyUrl,
  getAvailableTrackers,
  getConnectedTrackers,
  getMangaTrackerEntries,
  type AnimeMetadata,
  type TrackerName,
} from '@projekt-manga/api-client';
import { useQuery } from '@tanstack/react-query';
import { queryClient, queryKeys } from '@/lib/query-client';
import { useCurrentUser } from '@/lib/session-resource';
import { SHELF_FROM_API } from '@/lib/library-store';
import { cn } from '@/lib/utils';
import { ExternalLink, Plug } from 'lucide-react';
import { TitleFacts } from '@/components/media/title-facts';
import { statusLabelFor } from '@/components/media/status-pill';
import { entryName } from '@/components/manga-detail/anilist-match';
import { TrackerLinkButton } from '@/components/manga-detail/tracker-link-button';
import { kindOf, metaOf } from '@/lib/content-kinds';
import type { Manga } from '@/lib/manga-data';
import { websiteUrl } from '@/lib/source-url';
import { useTitleRelations } from '@/lib/use-anime-metadata';

/** Characters shown before "Show all". */
const CHARACTERS_SHOWN = 6;

const ROLE_LABEL = { MAIN: 'Main', SUPPORTING: 'Supporting', BACKGROUND: 'Background' } as const;

/** Icon buttons: on a connected tracker's artwork, and on a plain tile. */
const ICON_ON_ART =
  'grid h-8 w-8 place-items-center rounded-lg bg-white/15 text-white transition hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white';
const ICON =
  'grid h-7 w-7 place-items-center rounded-lg border border-border/60 text-muted-foreground transition hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';

type TrackerCard = {
  tracker: TrackerName;
  label: string;
  available: boolean | null;
  isConnected: boolean;
  status: string | null;
  on: boolean;
  detail: string | null;
  page: string | null;
};

/** Where a tracker's page for this title is, when the metadata match knows it. */
function pageOf(tracker: TrackerName, kind: string, metadata: AnimeMetadata | null | undefined) {
  if (metadata?.source?.tracker === tracker) return websiteUrl(metadata.source.url);
  if (tracker === 'ANILIST' && metadata?.anilistId)
    return `https://anilist.co/${kind}/${metadata.anilistId}`;
  if (tracker === 'MYANIMELIST' && metadata?.malId)
    return `https://myanimelist.net/${kind}/${metadata.malId}`;
  return null;
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="rounded-2xl border border-border/50 bg-card/60 p-4">
      <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </h2>
      {children}
    </section>
  );
}

/**
 * The Tracking card: one card per tracker that handles this kind of title, each over the
 * title's artwork with where it stands there and the one thing to do about it (connect the
 * tracker, track the title, edit the entry, open its page). AniList's also holds the match
 * that fills in this page's details.
 */
function TrackingCards({
  manga,
  metadata,
}: {
  manga: Manga;
  metadata: AnimeMetadata | null | undefined;
}) {
  const { user } = useCurrentUser();
  const kind = kindOf(manga);
  const meta = metaOf(manga);
  const signedIn = !!user;
  const { data: available } = useQuery(
    {
      queryKey: ['trackers-available', user?.id ?? ''],
      queryFn: ({ signal }) => getAvailableTrackers(signal),
      enabled: signedIn,
      staleTime: 5 * 60_000,
    },
    queryClient,
  );
  const { data: connected } = useQuery(
    {
      queryKey: ['trackers-connected', user?.id ?? ''],
      queryFn: ({ signal }) => getConnectedTrackers(signal),
      enabled: signedIn,
      staleTime: 60_000,
    },
    queryClient,
  );
  const { data: entries } = useQuery(
    {
      queryKey: queryKeys.trackerEntries(user?.id ?? '', manga.id),
      queryFn: ({ signal }) => getMangaTrackerEntries(manga.id, signal),
      enabled: signedIn && manga.inLibrary,
      staleTime: 60_000,
    },
    queryClient,
  );

  const supported = (available ?? []).filter((t) =>
    (t.supported_kinds?.length ? t.supported_kinds : ['manga']).includes(kind),
  );
  // Signed out (no tracker list), AniList and MyAnimeList still have their pages.
  const rows: { tracker: TrackerName; label: string; available: boolean | null }[] =
    supported.length > 0
      ? supported.map((t) => ({ tracker: t.tracker, label: t.label, available: t.available }))
      : [
          ...(metadata
            ? [
                metadata.source
                  ? {
                      tracker: metadata.source.tracker,
                      label: metadata.source.name,
                      available: null,
                    }
                  : { tracker: 'ANILIST' as const, label: 'AniList', available: null },
              ]
            : []),
          ...(metadata?.malId
            ? [{ tracker: 'MYANIMELIST' as const, label: 'MyAnimeList', available: null }]
            : []),
        ];
  if (rows.length === 0) return null;

  const art = metadata?.bannerImage ?? metadata?.coverImage;
  const artUrl = art ? buildImageProxyUrl(art) : manga.thumbnailUrl;
  const matchLine = metadata
    ? [entryName(metadata), statusLabelFor(metadata.status, kind)].filter(Boolean).join(' · ')
    : null;

  const cards: TrackerCard[] = rows.map((row) => {
    const isConnected = connected?.some((c) => c.tracker === row.tracker) ?? false;
    const entry = entries?.find((e) => e.tracker === row.tracker);
    const page = pageOf(row.tracker, kind, metadata);
    let status: string | null;
    let on = false;
    let detail: string | null = null;
    if (row.available === false) status = 'Not set up';
    else if (row.available === null) status = null;
    else if (!isConnected) status = 'Not connected';
    else if (!manga.inLibrary) status = 'Add to library to track';
    else if (!entry) status = 'Checking…';
    else if (entry.error) {
      status = 'Unavailable';
      detail = entry.error;
    } else if (!entry.linked) status = 'Not tracked';
    else if (entry.shelf_status) {
      status = meta.shelfLabels[SHELF_FROM_API[entry.shelf_status]];
      on = true;
    } else status = 'Not on list';
    if (entry?.linked && !entry.error) {
      const parts = [
        entry.progress !== null ? `${entry.progress} ${meta.units.toLowerCase()}` : null,
        entry.score ? `Score ${(entry.score / 10).toFixed(1)}` : null,
      ].filter(Boolean);
      if (parts.length) detail = parts.join(' · ');
    }
    if (row.tracker === (metadata?.source?.tracker ?? 'ANILIST') && matchLine)
      detail = detail ?? matchLine;
    return { ...row, isConnected, status, on, detail, page };
  });
  const linked = cards.filter((card) => card.isConnected);
  const others = cards.filter((card) => !card.isConnected);

  const actions = (card: TrackerCard, onArt: boolean) => {
    const button = onArt ? ICON_ON_ART : ICON;
    const icon = onArt ? 'h-4 w-4' : 'h-3.5 w-3.5';
    return (
      <div className="flex flex-wrap gap-1.5">
        {card.available && !card.isConnected && (
          <Link
            href="/settings#sync"
            aria-label={`Connect ${card.label}`}
            title={`Connect ${card.label}`}
            className={button}
          >
            <Plug className={icon} aria-hidden />
          </Link>
        )}
        {card.isConnected && manga.inLibrary && (
          <TrackerLinkButton manga={manga} variant="chip" tracker={card.tracker} />
        )}
        {card.page && (
          <a
            href={card.page}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open on ${card.label}`}
            title={`Open on ${card.label}`}
            className={button}
          >
            <ExternalLink className={icon} aria-hidden />
          </a>
        )}
      </div>
    );
  };

  return (
    <Card title="Tracking">
      {/* Trackers the reader uses, each over the title's artwork. */}
      {linked.length > 0 && (
        <ul className="space-y-2" aria-label="Connected trackers">
          {linked.map((card) => (
            <li
              key={card.tracker}
              className="relative isolate overflow-hidden rounded-xl border border-border/60 bg-muted"
            >
              {artUrl && (
                // The title's artwork behind the card; next/image can't optimize the proxy.
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={artUrl}
                  alt=""
                  aria-hidden
                  loading="lazy"
                  className="absolute inset-0 -z-10 h-full w-full object-cover"
                />
              )}
              <div aria-hidden className="absolute inset-0 -z-10 bg-black/70" />
              <div className="flex items-center gap-3 p-3 text-white">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-semibold">{card.label}</span>
                    {card.status && (
                      <span
                        className={cn(
                          'shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium',
                          card.on
                            ? 'bg-primary text-primary-foreground'
                            : 'bg-white/15 text-white/85',
                        )}
                      >
                        {card.status}
                      </span>
                    )}
                  </div>
                  {card.detail && (
                    <p className="mt-0.5 truncate text-xs text-white/75" title={card.detail}>
                      {card.detail}
                    </p>
                  )}
                </div>
                {actions(card, true)}
              </div>
            </li>
          ))}
        </ul>
      )}
      {/* The rest, compact: two to a row. */}
      {others.length > 0 && (
        <ul
          className={cn('grid grid-cols-2 gap-2', linked.length > 0 && 'mt-2')}
          aria-label="Other trackers"
        >
          {others.map((card) => (
            <li
              key={card.tracker}
              className="flex min-w-0 flex-col gap-2 rounded-xl border border-border/60 bg-background/60 p-2.5"
              title={card.detail ?? undefined}
            >
              <div className="min-w-0">
                <p className="truncate text-xs font-semibold text-foreground">{card.label}</p>
                {card.status && (
                  <p className="truncate text-[11px] text-muted-foreground">{card.status}</p>
                )}
              </div>
              {actions(card, false)}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/**
 * The Panels title page's side column under the cover: the facts, where the title is
 * tracked, and its main and supporting characters from AniList.
 */
export function TitleSidePanel({
  manga,
  metadata,
}: {
  manga: Manga;
  metadata: AnimeMetadata | null | undefined;
}) {
  const kind = kindOf(manga);
  const { data: relations } = useTitleRelations(metadata?.anilistId);
  const [allCharacters, setAllCharacters] = useState(false);
  const characters = relations?.characters ?? [];
  const shownCharacters = allCharacters ? characters : characters.slice(0, CHARACTERS_SHOWN);

  return (
    <>
      <Card title="Details">
        <TitleFacts manga={manga} metadata={metadata} counts={false} />
      </Card>

      <TrackingCards manga={manga} metadata={metadata} />

      {characters.length > 0 && (
        <Card title="Characters">
          <ul className="grid grid-cols-2 gap-2">
            {shownCharacters.map((character) => (
              <li key={character.anilistId} className="flex min-w-0 items-center gap-2">
                {character.image ? (
                  // An AniList portrait through the image proxy; next/image can't optimize it.
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={buildImageProxyUrl(character.image)}
                    alt=""
                    loading="lazy"
                    className="h-11 w-9 shrink-0 rounded-lg object-cover"
                  />
                ) : (
                  <span className="h-11 w-9 shrink-0 rounded-lg bg-muted" />
                )}
                <span className="min-w-0">
                  <span className="line-clamp-2 text-xs font-medium leading-snug text-foreground">
                    {character.name}
                  </span>
                  <span className="block text-[11px] text-muted-foreground">
                    {ROLE_LABEL[character.role]}
                  </span>
                </span>
              </li>
            ))}
          </ul>
          {characters.length > CHARACTERS_SHOWN && (
            <button
              type="button"
              onClick={() => setAllCharacters((value) => !value)}
              aria-expanded={allCharacters}
              className="relative after:absolute after:-inset-x-1 after:-inset-y-3 after:content-[''] mt-3 text-xs font-medium text-primary hover:underline"
            >
              {allCharacters ? 'Show fewer' : `Show all ${characters.length}`}
            </button>
          )}
        </Card>
      )}
    </>
  );
}
