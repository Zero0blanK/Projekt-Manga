import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertPublicHttpUrl, UnsafeUrlError } from '../../utils/ssrfGuard.js';
import extensionRepositoryRepository from '../../repositories/extensionRepository.repository.js';
import { fetchApkIndex, normalizeRepositoryUrl } from '../extensionRepository.service.js';
import { animeEngineConnection, animeEngineRequest } from '../animeEngine/client.js';
import {
  ensureAnimeEngineAwake,
  ensureAnimeEngineStartedInBackground,
  isAnimeEngineStandby,
} from '../animeEngine/managed.js';
import { absoluteSuwayomiUrl, requireConnection, suwayomiGraphqlWithRepo } from './client.js';
import { ensureBuiltInEngineStartedInBackground } from './engine/index.js';
import { engineRoot } from './engine/layout.js';
import { forgetSuwayomiSourceList } from './registry.js';
import { getSuwayomiSettings, isBuiltInEngineStandby, readSuwayomiConnection } from './settings.js';

/**
 * The extensions the host's Suwayomi server can install: every one in its extension
 * repositories, not just the installed ones, so Discover › Extensions can install, update
 * and remove them there. Installing runs nothing here; Suwayomi does it, and the sources it
 * adds appear beside the installed extensions.
 */

export interface SuwayomiExtension {
  pkg_name: string;
  name: string;
  lang: string;
  version: string;
  icon_url: string | null;
  is_nsfw: boolean;
  installed: boolean;
  has_update: boolean;
  obsolete: boolean;
  /** The repository it came from (its index address), when the server says. */
  repo: string | null;
}

export type SuwayomiExtensionAction = 'install' | 'update' | 'uninstall';

const BASE_FIELDS = 'pkgName name lang versionName iconUrl isNsfw isInstalled hasUpdate isObsolete';

/** The fields to ask for, with the one that names the extension's repository when there is one. */
const fields = (repoField: string) => (repoField ? `${BASE_FIELDS} ${repoField}` : BASE_FIELDS);

interface ExtensionNode {
  pkgName: string;
  name: string;
  lang: string;
  versionName?: string | null;
  iconUrl?: string | null;
  isNsfw?: boolean | null;
  isInstalled?: boolean | null;
  hasUpdate?: boolean | null;
  isObsolete?: boolean | null;
  /** The repository's index address: `storeIndexUrl` on Suwayomi-Server 2.4+, `repo` before. */
  storeIndexUrl?: string | null;
  repo?: string | null;
}

const PKG = /^[A-Za-z0-9_.]{1,200}$/;

/** A repository address worth showing: a web address, else none. */
const repositoryOf = (value: unknown): string | null =>
  typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null;

function fallbackRepoIcon(repo: string | null, pkgName: string): string | null {
  if (!repo) return null;
  try {
    return new URL(`icon/${encodeURIComponent(pkgName)}.png`, normalizeRepositoryUrl(repo)).href;
  } catch {
    return null;
  }
}

function toExtension(node: ExtensionNode): SuwayomiExtension | null {
  if (!node || typeof node.pkgName !== 'string' || !PKG.test(node.pkgName)) return null;
  // Suwayomi prefixes an extension's name with the app it was made for; the prefix says nothing here.
  const name = String(node.name ?? node.pkgName).replace(/^Tachiyomi:\s*/, '');
  const repo = repositoryOf(node.storeIndexUrl) ?? repositoryOf(node.repo);
  const rawIcon = typeof node.iconUrl === 'string' ? node.iconUrl.trim() : '';
  const icon_url =
    (rawIcon && /^https?:\/\//i.test(rawIcon)
      ? normalizeRepositoryUrl(rawIcon)
      : absoluteSuwayomiUrl(rawIcon, requireConnection())) || fallbackRepoIcon(repo, node.pkgName);
  return {
    pkg_name: node.pkgName,
    name,
    lang: typeof node.lang === 'string' ? node.lang : 'all',
    version: typeof node.versionName === 'string' ? node.versionName : '',
    icon_url,
    is_nsfw: node.isNsfw === true,
    installed: node.isInstalled === true,
    has_update: node.hasUpdate === true,
    obsolete: node.isObsolete === true,
    repo,
  };
}

const sorted = (nodes: ExtensionNode[]) =>
  nodes
    .map(toExtension)
    .filter((extension): extension is SuwayomiExtension => extension !== null)
    .sort((a, b) => a.name.localeCompare(b.name));

const CACHED_EXTENSIONS_FILE = 'cached-extensions.json';

function cachedExtensionsPath(): string {
  return path.join(engineRoot(), CACHED_EXTENSIONS_FILE);
}

