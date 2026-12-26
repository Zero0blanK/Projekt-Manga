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

/** Installable source entry resolved against currently installed extensions. */
export interface CatalogEntry {
  repositoryId: string;
  repositoryName: string;
  entry: ExtensionListingEntry;
  installedId: string | null;
  conflictsWithInstalled: boolean;
  updateAvailable: boolean;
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

    return repositories.flatMap((repository) =>
      repository.sources.map((entry) => {
        const installedRow = installedByRepoAndKey.get(`${repository.id}:${entry.source_key}`);
        return {
          repositoryId: repository.id,
          repositoryName: repository.name || repository.url,
          entry,
          installedId: installedRow?.id ?? null,
          conflictsWithInstalled: !installedRow && installedKeys.has(entry.source_key),
          updateAvailable: Boolean(
            installedRow &&
            entry.bundle?.sha256 &&
            entry.bundle.sha256 !== installedRow.source_code_hash,
          ),
        };
      }),
    );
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
