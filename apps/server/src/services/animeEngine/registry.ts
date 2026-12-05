import type { AnimeSource } from '@projekt-manga/types';
import { ANIME_ENGINE_PREFIX, animeEngineConnection, animeEngineRequest } from './client.js';
import { createAnimeEngineSource, type AnimeEngineSourceInfo } from './source.js';
import { onAnimeEngineChange } from './managed.js';

/** An installed extension as the engine lists it (apps/anime-engine Api.kt ExtensionDto). */
export interface AnimeEngineExtension {
  pkg: string;
  name: string;
  version: string;
  lib: string | null;
  nsfw: boolean;
  sources: Array<Omit<AnimeEngineSourceInfo, 'nsfw'>>;
}

/** Discover asks for the list on every visit; the engine only changes it on an install. */
const LIST_TTL_MS = 30_000;
let listing: { at: number; extensions: AnimeEngineExtension[] } | null = null;
const sources = new Map<string, AnimeSource>();

// A start, stop or install changes which sources there are.
onAnimeEngineChange(() => {
  listing = null;
});

export const isAnimeEngineSourceId = (id: string) => id.startsWith(ANIME_ENGINE_PREFIX);

/** Forgets the cached list, after an install or removal. */
export function forgetAnimeEngineListing(): void {
  listing = null;
}

/** The engine's installed extensions; empty when no engine is set up or it is down. */
export async function getAnimeEngineExtensions(): Promise<AnimeEngineExtension[]> {
  if (!animeEngineConnection()) return [];
  if (listing && Date.now() - listing.at < LIST_TTL_MS) return listing.extensions;
  try {
    const extensions = await animeEngineRequest<AnimeEngineExtension[]>('/extensions', {
      timeoutMs: 10_000,
    });
    listing = { at: Date.now(), extensions };
  } catch {
    // Down: no anime sources listed, but a stored title still resolves below and reports why.
    listing = { at: Date.now(), extensions: listing?.extensions ?? [] };
  }
  return listing.extensions;
}

function infos(extensions: AnimeEngineExtension[]): AnimeEngineSourceInfo[] {
  return extensions.flatMap((extension) =>
    extension.sources.map((source) => ({ ...source, nsfw: extension.nsfw })),
  );
}

export async function getAnimeEngineSources(): Promise<AnimeSource[]> {
  return infos(await getAnimeEngineExtensions()).map((info) => sourceFor(info));
}

export async function getAnimeEngineSource(id: string): Promise<AnimeSource | undefined> {
  const engineId = id.slice(ANIME_ENGINE_PREFIX.length);
  const info = infos(await getAnimeEngineExtensions()).find((source) => source.id === engineId);
  return info ? sourceFor(info) : sources.get(id);
}

function sourceFor(info: AnimeEngineSourceInfo): AnimeSource {
  const source = createAnimeEngineSource(info);
  sources.set(source.id, source);
  return source;
}

/** The source list entries Discover shows beside installed extensions and Suwayomi's. */
export async function getAnimeEngineSourceSummaries() {
  return infos(await getAnimeEngineExtensions()).map((info) => ({
    id: `${ANIME_ENGINE_PREFIX}${info.id}`,
    name: info.name,
    lang: info.lang,
    base_url: info.baseUrl,
    isNSFW: info.nsfw,
    provider: 'anime-engine' as const,
    kind: 'anime' as const,
  }));
}
