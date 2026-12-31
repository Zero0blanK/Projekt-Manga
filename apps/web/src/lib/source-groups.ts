import { normalizeSourceLanguage, sourceLanguageName } from '@/lib/source-language';

export interface SourceOption {
  id: string;
  name: string;
  lang: string;
}

export interface SourceGroup {
  key: string;
  name: string;
  editions: SourceOption[];
}

/** Trailing "(EN)", "(pt-BR)" and the like, stripped so multi-language variants group cleanly. */
const LANGUAGE_SUFFIX = /\s*\(([a-z]{2,3}(?:[-_][a-z0-9]{2,4})?|all|multi)\)\s*$/i;

export function stripSourceLangSuffix(name: string): string {
  return name.replace(LANGUAGE_SUFFIX, '').trim() || name;
}

export function sourceGroupKey(name: string): string {
  return stripSourceLangSuffix(name)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

export function formatSourceLangCode(lang: string): string {
  const normalized = normalizeSourceLanguage(lang);
  if (normalized === 'all') return 'ALL';
  if (normalized === 'und') return '?';
  return normalized.toUpperCase();
}

function languageSortRank(lang: string): number {
  const normalized = normalizeSourceLanguage(lang);
  if (normalized === 'en') return 0;
  if (normalized.startsWith('en-')) return 1;
  if (normalized === 'all') return 2;
  return 3;
}

/**
 * Collapses installed sources sharing the same base name into one group while preserving
 * first-seen group order and placing English/multilingual editions first inside each group.
 */
export function groupSourcesByName(sources: readonly SourceOption[]): SourceGroup[] {
  const seenIds = new Set<string>();
  const map = new Map<string, SourceGroup>();
  const groups: SourceGroup[] = [];

  for (const source of sources) {
    if (seenIds.has(source.id)) continue;
    seenIds.add(source.id);

    const displayName = stripSourceLangSuffix(source.name);
    const key = sourceGroupKey(source.name) || source.id;
    let group = map.get(key);
    if (!group) {
      group = { key, name: displayName, editions: [] };
      map.set(key, group);
      groups.push(group);
    }
    group.editions.push(source);
  }

  for (const group of groups) {
    if (group.editions.length > 1) {
      group.editions.sort(
        (a, b) =>
          languageSortRank(a.lang) - languageSortRank(b.lang) ||
          sourceLanguageName(a.lang).localeCompare(sourceLanguageName(b.lang)) ||
          a.lang.localeCompare(b.lang) ||
          a.id.localeCompare(b.id),
      );
    }
  }

  return groups;
}

export function filterSourceGroups(
  groups: readonly SourceGroup[],
  rawQuery: string,
): SourceGroup[] {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return [...groups];
  return groups.flatMap((group) => {
    if (group.name.toLowerCase().includes(needle)) return [group];
    const matchedEditions = group.editions.filter((edition) =>
      `${edition.name} ${edition.lang} ${sourceLanguageName(edition.lang)}`
        .toLowerCase()
        .includes(needle),
    );
    if (matchedEditions.length === 0) return [];
    return [{ ...group, editions: matchedEditions }];
  });
}

export function summarizeSelectedSources(
  selectedIds: readonly string[],
  sources: readonly SourceOption[],
  emptyLabel = 'No match',
): string {
  const byId = new Map(sources.map((source) => [source.id, source]));
  const selected = selectedIds
    .map((id) => byId.get(id))
    .filter((source): source is SourceOption => source !== undefined);

  if (selected.length === 0) return emptyLabel;
  if (selected.length === 1) return `${selected[0].name} (${selected[0].lang})`;

  const keys = new Set(selected.map((source) => sourceGroupKey(source.name) || source.id));
  if (keys.size === 1) {
    const baseName = stripSourceLangSuffix(selected[0].name);
    if (selected.length <= 2) {
      return `${baseName} (${selected.map((source) => formatSourceLangCode(source.lang)).join(', ')})`;
    }
    return `${baseName} (${selected.length} langs)`;
  }
  return `${selected.length} sources`;
}
