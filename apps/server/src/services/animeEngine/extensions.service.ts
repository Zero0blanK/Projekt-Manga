import extensionRepositoryRepository from '../../repositories/extensionRepository.repository.js';
import { fetchApkIndex, normalizeRepositoryUrl } from '../extensionRepository.service.js';
import { repositoryNameFromUrl } from '../../utils/repositoryName.js';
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

/** One package an Aniyomi repository offers, and whether the engine has it. */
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
  const installedVersion = new Map(
    installed.map((extension) => [extension.pkg, extension.version]),
  );
  const lists = await Promise.all(
    repositories.map(async (repository) => {
      // A repository that can't be read costs only its own list.
      const entries = await fetchApkIndex(repository.url).catch(() => []);
      return entries.map((entry) => ({
        repository_id: repository.id,
        repository_name: repository.name ?? repositoryNameFromUrl(repository.url) ?? repository.url,
        icon_url: entry.icon_url
          ? normalizeRepositoryUrl(entry.icon_url)
          : new URL(
              `icon/${encodeURIComponent(entry.pkg)}.png`,
              normalizeRepositoryUrl(repository.url),
            ).href,
        pkg: entry.pkg,
        name: entry.name.replace(/^Aniyomi:\s*/, ''),
        version: String(entry.version ?? ''),
        lang: String(entry.lang ?? ''),
        nsfw: entry.nsfw === 1 || entry.nsfw === true,
        installed_version: installedVersion.get(entry.pkg) ?? null,
      }));
    }),
  );
  return {
    engine: animeEngineConnection() !== null || isAnimeEngineStandby() || isAnimeEngineInstalled(),
    available: lists.flat(),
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
