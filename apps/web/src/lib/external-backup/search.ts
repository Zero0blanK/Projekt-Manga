import type { Mangas } from '@projekt-manga/types';
import {
  bestTitleMatch,
  findInSourceOrder,
  type FoundTitle,
  type SearchSource,
} from '@/lib/title-match';
import type { ExternalBackup } from './decode';
import type { SourceKeys } from './payload';

export { bestTitleMatch };
export type { FoundTitle, SearchSource };

export interface TitleSearchResult {
  /** Backup manga index → where it was found. */
  found: Map<number, FoundTitle>;
  /** Backup manga indexes searched in every listed source without a match. */
  missing: number[];
  /** Installed source ids that failed at least one search. */
  failedSources: string[];
}

export interface TitleSearchProgress {
  done: number;
  total: number;
  title?: string;
  found?: number;
}

/** Titles searched at once. Each source's own rate limit still spaces its requests. */
const CONCURRENCY = 3;

/** Whether a matched source requires live search to obtain a valid engine ID (legacy Suwayomi
 * uses server-local integer IDs rather than URL-derived slugs). */
export function needsLiveSuwayomiSearch(
  sourceId: string | null | undefined,
  url: string,
  keys: SourceKeys | undefined,
): boolean {
  if (!sourceId || !sourceId.startsWith('suwayomi-')) return false;
  return !(keys?.supported && Boolean(keys.manga.get(url)));
}

/**
 * For each library title whose backup source has no direct match — or whose matched legacy
 * Suwayomi source could not resolve its URL to an integer ID — searches the listed installed
 * sources by the title's name, in the listed order, and stops at the first source with a close
 * enough result. A source that fails is treated as not having the title, so the next one is tried.
 */
export async function findTitlesInSources(
  backup: ExternalBackup,
  direct: ReadonlyMap<string, string | null>,
  orders: ReadonlyMap<string, readonly string[]>,
  search: SearchSource,
  options: {
    signal?: AbortSignal;
    keys?: ReadonlyMap<string, SourceKeys>;
    /** Explicit subset of backup manga indexes to search (used when retrying unresolved titles). */
    indexes?: readonly number[];
    onProgress?: (progress: TitleSearchProgress) => void;
    onMatch?: (index: number, match: FoundTitle) => void | Promise<void>;
  } = {},
): Promise<TitleSearchResult> {
  const queue = options.indexes
    ? options.indexes.filter((index) => {
        const title = backup.manga[index];
        if (!title || !title.title.trim()) return false;
        return (orders.get(title.source) ?? []).length > 0;
      })
    : backup.manga.flatMap((title, index) => {
        if (!title.favorite || !title.title.trim()) return [];
        const mapped = direct.get(title.source);
        const shouldSearch =
          !mapped || needsLiveSuwayomiSearch(mapped, title.url, options.keys?.get(title.source));
        if (!shouldSearch) return [];
        return (orders.get(title.source) ?? []).length ? [index] : [];
      });
  const found = new Map<number, FoundTitle>();
  const missing: number[] = [];
  const failed = new Set<string>();
  // Duplicate titles in one backup share their searches.
  const cache = new Map<string, Promise<Mangas[] | null>>();
  const lookup = (sourceId: string, query: string) => {
    const key = `${sourceId}\0${query}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = search(sourceId, query, options.signal).catch(() => {
        options.signal?.throwIfAborted();
        failed.add(sourceId);
        return null;
      });
      cache.set(key, pending);
    }
    return pending;
  };

  let next = 0;
  let done = 0;
  options.onProgress?.({ done, total: queue.length, found: 0 });
  const worker = async () => {
    while (next < queue.length) {
      const index = queue[next++];
      const title = backup.manga[index];
      const query = title.title.trim();
      options.onProgress?.({ done, total: queue.length, title: query, found: found.size });
      const match = await findInSourceOrder(
        query,
        orders.get(title.source) ?? [],
        lookup,
        options.signal,
      );
      if (match) {
        found.set(index, match);
        if (options.onMatch) {
          await options.onMatch(index, match);
        }
      } else {
        missing.push(index);
      }
      done += 1;
      options.onProgress?.({ done, total: queue.length, title: query, found: found.size });
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  return { found, missing: missing.sort((a, b) => a - b), failedSources: [...failed] };
}
