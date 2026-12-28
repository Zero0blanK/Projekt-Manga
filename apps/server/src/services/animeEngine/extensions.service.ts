import type { ExtensionLifecycleStatus, ExtensionSubSourceInfo } from '@projekt-manga/types';
import {
  extensionHasUpdate,
  resolveExtensionLifecycleStatus,
} from '../../utils/extensionVersion.js';
import extensionRepositoryRepository from '../../repositories/extensionRepository.repository.js';
import { fetchApkIndex, normalizeRepositoryUrl } from '../extensionRepository.service.js';
import { normalizeRepositoryDisplayName } from '../../utils/repositoryName.js';
import { NotFoundError, ValidationError } from '../../utils/customErrors.js';
import { assertPublicHttpUrl, UnsafeUrlError } from '../../utils/ssrfGuard.js';
import { animeEngineConnection, animeEngineRequest } from './client.js';
import {
  ensureAnimeEngineStartedInBackground,
  isAnimeEngineInstalled,
  isAnimeEngineStandby,
} from './managed.js';
import {
  forgetAnimeEngineListing,
  getAnimeEngineExtensions,
  type AnimeEngineExtension,
} from './registry.js';

/** One package an anime extension repository offers, or an orphaned installed package. */
export interface AvailableAnimeExtension {
  repository_id: string;
  pkg: string;
  name: string;
  version: string;
  lang: string;
  nsfw: boolean;
  /** The installed version, or null. */
  installed_version: string | null;
  /** The icon the repository publishes beside its index (`icon/<pkg>.png`). */
  icon_url: string;
  /** The repository's name, for grouping and attribution. */
  repository_name: string;
  repository_url?: string | null;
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
  duplicate_repos?: string[];
}

/** APK file names as repositories publish them; anything else could step out of `apk/`. */
const APK_FILE = /^[\w.-]+\.apk$/;

/**
 * What the Aniyomi repositories in the one repository list offer, with what the anime
 * engine has installed. `engine` says whether an engine is set up at all.
 */
const listAnimeExtensions = async (): Promise<{
  engine: boolean;
  available: AvailableAnimeExtension[];
  installed: AnimeEngineExtension[];
}> => {
  ensureAnimeEngineStartedInBackground();
  const repositories = (await extensionRepositoryRepository.getAllRepositories()).filter(
    (repository) => repository.format === 'aniyomi',
  );
  const installed = await getAnimeEngineExtensions();
  const installedByPkg = new Map(installed.map((extension) => [extension.pkg, extension]));
  let repoFetchFailed = false;
  const offersByPkg = new Map<
    string,
    Array<{
      repoId: string;
      repoName: string;
      repoUrl: string;
      entry: Awaited<ReturnType<typeof fetchApkIndex>>[number];
    }>
  >();
  const pkgOrder: string[] = [];

  await Promise.all(
    repositories.map(async (repository) => {
      const repoName =
        normalizeRepositoryDisplayName(repository.name, repository.url) ?? repository.url;
      let entries: Awaited<ReturnType<typeof fetchApkIndex>>;
      try {
        entries = await fetchApkIndex(repository.url);
      } catch {
        repoFetchFailed = true;
        return;
      }
      for (const entry of entries) {
        if (!entry.pkg) continue;
        if (!offersByPkg.has(entry.pkg)) {
          pkgOrder.push(entry.pkg);
          offersByPkg.set(entry.pkg, []);
        }
        offersByPkg.get(entry.pkg)!.push({
          repoId: repository.id,
          repoName,
          repoUrl: repository.url,
          entry,
        });
      }
    }),
  );

  const seen = new Set<string>();
  const available: AvailableAnimeExtension[] = [];
  for (const pkg of pkgOrder) {
    if (seen.has(pkg)) continue;
    seen.add(pkg);
    const offers = offersByPkg.get(pkg);
    if (!offers || offers.length === 0) continue;
    const primary = offers[0];
    const duplicateRepos = offers.slice(1).map((o) => o.repoUrl);
    const entry = primary.entry as typeof primary.entry & {
      obsolete?: boolean;
      deprecated?: boolean;
      incompatible?: boolean;
      code?: number;
      sources?: Array<{ id?: string | number; name?: string; lang?: string; baseUrl?: string }>;
    };
    const installedExt = installedByPkg.get(pkg);
    const installedVer = installedExt?.version ?? null;
    const availableVer = String(entry.version ?? '');
    const isInstalled = installedExt !== undefined;
    const hasUpdate =
      isInstalled && extensionHasUpdate(installedVer, availableVer, undefined, entry.code);
    const obsolete = entry.obsolete === true || entry.deprecated === true;
    const incompatible = entry.incompatible === true;
    const rawSources = installedExt?.sources ?? entry.sources ?? [];
    const sources: ExtensionSubSourceInfo[] = rawSources
      .filter((s) => Boolean(s?.name))
      .map((s) => ({
        id: String(s.id ?? s.name).startsWith('aniyomi-')
          ? String(s.id ?? s.name)
          : `aniyomi-${String(s.id ?? s.name)}`,
        name: String(s.name ?? ''),
        lang: String(s.lang ?? entry.lang ?? 'all'),
        base_url: 'baseUrl' in s && typeof s.baseUrl === 'string' ? s.baseUrl : null,
      }));
    available.push({
      repository_id: primary.repoId,
      repository_name: primary.repoName,
      repository_url: primary.repoUrl,
      icon_url: entry.icon_url
        ? normalizeRepositoryUrl(entry.icon_url)
        : new URL(
            `icon/${encodeURIComponent(entry.pkg)}.png`,
            normalizeRepositoryUrl(primary.repoUrl),
          ).href,
      pkg: entry.pkg,
      name: entry.name.replace(/^Aniyomi:\s*/, ''),
      version: availableVer,
      available_version: availableVer || null,
      lang: String(entry.lang ?? ''),
      nsfw: entry.nsfw === 1 || entry.nsfw === true,
      installed_version: installedVer,
      has_update: hasUpdate,
      obsolete,
      orphaned: false,
      repo_offline: false,
      incompatible,
      unverified: true,
      status: resolveExtensionLifecycleStatus({
        installed: isInstalled,
        hasUpdate,
        orphaned: false,
        obsolete,
        incompatible,
      }),
      source_count: sources.length,
      sources,
      duplicate_repos: duplicateRepos,
    });
  }

  for (const ext of installed) {
    if (!ext.pkg || seen.has(ext.pkg)) continue;
    seen.add(ext.pkg);
    const orphaned = !repoFetchFailed;
    const sources: ExtensionSubSourceInfo[] = (ext.sources ?? []).map((s) => ({
      id: String(s.id).startsWith('aniyomi-') ? String(s.id) : `aniyomi-${String(s.id)}`,
      name: s.name,
      lang: s.lang ?? 'all',
      base_url: null,
    }));
    available.push({
      repository_id: '',
      repository_name: '',
      repository_url: null,
      icon_url: '',
      pkg: ext.pkg,
      name: ext.name || ext.pkg,
      version: ext.version || '',
      available_version: null,
      lang: ext.sources?.[0]?.lang ?? 'all',
      nsfw: ext.nsfw === true,
      installed_version: ext.version || '0',
      has_update: false,
      obsolete: false,
      orphaned,
      repo_offline: repoFetchFailed,
      incompatible: false,
      unverified: true,
      status: resolveExtensionLifecycleStatus({
        installed: true,
        hasUpdate: false,
        orphaned,
        obsolete: false,
        incompatible: false,
      }),
      source_count: sources.length,
      sources,
      duplicate_repos: [],
    });
  }

  return {
    engine: animeEngineConnection() !== null || isAnimeEngineStandby() || isAnimeEngineInstalled(),
    available,
    installed,
  };
};

