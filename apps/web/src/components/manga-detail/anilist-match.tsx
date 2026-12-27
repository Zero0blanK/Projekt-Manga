'use client';

import { useState } from 'react';
import {
  buildImageProxyUrl,
  searchTitleMetadata,
  type AnimeMetadata,
} from '@projekt-manga/api-client';
import type { ContentKind } from '@projekt-manga/types';

/** What the reader chose: an AniList id, 0 for "don't use AniList", or null for automatic. */
export type AniListChoice = number | null;

const ANILIST_LINK = /anilist\.co\/(?:anime|manga)\/(\d+)/i;

/** An AniList id from a pasted link ("anilist.co/manga/30013/...") or a bare number. */
export function parseAniListId(input: string): number | null {
  const text = input.trim();
  const id = Number(ANILIST_LINK.exec(text)?.[1] ?? (/^\d+$/.test(text) ? text : NaN));
  return Number.isInteger(id) && id > 0 ? id : null;
}

export const entryName = (entry: AnimeMetadata) =>
  entry.titleEnglish || entry.titleRomaji || entry.titleNative || `AniList #${entry.anilistId}`;

const entryLine = (entry: AnimeMetadata) =>
  [
    entry.format?.replace(/_/g, ' ').toLowerCase(),
    entry.startYear ?? entry.seasonYear,
    entry.source && `from ${entry.source.name}`,
  ]
    .filter(Boolean)
    .join(' · ');

function EntryRow({ entry }: { entry: AnimeMetadata }) {
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      {entry.coverImage ? (
        // An AniList cover through the image proxy; next/image can't optimize the proxy.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={buildImageProxyUrl(entry.coverImage)}
          alt=""
          className="h-12 w-8 shrink-0 rounded object-cover"
        />
      ) : (
        <span className="h-12 w-8 shrink-0 rounded bg-muted" />
      )}
      <span className="min-w-0">
        <span className="block truncate text-sm text-foreground">{entryName(entry)}</span>
        <span className="block truncate text-xs capitalize text-muted-foreground">
          {entryLine(entry)}
        </span>
      </span>
    </span>
  );
}

/**
 * Which AniList entry fills in this title's score, alternative titles and the rest. Shows
 * the entry in use, and lets the reader pick another from a search, paste a link, turn
 * AniList off for the title, or go back to finding it automatically.
 */
export function AniListMatchField({
  title,
  kind,
  current,
  saved,
  choice,
  onChoose,
  disabled,
}: {
  /** What to search AniList for. */
  title: string;
  kind: ContentKind;
  /** The entry the page shows now (picked, from a tracker link, or found by search). */
  current: AnimeMetadata | null | undefined;
  /** The stored pick: an id, 0 for off, null for automatic. */
  saved: AniListChoice;
  /** The pick waiting to be saved; undefined while unchanged. */
  choice: AniListChoice | undefined;
  onChoose: (choice: AniListChoice) => void;
  disabled: boolean;
}) {
  const [searchQuery, setSearchQuery] = useState(title);
  const [results, setResults] = useState<AnimeMetadata[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [failed, setFailed] = useState(false);
  const [link, setLink] = useState('');
  const effective = choice === undefined ? saved : choice;
  const picked =
    typeof effective === 'number' && effective > 0
      ? (results?.find((entry) => entry.anilistId === effective) ??
        (current?.anilistId === effective ? current : null))
      : null;

  const search = async (override?: string) => {
    const q = (override ?? searchQuery).trim() || title.trim();
    if (!q) return;
    setSearching(true);
    setFailed(false);
    try {
      setResults(await searchTitleMetadata(q, kind));
    } catch {
      setFailed(true);
    } finally {
      setSearching(false);
    }
  };

  const linkId = parseAniListId(link);
  const button =
    'rounded-lg border border-border/60 px-2.5 py-1 text-xs font-medium text-foreground transition hover:bg-accent disabled:opacity-50';

  return (
    <div className="space-y-2">
      <div className="text-sm font-medium text-foreground">AniList match</div>
      <div className="rounded-lg border border-border/60 bg-background/40 p-2.5">
        {effective === 0 ? (
          <p className="text-xs text-muted-foreground">Off: only the source’s details show.</p>
        ) : picked ? (
          <EntryRow entry={picked} />
        ) : typeof effective === 'number' ? (
          <p className="text-xs text-muted-foreground">AniList entry #{effective}</p>
        ) : current ? (
          <EntryRow entry={current} />
        ) : (
          <p className="text-xs text-muted-foreground">No confident match found.</p>
        )}
        <p className="mt-1.5 text-xs text-muted-foreground">
          {effective === null
            ? 'Found automatically. Pick one if it’s wrong.'
            : effective === 0
              ? 'AniList is off for this title.'
              : 'Picked by you.'}
        </p>
      </div>

      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          className={button}
          disabled={disabled || searching}
          onClick={() => void search()}
        >
          {searching ? 'Searching…' : 'Change…'}
        </button>
        {effective !== 0 && (
          <button type="button" className={button} disabled={disabled} onClick={() => onChoose(0)}>
            Don’t use AniList
          </button>
        )}
        {effective !== null && (
          <button
            type="button"
            className={button}
            disabled={disabled}
            onClick={() => onChoose(null)}
          >
            Find automatically
          </button>
        )}
      </div>

      {failed && <p className="text-xs text-destructive">Couldn’t search AniList — try again.</p>}
      {results && (
        <div className="space-y-1.5">
          <div className="flex gap-1.5">
            <input
              aria-label="Search AniList title"
              className="w-full rounded-lg border border-border/60 bg-background px-3 py-1.5 text-xs text-foreground outline-none focus:border-primary/60"
              placeholder="Search AniList by title…"
              value={searchQuery}
              disabled={disabled}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void search(searchQuery);
                }
              }}
            />
            <button
              type="button"
              className={button}
              disabled={disabled || searching || !searchQuery.trim()}
              onClick={() => void search(searchQuery)}
            >
              {searching ? '…' : 'Search'}
            </button>
          </div>
          <ul aria-label="AniList results" className="max-h-60 space-y-1 overflow-y-auto">
            {results.length === 0 && (
              <li className="text-xs text-muted-foreground">Nothing found on AniList.</li>
            )}
            {results.map((entry) => (
              <li key={entry.anilistId}>
                <button
                  type="button"
                  disabled={disabled}
                  aria-pressed={effective === entry.anilistId}
                  onClick={() => onChoose(entry.anilistId)}
                  className={`w-full rounded-lg border p-1.5 text-left transition hover:bg-accent ${
                    effective === entry.anilistId ? 'border-primary/60' : 'border-transparent'
                  }`}
                >
                  <EntryRow entry={entry} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex gap-1.5">
        <input
          aria-label="AniList link"
          className="w-full rounded-lg border border-border/60 bg-background px-3 py-1.5 text-xs text-foreground outline-none focus:border-primary/60"
          placeholder="Or paste an anilist.co link"
          value={link}
          disabled={disabled}
          onChange={(event) => setLink(event.target.value)}
        />
        <button
          type="button"
          className={button}
          disabled={disabled || linkId === null}
          onClick={() => {
            if (linkId === null) return;
            onChoose(linkId);
            setLink('');
          }}
        >
          Use
        </button>
      </div>
    </div>
  );
}
