'use client';

import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useHydrated } from './use-hydrated';
import {
  addExtensionRepository,
  deleteExtensionRepository,
  deleteInstalledExtension,
  installExtension,
  listExtensionRepositories,
  listInstalledExtensions,
  refreshExtensionRepository,
  updateInstalledExtension,
  type ExtensionRepositoryWithListing,
  type InstalledExtension,
} from '@projekt-manga/api-client';
import type { ExtensionListingEntry } from '@projekt-manga/schemas';
import { withUnsignedConsent } from './extension-install-consent';
import { invalidateSourceDependentQueries, queryClient, queryKeys } from './query-client';
import { clearStaticDataCache, staticDataQueries } from './startup-static-data';

const EMPTY_REPOSITORIES: ExtensionRepositoryWithListing[] = [];
const EMPTY_INSTALLED: InstalledExtension[] = [];
const pendingInstalls = new Map<string, Promise<void>>();

export function useExtensionRepositories() {
  const hydrated = useHydrated();
  const { data, isPending, error, refetch } = useQuery({
    ...staticDataQueries.repositories,
  });

  return {
    repositories: hydrated ? (data ?? EMPTY_REPOSITORIES) : EMPTY_REPOSITORIES,
    loading: !hydrated || isPending,
    error,
    refetch,
  };
}

export function useInstalledExtensions() {
  const hydrated = useHydrated();
  const { data, isPending, error } = useQuery({
    ...staticDataQueries.installedExtensions,
  });

  return {
    installed: hydrated ? (data ?? EMPTY_INSTALLED) : EMPTY_INSTALLED,
    loading: !hydrated || isPending,
    error,
  };
}

/** Installable or installed source entry resolved against active repositories. */
export interface CatalogEntry {
  repositoryId: string;
  repositoryName: string;
  entry: ExtensionListingEntry;
  installedId: string | null;
  installedVersion: string | null;
  conflictsWithInstalled: boolean;
  updateAvailable: boolean;
  orphaned: boolean;
  repoOffline: boolean;
  obsolete: boolean;
  unverified: boolean;
}

export interface SourceCatalog {
  repositories: ExtensionRepositoryWithListing[];
  entries: CatalogEntry[];
  installed: InstalledExtension[];
  loading: boolean;
  hasNoRepositories: boolean;
}

export function useSourceCatalog(): SourceCatalog {
  const { repositories, loading: reposLoading } = useExtensionRepositories();
  const { installed, loading: installedLoading } = useInstalledExtensions();

  const entries: CatalogEntry[] = useMemo(() => {
    const installedByRepoAndKey = new Map(
      installed.map((row) => [`${row.repository_id}:${row.source_key}`, row]),
    );
    const installedKeys = new Set(installed.map((row) => row.source_key));
    const repositoryById = new Map(repositories.map((repo) => [repo.id, repo]));
    const seenInstalledIds = new Set<string>();

    const listed: CatalogEntry[] = repositories.flatMap((repository) =>
      repository.sources.map((entry) => {
        const installedRow = installedByRepoAndKey.get(`${repository.id}:${entry.source_key}`);
        if (installedRow) seenInstalledIds.add(installedRow.id);
        const rawEntry = entry as ExtensionListingEntry & {
          obsolete?: boolean;
          deprecated?: boolean;
        };
        return {
          repositoryId: repository.id,
          repositoryName: repository.name || repository.url,
          entry,
          installedId: installedRow?.id ?? null,
          installedVersion: installedRow?.version ?? null,
          conflictsWithInstalled: !installedRow && installedKeys.has(entry.source_key),
          updateAvailable: Boolean(
            installedRow &&
            entry.bundle?.sha256 &&
            entry.bundle.sha256 !== installedRow.source_code_hash,
          ),
          orphaned: false,
          repoOffline: false,
          obsolete: rawEntry.obsolete === true || rawEntry.deprecated === true,
          unverified: !repository.badge_label,
        };
      }),
    );

    // Keep installed native extensions visible even when their repository was deleted,
    // dropped them from its index, or failed to refresh.
    const extras: CatalogEntry[] = [];
    for (const row of installed) {
      if (seenInstalledIds.has(row.id)) continue;
      const repo = repositoryById.get(row.repository_id);
      const repoOffline = Boolean(repo?.fetchError);
      const orphaned = !repoOffline;
      const syntheticEntry: ExtensionListingEntry = {
        source_key: row.source_key,
        name: row.name,
        lang: row.lang,
        version: row.version,
        entry_url: row.entry_url,
        base_url: row.base_url,
        allowed_hosts: row.allowed_hosts,
        isNSFW: row.is_nsfw,
        content_rating:
          row.content_rating === 'safe' ||
          row.content_rating === 'mixed' ||
          row.content_rating === 'nsfw'
            ? row.content_rating
            : undefined,
        description: row.description ?? undefined,
        homepage: row.homepage ?? undefined,
        icon_url: row.icon_url ?? undefined,
        api_version: row.api_version,
        version_code: row.version_code ?? undefined,
        bundle: { sha256: row.source_code_hash, size: 0 },
      };
      extras.push({
        repositoryId: row.repository_id,
        repositoryName: repo?.name || repo?.url || '',
        entry: syntheticEntry,
        installedId: row.id,
        installedVersion: row.version,
        conflictsWithInstalled: false,
        updateAvailable: false,
        orphaned,
        repoOffline,
        obsolete: false,
        unverified: !repo?.badge_label,
      });
    }

    return [...listed, ...extras];
  }, [repositories, installed]);

  const loading = reposLoading || installedLoading;
  return useMemo(
    () => ({
      repositories,
      entries,
      installed,
      loading,
      hasNoRepositories: !loading && repositories.length === 0,
    }),
    [repositories, entries, installed, loading],
  );
}

