import type { TrackerName } from '@projekt-manga/api-client';
import type { ExternalBackup, ExternalTracking } from './decode';

/** An installed source, as `getSources` lists it. */
export interface InstalledSource {
  id: string;
  name: string;
  lang: string;
}

export type SourceMatch =
  | { kind: 'matched'; sourceId: string }
  /** The name fits several installed sources (one per language) and nothing says which. */
  | { kind: 'ambiguous'; candidates: string[] }
  | { kind: 'unmatched' };

export interface ExternalSourceSummary {
  /** The backup's numeric source id, as a string. */
  id: string;
  name: string;
  titles: number;
  /** Titles marked in-library (`favorite: true`) for this source. */
  libraryTitles: number;
  /** Non-library titles (`favorite: false`, e.g. history-only) for this source. */
  nonLibraryTitles: number;
  match: SourceMatch;
}

/** Trailing "(EN)", "(pt-BR)" and the like, which the backup adds to some source names. */
const LANGUAGE_SUFFIX = /\s*\(([a-z]{2,3}(?:[-_][a-z0-9]{2,4})?|all|multi)\)\s*$/i;

/** Case, accents, spacing and punctuation never decide a match. */
export function normaliseSourceName(name: string): string {
  return name
    .replace(LANGUAGE_SUFFIX, '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

const normaliseLanguage = (lang: string) => lang.trim().toLowerCase().replace('_', '-');

/**
 * Of the sources that could be installed, the one a backup source most likely is: the same
 * name, and the backup's language suffix ("MangaDex (EN)") when several languages share
 * it. Null when none has the name.
 */
export function findInstallableSource<T extends { name: string; lang: string }>(
  name: string,
  available: readonly T[],
): T | null {
  const key = normaliseSourceName(name);
  if (!key) return null;
  const candidates = available.filter((source) => normaliseSourceName(source.name) === key);
  if (candidates.length <= 1) return candidates[0] ?? null;
  const hint = LANGUAGE_SUFFIX.exec(name)?.[1];
  const lang = hint ? normaliseLanguage(hint) : null;
  return (
    (lang && candidates.find((source) => normaliseLanguage(source.lang) === lang)) ||
    candidates.find((source) => ['all', 'multi'].includes(normaliseLanguage(source.lang))) ||
    candidates[0]
  );
}

/**
 * Matches one backup source to an installed source by normalised name. The language only
 * counts when the name repeats among installed sources: it is then read from a language
 * suffix on the backup's name ("MangaDex (EN)"). Without one the match is ambiguous, for the
 * reader to settle.
 */
export function matchSource(name: string, installed: InstalledSource[]): SourceMatch {
  const key = normaliseSourceName(name);
  if (!key) return { kind: 'unmatched' };
  const candidates = installed.filter((source) => normaliseSourceName(source.name) === key);
  if (candidates.length === 0) return { kind: 'unmatched' };
  if (candidates.length === 1) return { kind: 'matched', sourceId: candidates[0].id };
  const hint = LANGUAGE_SUFFIX.exec(name)?.[1];
  if (hint) {
    const lang = normaliseLanguage(hint);
    const byLanguage = candidates.filter((source) => normaliseLanguage(source.lang) === lang);
    if (byLanguage.length === 1) return { kind: 'matched', sourceId: byLanguage[0].id };
  }
  return { kind: 'ambiguous', candidates: candidates.map((source) => source.id) };
}

/**
 * Picks the initial installed source for a backup source match:
 * - exact match -> that source
 * - multi-language match (`ambiguous`) -> defaults to English (`en` / `en-*`) when installed,
 *   otherwise leaves it unset for the reader to choose.
 */
export function defaultMatchChoice(
  match: SourceMatch,
  installed: readonly InstalledSource[],
): string | null {
  if (match.kind === 'matched') return match.sourceId;
  if (match.kind !== 'ambiguous') return null;
  const candidates = match.candidates
    .map((id) => installed.find((source) => source.id === id))
    .filter((source): source is InstalledSource => source !== undefined);
  const exactEnglish = candidates.find((source) => normaliseLanguage(source.lang) === 'en');
  if (exactEnglish) return exactEnglish.id;
  const regionalEnglish = candidates.find((source) =>
    normaliseLanguage(source.lang).startsWith('en-'),
  );
  return regionalEnglish?.id ?? null;
}

/** Every source the backup's titles use, with its match. A title whose source has no
 * `backupSources` entry is listed under its bare id, which never matches. */
export function summariseSources(
  backup: ExternalBackup,
  installed: InstalledSource[],
): ExternalSourceSummary[] {
  const names = new Map(backup.sources.map((source) => [source.id, source.name]));
  const counts = new Map<string, { total: number; library: number; nonLibrary: number }>();
  for (const manga of backup.manga) {
    const entry = counts.get(manga.source) ?? { total: 0, library: 0, nonLibrary: 0 };
    entry.total += 1;
    if (manga.favorite) entry.library += 1;
    else entry.nonLibrary += 1;
    counts.set(manga.source, entry);
  }
  return [...counts.entries()]
    .map(([id, count]) => {
      const name = names.get(id) ?? '';
      return {
        id,
        name: name || `Unknown source ${id}`,
        titles: count.total,
        libraryTitles: count.library,
        nonLibraryTitles: count.nonLibrary,
        match: name ? matchSource(name, installed) : ({ kind: 'unmatched' } as const),
      };
    })
    .sort((a, b) => b.titles - a.titles || a.name.localeCompare(b.name));
}

/** The backup's tracker ids (`TrackerManager`) to this app's tracker names. */
export const EXTERNAL_TRACKERS: Readonly<Record<number, TrackerName>> = {
  1: 'MYANIMELIST',
  2: 'ANILIST',
  3: 'KITSU',
  4: 'SHIKIMORI',
  5: 'BANGUMI',
  6: 'KOMGA',
  7: 'MANGAUPDATES',
  8: 'KAVITA',
};

/** The self-hosted trackers keep their series id in the tracking URL
 * (`…/api/v1/series/<id>`), not in the backup's numeric media id. */
function seriesIdFromUrl(url: string): string | null {
  const match = /\/series\/([A-Za-z0-9_-]{1,64})\/?(?:[?#].*)?$/i.exec(url.trim());
  return match?.[1] ?? null;
}

/** A tracking row from the backup as this app's tracker link, or null when it cannot be one. */
export function mapTracking(
  tracking: ExternalTracking,
): { tracker: TrackerName; tracker_media_id: string } | null {
  const tracker = EXTERNAL_TRACKERS[tracking.syncId];
  if (!tracker) return null;
  const numeric = /^[1-9]\d{0,18}$/.test(tracking.mediaId) ? tracking.mediaId : null;
  const mediaId =
    tracker === 'KOMGA'
      ? seriesIdFromUrl(tracking.trackingUrl)
      : tracker === 'KAVITA'
        ? (seriesIdFromUrl(tracking.trackingUrl) ?? numeric)
        : numeric;
  return mediaId ? { tracker, tracker_media_id: mediaId } : null;
}

/** The backup's SManga status codes to this app's statuses. */
export function mapStatus(status: number): string {
  switch (status) {
    case 1:
      return 'ONGOING';
    case 2:
    case 4: // publishing finished
      return 'COMPLETED';
    case 5:
      return 'CANCELLED';
    case 6:
      return 'HIATUS';
    default:
      return 'UNKNOWN';
  }
}
