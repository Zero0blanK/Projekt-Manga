import type { Source } from '@projekt-manga/types';
import { getInstalledSandboxedSource } from './sandboxedSourceRegistry.service.js';
import { getSuwayomiSource, isSuwayomiSourceId } from './suwayomi/registry.js';
import { getAnimeEngineSource, isAnimeEngineSourceId } from './animeEngine/registry.js';
import { getTorrentSource, isTorrentSourceId } from './torrent/registry.js';

/** The source with this id: a connected Suwayomi server's (ids starting `suwayomi-`, which
 * no extension may use), the anime engine's (`aniyomi-`), a configured torrent indexer's
 * (`torrent-`), or an installed extension's. The one lookup every source call and
 * download goes through. */
export async function resolveSource(sourceId: string): Promise<Source | undefined> {
  if (isSuwayomiSourceId(sourceId)) return getSuwayomiSource(sourceId);
  if (isAnimeEngineSourceId(sourceId)) return getAnimeEngineSource(sourceId);
  if (isTorrentSourceId(sourceId)) return getTorrentSource(sourceId);
  return getInstalledSandboxedSource(sourceId);
}