/**
 * Installs one package from an Aniyomi repository in the list. The APK's address comes from
 * the repository's own index (Aniyomi repositories keep APKs in `apk/` beside it), never from
 * the client, and the engine refuses an APK that isn't that package.
 */
const installAnimeExtension = async (repository_id: string, pkg: string) => {
  const repository = await extensionRepositoryRepository.getRepositoryById(repository_id);
  if (!repository || repository.format !== 'aniyomi') {
    throw new NotFoundError('Aniyomi repository not found');
  }
  const entry = (await fetchApkIndex(repository.url)).find((item) => item.pkg === pkg);
  if (!entry) throw new NotFoundError(`The repository has no package ${pkg}`);
  let apkUrl: string;
  if (entry.apk_url && /^https?:\/\/.*\.apk(?:$|[?#])/i.test(entry.apk_url)) {
    apkUrl = entry.apk_url;
  } else {
    if (!APK_FILE.test(entry.apk))
      throw new ValidationError('The repository lists an invalid APK name');
    apkUrl = new URL(`apk/${entry.apk}`, repository.url).href;
  }
  try {
    const validated = await assertPublicHttpUrl(apkUrl);
    if (validated.username || validated.password) {
      throw new ValidationError('The APK URL must not embed credentials');
    }
    apkUrl = validated.href;
  } catch (error) {
    if (error instanceof UnsafeUrlError) {
      throw new ValidationError(error.message);
    }
    throw error;
  }
  const extension = await animeEngineRequest<AnimeEngineExtension>('/extensions', {
    method: 'POST',
    body: { apkUrl, pkg },
    // Download plus APK conversion.
    timeoutMs: 180_000,
  });
  forgetAnimeEngineListing();
  return extension;
};

const removeAnimeExtension = async (pkg: string) => {
  await animeEngineRequest(`/extensions/${encodeURIComponent(pkg)}`, { method: 'DELETE' });
  forgetAnimeEngineListing();
};

const animeExtensionsService = {
  listAnimeExtensions,
  installAnimeExtension,
  removeAnimeExtension,
};

export default animeExtensionsService;
