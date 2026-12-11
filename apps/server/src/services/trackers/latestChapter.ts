import axios from 'axios';
import { normalizeName } from '../animeMetadata.service.js';
import { yearOf, type TrackerMediaSearchResult } from './tracker.interface.js';

/**
 * The newest chapter of manga still running, from MangaUpdates: no tracker gives a chapter
 * count before a series ends. Public API, no account. Best effort: whatever fails or isn't
 * a sure match is left without one.
 */
const API = 'https://api.mangaupdates.com/v1/series';
const OPTIONS = { timeout: 3_000, proxy: false } as const;

interface Hit {
  hit_title?: string | null;
  record?: {
    series_id: number;
    title?: string | null;
    type?: string | null;
    year?: string | null;
  } | null;
}

const isNovel = (type: string | null | undefined) => /novel/i.test(type ?? '');
// MangaUpdates names a novel after its manga: "Solo Leveling (Novel)".
const nameOf = (title: string | null | undefined) =>
  normalizeName((title ?? '').replace(/\(novel\)\s*$/i, ''));

/** The MangaUpdates series for a tracker's entry: same name, same medium, same year or next to it. */
function seriesFor(result: TrackerMediaSearchResult, hits: Hit[]): number | undefined {
  const name = nameOf(result.title);
  return hits.find(({ hit_title, record }) => {
    if (!record || !name || (nameOf(record.title) !== name && nameOf(hit_title) !== name))
      return false;
    if (isNovel(record.type) !== isNovel(result.format)) return false;
    const year = yearOf(record.year);
    return !year || !result.start_year || Math.abs(year - result.start_year) <= 1;
  })?.record?.series_id;
}

export async function withLatestChapters(
  results: TrackerMediaSearchResult[],
  query: string,
  fromMangaUpdates: boolean,
): Promise<TrackerMediaSearchResult[]> {
  if (results.every((result) => result.total_units)) return results;
  let hits: Hit[] = [];
  if (!fromMangaUpdates) {
    try {
      const response = await axios.post(`${API}/search`, { search: query, perpage: 25 }, OPTIONS);
      hits = response.data?.results ?? [];
    } catch {
      return results;
    }
  }
  return Promise.all(
    results.map(async (result) => {
      if (result.total_units) return result;
      const id = fromMangaUpdates ? result.tracker_media_id : seriesFor(result, hits);
      if (!id) return result;
      try {
        const { data } = await axios.get(`${API}/${encodeURIComponent(id)}`, OPTIONS);
        return { ...result, latest_unit: data?.latest_chapter || undefined };
      } catch {
        return result;
      }
    }),
  );
}
