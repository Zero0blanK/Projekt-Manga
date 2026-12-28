import { buildApiUrl, request } from './client.js';
import type {
  AddExtensionRepositoryBody,
  InstallExtensionBody,
  ExtensionListingEntry,
} from '@projekt-manga/schemas';
import type {
  ExtensionLifecycleStatus,
  ExtensionRepository,
  ExtensionSubSourceInfo,
  InstalledExtension,
} from '@projekt-manga/types';
export type {
  ExtensionLifecycleStatus,
  ExtensionRepository,
  ExtensionSubSourceInfo,
  InstalledExtension,
} from '@projekt-manga/types';

/** Stays here: its listing entries are defined by the schema that validates them. */
export interface ExtensionRepositoryWithListing extends ExtensionRepository {
  sources: ExtensionListingEntry[];
  fetchError: string | null;
}

export const listExtensionRepositories = (signal?: AbortSignal) =>
  request<ExtensionRepositoryWithListing[]>('/extensions/repositories', { signal });

export const addExtensionRepository = (body: AddExtensionRepositoryBody) =>
  request<ExtensionRepository>('/extensions/repositories', { method: 'POST', body });

export const refreshExtensionRepository = (id: string) =>
  request<ExtensionRepositoryWithListing>(
    `/extensions/repositories/${encodeURIComponent(id)}/refresh`,
    { method: 'POST' },
  );

export const deleteExtensionRepository = (id: string) =>
  request<null>(`/extensions/repositories/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const listInstalledExtensions = (signal?: AbortSignal) =>
  request<InstalledExtension[]>('/extensions/installed', { signal });

export const installExtension = (body: InstallExtensionBody) =>
  request<InstalledExtension>('/extensions/installed', { method: 'POST', body });

export const updateInstalledExtension = (id: string, acknowledgeUnsigned?: boolean) =>
  request<{ installed: InstalledExtension; changed: boolean }>(
    `/extensions/installed/${encodeURIComponent(id)}/update`,
    {
      method: 'POST',
      body: acknowledgeUnsigned ? { acknowledge_unsigned: true } : undefined,
    },
  );

/** URL for an <img src>: the icon stored with the installed source, so it shows offline. */
export const buildInstalledExtensionIconUrl = (id: string) =>
  buildApiUrl(`/extensions/installed/${encodeURIComponent(id)}/icon`);

export const deleteInstalledExtension = (id: string) =>
  request<null>(`/extensions/installed/${encodeURIComponent(id)}`, { method: 'DELETE' });

/** One package an anime extension repository offers, or an installed package retained when orphaned. */
export interface AvailableAnimeExtension {
  repository_id: string;
  pkg: string;
  name: string;
  version: string;
  lang: string;
  nsfw: boolean;
  installed_version: string | null;
  /** The icon the repository publishes for it. */
  icon_url: string;
  repository_name: string;
  /** Repository index URL, when known, for extracting the author handle. */
  repository_url?: string | null;
  /** Latest version offered by an active repository, when available. */
  available_version?: string | null;
  has_update?: boolean;
  status?: ExtensionLifecycleStatus;
  orphaned?: boolean;
  obsolete?: boolean;
  repo_offline?: boolean;
  incompatible?: boolean;
  unverified?: boolean;
  source_count?: number;
  sources?: ExtensionSubSourceInfo[];
  installed_repo?: string | null;
  duplicate_repos?: string[];
}

/** What the Aniyomi repositories offer; `engine` is false while no anime engine is set up. */
export interface AnimeExtensionList {
  engine: boolean;
  available: AvailableAnimeExtension[];
}

export const getAnimeExtensions = (signal?: AbortSignal) =>
  request<AnimeExtensionList>('/extensions/anime', { signal, cache: 'no-store' });

export const installAnimeExtension = (
  repository_id: string,
  pkg: string,
  acknowledgeUnsigned?: boolean,
) =>
  request<unknown>('/extensions/anime/install', {
    method: 'POST',
    body: { repository_id, pkg, ...(acknowledgeUnsigned ? { acknowledge_unsigned: true } : {}) },
    // Download plus APK conversion in the engine.
    timeoutMs: 200_000,
  });

export const removeAnimeExtension = (pkg: string) =>
  request<null>(`/extensions/anime/${encodeURIComponent(pkg)}`, { method: 'DELETE' });
