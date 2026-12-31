import fs from 'node:fs/promises';
import path from 'node:path';
import type { AnimeSource, SourceSummary } from '@projekt-manga/types';
import extensionRepositoryRepository from '../../repositories/extensionRepository.repository.js';
import { repositoryNameFromUrl } from '../../utils/repositoryName.js';
import { fetchApkIndex } from '../extensionRepository.service.js';
import {
  ANIME_ENGINE_PREFIX,
  animeEngineConnection,
  animeEngineRequest,
  ensureAnimeEngineConnection,
} from './client.js';
import { createAnimeEngineSource, type AnimeEngineSourceInfo } from './source.js';
import {
  animeEngineCacheFile,
  isAnimeEngineInstalled,
  isAnimeEngineStandby,
  onAnimeEngineChange,
} from './managed.js';

/** An installed extension as the engine lists it (apps/anime-engine Api.kt ExtensionDto). */
export interface AnimeEngineExtension {
  pkg: string;
  name: string;
  version: string;
  lib: string | null;
  nsfw: boolean;
  sources: Array<Omit<AnimeEngineSourceInfo, 'nsfw'> & { nsfw?: boolean }>;
}

interface AnimePackageMeta {
  iconUrl: string;
  repoUrl: string;
  repoName: string;
}

/** Discover asks for the list on every visit; the engine only changes it on an install. */
const LIST_TTL_MS = 30_000;
const PKG_META_TTL_MS = 60_000;
let listing: { at: number; extensions: AnimeEngineExtension[] } | null = null;
let pkgMetaCache: { at: number; map: Map<string, AnimePackageMeta> } | null = null;
const sources = new Map<string, AnimeSource>();

// A start, stop or install changes which sources there are.
onAnimeEngineChange(() => {
  listing = null;
  pkgMetaCache = null;
});

export const isAnimeEngineSourceId = (id: string) => id.startsWith(ANIME_ENGINE_PREFIX);

/** Forgets the cached list, after an install or removal. */
export function forgetAnimeEngineListing(): void {
  listing = null;
  pkgMetaCache = null;
}

/** Looks up each installed Aniyomi package's icon and repository from saved Aniyomi indexes. */
async function getAnimePackageMeta(): Promise<Map<string, AnimePackageMeta>> {
  if (pkgMetaCache && Date.now() - pkgMetaCache.at < PKG_META_TTL_MS) {
    return pkgMetaCache.map;
  }
  const map = new Map<string, AnimePackageMeta>();
  try {
    const repositories = (await extensionRepositoryRepository.getAllRepositories()).filter(
      (repository) => repository.format === 'aniyomi',
    );
    await Promise.all(
      repositories.map(async (repository) => {
        const entries = await fetchApkIndex(repository.url).catch(() => []);
        const repoName = repository.name ?? repositoryNameFromUrl(repository.url) ?? repository.url;
        for (const entry of entries) {
          if (!map.has(entry.pkg)) {
            map.set(entry.pkg, {
              iconUrl: new URL(`icon/${encodeURIComponent(entry.pkg)}.png`, repository.url).href,
              repoUrl: repository.url,
              repoName,
            });
          }
        }
      }),
    );
  } catch {
    // Best effort: unreachable repositories never fail or block /api/source.
  }
  pkgMetaCache = { at: Date.now(), map };
  return map;
}

async function readStandbyExtensions(): Promise<AnimeEngineExtension[]> {
  try {
    const raw = await fs.readFile(animeEngineCacheFile(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as AnimeEngineExtension[]) : [];
  } catch {
    return [];
  }
}

function writeStandbyExtensions(extensions: AnimeEngineExtension[]): void {
  if (process.env.PROMA_ENGINES_URL?.trim() || process.env.ANIME_ENGINE_URL?.trim()) return;
  const filePath = animeEngineCacheFile();
  const temp = `${filePath}.${process.pid}.tmp`;
  void fs
    .mkdir(path.dirname(filePath), { recursive: true })
    .then(() => fs.writeFile(temp, JSON.stringify(extensions, null, 2), 'utf8'))
    .then(() => fs.rename(temp, filePath))
    .catch(() => undefined);
}

/** The engine's installed extensions; reads standby cache while stopped/sleeping unless `wake` is set. */
export async function getAnimeEngineExtensions(
  options: { wake?: boolean } = {},
): Promise<AnimeEngineExtension[]> {
  if (!animeEngineConnection()) {
    if (options.wake) {
      if (!(await ensureAnimeEngineConnection())) return [];
    } else {
      const cached = await readStandbyExtensions();
      if (cached.length > 0 || isAnimeEngineStandby()) return cached;
      return [];
    }
  }
  if (listing && Date.now() - listing.at < LIST_TTL_MS) return listing.extensions;
  try {
    const extensions = await animeEngineRequest<AnimeEngineExtension[]>('/extensions', {
      timeoutMs: 10_000,
    });
    listing = { at: Date.now(), extensions };
    writeStandbyExtensions(extensions);
  } catch {
    // Down: no anime sources listed, but a stored title still resolves below and reports why.
    listing = { at: Date.now(), extensions: listing?.extensions ?? [] };
  }
  return listing.extensions;
}

function infos(extensions: AnimeEngineExtension[]): AnimeEngineSourceInfo[] {
  return extensions.flatMap((extension) =>
    extension.sources.map((source) => ({
      ...source,
      nsfw: Boolean(extension.nsfw || source.nsfw),
    })),
  );
}

export async function getAnimeEngineSources(): Promise<AnimeSource[]> {
  return infos(await getAnimeEngineExtensions()).map((info) => sourceFor(info));
}

export async function getAnimeEngineSource(id: string): Promise<AnimeSource | undefined> {
  const engineId = id.slice(ANIME_ENGINE_PREFIX.length);
  // Resolve from standby cache without waking the JVM; actual source methods wake on demand via animeEngineRequest().
  const cached = infos(await getAnimeEngineExtensions()).find((source) => source.id === engineId);
  if (cached) return sourceFor(cached);
  const known = sources.get(id);
  if (known) return known;
  // Cold/missing standby cache (e.g. scheduled update right after restart): wake an installed
  // engine so it can answer with its live extension list instead of failing with "Source not found".
  if (!animeEngineConnection() && isAnimeEngineInstalled()) {
    const live = infos(await getAnimeEngineExtensions({ wake: true })).find(
      (source) => source.id === engineId,
    );
    if (live) return sourceFor(live);
  }
  return undefined;
}

function sourceFor(info: AnimeEngineSourceInfo): AnimeSource {
  const source = createAnimeEngineSource(info);
  sources.set(source.id, source);
  return source;
}

/** The source list entries Discover shows beside installed extensions and Suwayomi's. */
export async function getAnimeEngineSourceSummaries(): Promise<SourceSummary[]> {
  const list = infos(await getAnimeEngineExtensions());
  if (list.length === 0) return [];
  const pkgMeta = await getAnimePackageMeta();
  return list.map((info) => {
    const meta = pkgMeta.get(info.pkg);
    return {
      id: `${ANIME_ENGINE_PREFIX}${info.id}`,
      name: info.name,
      lang: info.lang,
      base_url: info.baseUrl,
      isNSFW: Boolean(info.nsfw),
      provider: 'anime-engine' as const,
      kind: 'anime' as const,
      ...(meta?.iconUrl ? { icon_url: meta.iconUrl } : {}),
      ...(meta?.repoUrl ? { repo: meta.repoUrl } : meta?.repoName ? { repo: meta.repoName } : {}),
    };
  });
}