/** Extension and repository mutations; errors are re-thrown for the caller to display. */
export const extensionActions = {
  async addRepository(url: string): Promise<void> {
    await addExtensionRepository({ url: url.trim() });
    clearStaticDataCache();
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.extensionRepositories }),
      queryClient.invalidateQueries({ queryKey: queryKeys.animeExtensions }),
      queryClient.invalidateQueries({ queryKey: ['suwayomi', 'extensions'] }),
    ]);
  },

  async removeRepository(id: string): Promise<void> {
    await deleteExtensionRepository(id);
    clearStaticDataCache();
    await Promise.all([
      invalidateSourceDependentQueries(),
      queryClient.invalidateQueries({ queryKey: queryKeys.animeExtensions }),
      queryClient.invalidateQueries({ queryKey: ['suwayomi', 'extensions'] }),
    ]);
  },

  async refreshRepository(id: string): Promise<void> {
    await refreshExtensionRepository(id);
    clearStaticDataCache();
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.extensionRepositories }),
      queryClient.invalidateQueries({ queryKey: queryKeys.animeExtensions }),
      queryClient.invalidateQueries({ queryKey: ['suwayomi', 'extensions'] }),
    ]);
  },

  async install(
    repositoryId: string,
    sourceKey: string,
    confirmUnsigned?: () => Promise<boolean>,
  ): Promise<void> {
    const key = `${repositoryId}:${sourceKey}`;
    const existing = pendingInstalls.get(key);
    if (existing) return existing;
    const request = (async () => {
      await withUnsignedConsent(
        (acknowledge_unsigned) =>
          installExtension({
            repository_id: repositoryId,
            source_key: sourceKey,
            acknowledge_unsigned,
          }),
        confirmUnsigned,
      );
      clearStaticDataCache();
      await invalidateSourceDependentQueries();
    })();
    pendingInstalls.set(key, request);
    try {
      await request;
    } finally {
      pendingInstalls.delete(key);
    }
  },

  async uninstall(installedId: string): Promise<void> {
    await deleteInstalledExtension(installedId);
    clearStaticDataCache();
    await invalidateSourceDependentQueries();
  },

  async checkForUpdate(
    installedId: string,
    confirmUnsigned?: () => Promise<boolean>,
  ): Promise<boolean> {
    const result = await withUnsignedConsent(
      (acknowledge) => updateInstalledExtension(installedId, acknowledge),
      confirmUnsigned,
    );
    clearStaticDataCache();
    // Server stamps last_checked_at even when unchanged, which refreshes the update badge.
    await invalidateSourceDependentQueries();
    return result.changed;
  },
};
