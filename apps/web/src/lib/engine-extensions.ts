'use client';

import { withUnsignedConsent } from './extension-install-consent';
import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ApiError,
  changeSuwayomiExtension,
  getAnimeEngine,
  getSuwayomiExtensions,
  getSuwayomiSettings,
  type SuwayomiExtension,
} from '@projekt-manga/api-client';
import { queryClient as client, queryKeys } from '@/lib/query-client';
import { useSourceCatalog } from '@/lib/extensions-store';
import { sourceLanguageGroup } from '@/lib/source-language';
import { repositoryAuthor } from '@/lib/repository-url';
import type { DiscoverFilters } from '@/lib/discover-filters';
import { toast } from '@/hooks/use-toast';

/**
 * The extension engine's extensions (the built-in engine, or a Suwayomi server of the
 * reader's own), as Discover › Extensions lists them beside the repositories' sources.
 *
 * They are shown by who published them, not by the program that runs them: the label comes
 * from the repository the engine says each one came from, as it does for the app's own
 * repositories (`@owner` on a known code host, else the host's name).
 */
export function engineAuthor(repo: string | null | undefined): string | null {
  if (!repo) return null;
  const author = repositoryAuthor({ url: repo });
  if (author !== repo) return author;
  try {
    return new URL(repo).hostname;
  } catch {
    return repo;
  }
}

const EXTENSIONS_KEY = ['suwayomi', 'extensions'] as const;

export const engineErrorText = (error: unknown, fallback: string) =>
  error instanceof ApiError && error.message ? error.message : fallback;

/**
 * The extension engine's extensions: whether there is one this reader may manage (the
 * endpoints are admin-only, like extension repositories), and its list once loaded.
 * `active` false asks nothing of the server, for a list that isn't showing the engine.
 */
export function useSuwayomiExtensions(active = true) {
  const settings = useQuery(
    {
      queryKey: ['suwayomi', 'settings'],
      queryFn: ({ signal }) => getSuwayomiSettings(signal),
      enabled: active,
      retry: false,
    },
    client,
  );
  const proma = useQuery(
    {
      queryKey: queryKeys.animeEngine,
      queryFn: ({ signal }) => getAnimeEngine(signal),
      enabled: active,
      retry: false,
    },
    client,
  );
  const { repositories } = useSourceCatalog();
  const hasMihonRepo = repositories.some((repo) => repo.format === 'mihon');
  const builtIn = settings.data?.mode === 'built-in';
  const promaReady = Boolean(
    proma.data &&
    (proma.data.external ||
      (proma.data.state !== 'not-installed' && proma.data.state !== 'downloading')),
  );
  const enabled =
    active &&
    (hasMihonRepo ||
      promaReady ||
      (settings.isSuccess &&
        (builtIn || (settings.data?.mode !== 'off' && settings.data?.enabled === true))));
  const list = useQuery(
    {
      queryKey: EXTENSIONS_KEY,
      queryFn: ({ signal }) => getSuwayomiExtensions(false, signal),
      enabled,
      retry: false,
    },
    client,
  );
  return { enabled, builtIn: builtIn || promaReady, list };
}

/** Whether an engine extension passes Discover's name, language, rating and adult filters. */
export function matchesEngineFilters(
  extension: SuwayomiExtension,
  name: string,
  filters: Pick<DiscoverFilters, 'language' | 'rating'>,
  hideAdult: boolean,
): boolean {
  const needle = name.trim().toLocaleLowerCase();
  return (
    (!hideAdult || !extension.is_nsfw) &&
    extension.name.toLocaleLowerCase().includes(needle) &&
    (!filters.language || sourceLanguageGroup(extension.lang) === filters.language) &&
    // The engine only says whether an extension is adult; it has no "mixed".
    (!filters.rating ||
      (filters.rating === 'nsfw'
        ? extension.is_nsfw
        : filters.rating === 'safe' && !extension.is_nsfw))
  );
}

/**
 * Installing, updating and removing an engine extension, and re-reading the engine's list.
 * Busy state is per extension, so one install doesn't freeze every other row.
 */
export function useEngineExtensionActions() {
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const activePkgs = useRef(new Set<string>());

  /** Re-reads the engine's extension list. Throws on failure, for the caller to report. */
  const refresh = async () => {
    client.setQueryData(EXTENSIONS_KEY, await getSuwayomiExtensions(true));
  };

  const change = async (
    extension: SuwayomiExtension,
    action: 'install' | 'update' | 'uninstall',
    confirmUnsigned?: () => boolean | Promise<boolean>,
    options?: { silent?: boolean; preapprovedUnsigned?: boolean },
  ): Promise<boolean> => {
    if (activePkgs.current.has(extension.pkg_name)) return false;
    activePkgs.current.add(extension.pkg_name);
    setBusy((current) => new Set(current).add(extension.pkg_name));
    let declinedUnsigned = false;
    const wrappedConfirm =
      action === 'uninstall' || !confirmUnsigned
        ? undefined
        : async () => {
            const ok = await confirmUnsigned();
            if (!ok) declinedUnsigned = true;
            return ok;
          };
    try {
      const next = options?.preapprovedUnsigned
        ? await changeSuwayomiExtension(extension.pkg_name, action, true)
        : await withUnsignedConsent(
            (acknowledge) =>
              acknowledge
                ? changeSuwayomiExtension(extension.pkg_name, action, true)
                : changeSuwayomiExtension(extension.pkg_name, action),
            wrappedConfirm,
          );
      client.setQueryData<SuwayomiExtension[]>(EXTENSIONS_KEY, (current) =>
        current?.flatMap((item) => {
          if (item.pkg_name !== extension.pkg_name) return [item];
          if (action === 'uninstall' && (item.orphaned || !item.repo)) {
            return [];
          }
          return [
            next ?? {
              ...item,
              installed: action !== 'uninstall',
              has_update: false,
              status: action === 'uninstall' ? 'available' : 'installed',
            },
          ];
        }),
      );
      // The sources it adds or removes appear under Installed sources.
      await client.invalidateQueries({ queryKey: queryKeys.sources });
      if (!options?.silent) {
        toast({
          description: `${extension.name} ${action === 'install' ? 'installed' : action === 'update' ? 'updated' : 'removed'}.`,
        });
      }
      return true;
    } catch (error) {
      if (!options?.silent && !declinedUnsigned) {
        toast({ description: engineErrorText(error, `Couldn't change ${extension.name}.`) });
      }
      return false;
    } finally {
      activePkgs.current.delete(extension.pkg_name);
      setBusy((current) => {
        const next = new Set(current);
        next.delete(extension.pkg_name);
        return next;
      });
    }
  };

  return { busy, change, refresh };
}