async function readStandbyExtensions(): Promise<SuwayomiExtension[]> {
  try {
    const raw = await fs.readFile(cachedExtensionsPath(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // Replace loopback icon URLs while the engine is sleeping with the repository's public icon URL.
    return (parsed as SuwayomiExtension[]).map((item) => ({
      ...item,
      icon_url:
        item.icon_url &&
        /^https?:\/\//i.test(item.icon_url) &&
        !/^https?:\/\/(?:127\.|localhost|\[::1\])/i.test(item.icon_url)
          ? item.icon_url
          : fallbackRepoIcon(item.repo, item.pkg_name),
    }));
  } catch {
    return [];
  }
}

function writeStandbyExtensions(list: SuwayomiExtension[]): void {
  if (getSuwayomiSettings()?.mode !== 'built-in') return;
  const filePath = cachedExtensionsPath();
  const temp = `${filePath}.${crypto.randomUUID()}.tmp`;
  void fs
    .mkdir(path.dirname(filePath), { recursive: true })
    .then(() => fs.writeFile(temp, JSON.stringify(list, null, 2), 'utf8'))
    .then(() => fs.rename(temp, filePath))
    .catch(() => fs.rm(temp, { force: true }).catch(() => undefined));
}

interface ProMaMangaExtDto {
  pkg: string;
  name?: string;
  version?: string;
  nsfw?: boolean;
  sources?: Array<{ lang?: string }>;
}

const APK_FILENAME = /^[\w.-]+\.apk$/;

export function shouldUseProMaForManga(): boolean {
  const settings = getSuwayomiSettings();
  if (settings?.mode === 'external' && settings.url) return false;
  if (readSuwayomiConnection() || isBuiltInEngineStandby()) return false;
  return true;
}

async function listProMaMangaExtensions(): Promise<SuwayomiExtension[]> {
  const installed: ProMaMangaExtDto[] = [];
  if (animeEngineConnection() !== null) {
    try {
      const live = await animeEngineRequest<ProMaMangaExtDto[]>('/manga/extensions');
      if (Array.isArray(live)) installed.push(...live);
    } catch {
      // Fall back to repository catalog without installed status if engine is offline/legacy.
    }
  }
  const installedVersion = new Map(installed.map((ext) => [ext.pkg, String(ext.version ?? '')]));
  const repos = (await extensionRepositoryRepository.getAllRepositories()).filter(
    (repo) => repo.format === 'mihon' && repo.enabled !== false,
  );
  const seen = new Set<string>();
  const out: SuwayomiExtension[] = [];
  for (const repo of repos) {
    const entries = await fetchApkIndex(repo.url).catch(() => []);
    for (const entry of entries) {
      if (!entry.pkg || seen.has(entry.pkg)) continue;
      seen.add(entry.pkg);
      const name = String(entry.name ?? entry.pkg).replace(/^Tachiyomi:\s*/i, '');
      const version = String(entry.version ?? '');
      const instVer = installedVersion.get(entry.pkg);
      const isInstalled = instVer !== undefined;
      const hasUpdate = Boolean(isInstalled && instVer && version && instVer !== version);
      let iconUrl: string | null = entry.icon_url ? normalizeRepositoryUrl(entry.icon_url) : null;
      if (!iconUrl) {
        iconUrl = fallbackRepoIcon(repo.url, entry.pkg);
      }
      out.push({
        pkg_name: entry.pkg,
        name,
        lang: String(entry.lang ?? 'all'),
        version: instVer ?? version,
        icon_url: iconUrl,
        is_nsfw: entry.nsfw === true || entry.nsfw === 1,
        installed: isInstalled,
        has_update: hasUpdate,
        obsolete: false,
        repo: repo.url,
      });
    }
  }
  for (const ext of installed) {
    if (!ext.pkg || seen.has(ext.pkg)) continue;
    seen.add(ext.pkg);
    out.push({
      pkg_name: ext.pkg,
      name: ext.name ?? ext.pkg,
      lang: ext.sources?.[0]?.lang ?? 'all',
      version: String(ext.version ?? ''),
      icon_url: null,
      is_nsfw: ext.nsfw === true,
      installed: true,
      has_update: false,
      obsolete: false,
      repo: null,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function changeProMaMangaExtension(
  pkgName: string,
  action: SuwayomiExtensionAction,
): Promise<SuwayomiExtension | null> {
  if (isAnimeEngineStandby()) {
    await ensureAnimeEngineAwake();
  }
  if (action === 'uninstall') {
    await animeEngineRequest(`/manga/extensions/${encodeURIComponent(pkgName)}`, {
      method: 'DELETE',
    });
    forgetSuwayomiSourceList();
    return {
      pkg_name: pkgName,
      name: pkgName,
      lang: 'all',
      version: '',
      icon_url: null,
      is_nsfw: false,
      installed: false,
      has_update: false,
      obsolete: false,
      repo: null,
    };
  }
  const repos = (await extensionRepositoryRepository.getAllRepositories()).filter(
    (repo) => repo.format === 'mihon' && repo.enabled !== false,
  );
  for (const repo of repos) {
    const entries = await fetchApkIndex(repo.url).catch(() => []);
    const entry = entries.find((item) => item.pkg === pkgName);
    if (!entry) continue;
    let apkUrl: string;
    if (entry.apk_url && /^https?:\/\/.*\.apk(?:$|[?#])/i.test(entry.apk_url)) {
      apkUrl = entry.apk_url;
    } else if (APK_FILENAME.test(entry.apk)) {
      apkUrl = new URL(`apk/${entry.apk}`, repo.url).href;
    } else {
      throw new Error('The repository lists an invalid APK name');
    }
    try {
      const validated = await assertPublicHttpUrl(apkUrl);
      if (validated.username || validated.password) {
        throw new Error('The APK URL must not embed credentials');
      }
      apkUrl = validated.href;
    } catch (error) {
      if (error instanceof UnsafeUrlError) {
        throw new Error(error.message, { cause: error });
      }
      throw error;
    }
    const installed = await animeEngineRequest<ProMaMangaExtDto>('/manga/extensions', {
      method: 'POST',
      body: { apkUrl, pkg: pkgName },
      timeoutMs: 180_000,
    });
    forgetSuwayomiSourceList();
    return {
      pkg_name: pkgName,
      name: installed.name ?? String(entry.name ?? pkgName).replace(/^Tachiyomi:\s*/i, ''),
      lang: String(entry.lang ?? 'all'),
      version: String(installed.version ?? entry.version ?? ''),
      icon_url: entry.icon_url ?? new URL(`icon/${encodeURIComponent(pkgName)}.png`, repo.url).href,
      is_nsfw: installed.nsfw === true || entry.nsfw === true || entry.nsfw === 1,
      installed: true,
      has_update: false,
      obsolete: false,
      repo: repo.url,
    };
  }
  throw new Error(`No enabled Mihon repository contains ${pkgName}`);
}

/** The extension list. `refresh` asks Suwayomi to re-read its repositories first. */
export async function listSuwayomiExtensions(refresh = false): Promise<SuwayomiExtension[]> {
  if (shouldUseProMaForManga()) {
    ensureAnimeEngineStartedInBackground();
    return listProMaMangaExtensions();
  }
  const builtInMode = getSuwayomiSettings()?.mode === 'built-in';
  if (builtInMode && !readSuwayomiConnection()) {
    ensureBuiltInEngineStartedInBackground();
    if (!refresh) {
      const cached = await readStandbyExtensions();
      if (cached.length > 0) return cached;
      const fromRepos = await listProMaMangaExtensions();
      if (fromRepos.length > 0 || isBuiltInEngineStandby()) return fromRepos;
    }
  }
  try {
    if (refresh) {
      const data = await suwayomiGraphqlWithRepo<{
        fetchExtensions: { extensions: ExtensionNode[] };
      }>(
        (repoField) =>
          `mutation { fetchExtensions(input: {}) { extensions { ${fields(repoField)} } } }`,
      );
      const list = sorted(data.fetchExtensions?.extensions ?? []);
      writeStandbyExtensions(list);
      return list;
    }
    const data = await suwayomiGraphqlWithRepo<{ extensions: { nodes: ExtensionNode[] } }>(
      (repoField) => `query { extensions { nodes { ${fields(repoField)} } } }`,
    );
    const list = sorted(data.extensions?.nodes ?? []);
    writeStandbyExtensions(list);
    return list;
  } catch (error) {
    if (builtInMode) {
      const fromRepos = await listProMaMangaExtensions();
      if (fromRepos.length > 0) return fromRepos;
    }
    throw error;
  }
}

export async function changeSuwayomiExtension(
  pkgName: string,
  action: SuwayomiExtensionAction,
): Promise<SuwayomiExtension | null> {
  if (shouldUseProMaForManga()) {
    return changeProMaMangaExtension(pkgName, action);
  }
  const data = await suwayomiGraphqlWithRepo<{
    updateExtension: { extension: ExtensionNode | null };
  }>(
    (repoField) =>
      `mutation ($input: UpdateExtensionInput!) { updateExtension(input: $input) { extension { ${fields(repoField)} } } }`,
    { input: { id: pkgName, patch: { [action]: true } } },
  );
  // Its sources changed; the next list asks Suwayomi again.
  forgetSuwayomiSourceList();
  const node = data.updateExtension?.extension;
  return node ? toExtension(node) : null;
}
