'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  getAnimeExtensions,
  installAnimeExtension,
  removeAnimeExtension,
  type AvailableAnimeExtension,
} from '@projekt-manga/api-client';
import { queryClient, queryKeys } from '@/lib/query-client';
import { toast } from '@/hooks/use-toast';
import { reportError } from '@/lib/report-error';

const ANIME_EXTENSIONS_KEY = ['extensions', 'anime'] as const;

/**
 * One Aniyomi repository's anime extensions, installed into the anime engine. Shown under
 * the repository in Settings › Extensions; until an engine is set up it only says so.
 */
export function AnimeExtensions({ repositoryId }: { repositoryId: string }) {
  const list = useQuery(
    {
      queryKey: ANIME_EXTENSIONS_KEY,
      queryFn: ({ signal }) => getAnimeExtensions(signal),
      retry: false,
    },
    queryClient,
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  if (list.isPending) return <p className="mt-1 text-xs text-muted-foreground">Loading…</p>;
  if (list.isError || !list.data) {
    return (
      <p className="mt-1 text-xs text-destructive">
        Couldn&apos;t read this repository&apos;s list.
      </p>
    );
  }
  const offered = list.data.available.filter((item) => item.repository_id === repositoryId);
  if (!list.data.engine) {
    return (
      <p className="mt-1 text-xs text-muted-foreground">
        {offered.length} Aniyomi anime extensions · they install once an anime engine is running
        (see apps/anime-engine)
      </p>
    );
  }

  const act = async (item: AvailableAnimeExtension, remove: boolean) => {
    setBusy(item.pkg);
    try {
      if (remove) await removeAnimeExtension(item.pkg);
      else await installAnimeExtension(item.repository_id, item.pkg);
      toast({ title: `${item.name} ${remove ? 'removed' : 'installed'}` });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ANIME_EXTENSIONS_KEY }),
        queryClient.invalidateQueries({ queryKey: queryKeys.sources }),
      ]);
    } catch (error) {
      reportError(error, `Couldn't ${remove ? 'remove' : 'install'} ${item.name}.`);
    } finally {
      setBusy(null);
    }
  };

  const needle = query.trim().toLowerCase();
  const shown = offered
    .filter((item) => !needle || item.name.toLowerCase().includes(needle))
    // Installed first, then by name.
    .sort(
      (a, b) =>
        Number(!a.installed_version) - Number(!b.installed_version) || a.name.localeCompare(b.name),
    );

  return (
    <div className="mt-2 space-y-2">
      <input
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={`Filter ${offered.length} anime extensions`}
        aria-label="Filter anime extensions"
        className="h-8 w-full max-w-xs rounded-lg border border-border/60 bg-background px-2 text-xs"
      />
      <ul className="max-h-72 space-y-1 overflow-y-auto pr-1">
        {shown.map((item) => {
          const outdated = item.installed_version && item.installed_version !== item.version;
          return (
            <li key={item.pkg} className="flex items-center justify-between gap-3 text-xs">
              <span className="min-w-0 truncate text-foreground">
                {item.name}
                <span className="ml-1.5 text-muted-foreground">
                  {item.lang} · v{item.installed_version ?? item.version}
                  {item.nsfw ? ' · 18+' : ''}
                </span>
              </span>
              <span className="flex shrink-0 gap-1.5">
                {(!item.installed_version || outdated) && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void act(item, false)}
                    className="rounded-md border border-border/60 px-2 py-1 font-medium hover:bg-accent disabled:opacity-50"
                  >
                    {busy === item.pkg ? '…' : outdated ? `Update to v${item.version}` : 'Install'}
                  </button>
                )}
                {item.installed_version && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void act(item, true)}
                    className="rounded-md border border-destructive/40 px-2 py-1 font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
                  >
                    Remove
                  </button>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
