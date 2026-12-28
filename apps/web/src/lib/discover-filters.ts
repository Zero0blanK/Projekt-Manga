import { sourceLanguageName } from './source-language';
import type { ExtensionStatusFilter } from './extension-status';

/** The Discover filter bar's choices, shared by Installed sources and Extensions. */
export type DiscoverFilters = {
  /** A language group (`en`, `multi`…), or '' for every language. */
  language: string;
  /** Where sources come from: `repo:<repository id>`, `engine:<repository address>`, or ''
   * for everywhere. */
  origin: string;
  rating: '' | 'safe' | 'mixed' | 'nsfw';
  /** Only sources whose last request failed (Installed sources). */
  health: '' | 'failing';
  /** Extension lifecycle/trust status filter (Extensions tab). */
  status?: ExtensionStatusFilter;
};

export const EMPTY_DISCOVER_FILTERS: DiscoverFilters = {
  language: '',
  origin: '',
  rating: '',
  health: '',
  status: '',
};

const RATINGS = new Set(['safe', 'mixed', 'nsfw']);
const STATUSES = new Set(['attention', 'update', 'installed', 'available']);

/** The filters kept in the page's URL, so Back from a source returns to them. `prefix`
 * keeps the two tabs' filters apart. */
export function readDiscoverFilters(params: URLSearchParams, prefix = ''): DiscoverFilters {
  const rating = params.get(`${prefix}rating`) ?? '';
  const status = params.get(`${prefix}status`) ?? '';
  return {
    language: params.get(`${prefix}lang`) ?? '',
    // `suwayomi` was the one origin for every engine source, before each repository had its own.
    origin: params.get(`${prefix}from`) === 'suwayomi' ? '' : (params.get(`${prefix}from`) ?? ''),
    rating: RATINGS.has(rating) ? (rating as DiscoverFilters['rating']) : '',
    health: params.get(`${prefix}health`) === 'failing' ? 'failing' : '',
    status: STATUSES.has(status) ? (status as ExtensionStatusFilter) : '',
  };
}

export function writeDiscoverFilters(
  params: URLSearchParams,
  filters: DiscoverFilters,
  prefix = '',
): void {
  const values = {
    lang: filters.language,
    from: filters.origin,
    rating: filters.rating,
    health: filters.health,
    status: filters.status ?? '',
  };
  for (const [name, value] of Object.entries(values)) {
    if (value) params.set(`${prefix}${name}`, value);
    else params.delete(`${prefix}${name}`);
  }
}

/** The extension engine's sources from one repository ('' when the server doesn't say). */
export const engineOrigin = (repo: string | null | undefined) => `engine:${repo ?? ''}`;
export const isEngineOrigin = (origin: string) => origin.startsWith('engine:');
/** The repository address an engine origin names, or null for any other origin. */
export const engineOriginRepo = (origin: string) =>
  isEngineOrigin(origin) ? origin.slice('engine:'.length) : null;
export const repositoryOrigin = (repositoryId: string) => `repo:${repositoryId}`;
/** The repository an origin names, or null for an engine repository or everywhere. */
export const originRepositoryId = (origin: string) =>
  origin.startsWith('repo:') ? origin.slice('repo:'.length) : null;

/** Multilingual first, then English, then every other language by name. */
export function compareLanguageGroups(a: string, b: string): number {
  // `sourceLanguageGroup` names the multilingual group `multi`.
  const rank = (group: string) =>
    group === 'multi' || group === 'all' ? 0 : group === 'en' ? 1 : 2;
  return rank(a) - rank(b) || sourceLanguageName(a).localeCompare(sourceLanguageName(b));
}
