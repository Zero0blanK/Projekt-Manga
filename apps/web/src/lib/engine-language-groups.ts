import type { DisplaySource } from '@/lib/manga-data';
import { sourceLanguageGroup } from '@/lib/source-language';

/**
 * A multilingual extension from the extension engine installs one source per language,
 * all with the extension's name ("MangaDex" in English, in Japanese…). Installed sources
 * shows them as one card, in the language chosen under the card's Display languages,
 * rather than one card per language.
 */

/** Which of an extension's languages each card shows: group key → selected source id(s).
 * Empty array / missing key defaults to Multilingual. Accepts a legacy single string too. */
export type EngineLanguageChoices = Record<string, string | string[]>;

export function selectedEngineLanguageIds(
  choices: EngineLanguageChoices,
  groupKey: string,
): string[] {
  const raw = choices[groupKey];
  if (typeof raw === 'string' && raw) return [raw];
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string' && item.length > 0);
  }
  return [];
}

export function toggleEngineLanguageChoice(
  choices: EngineLanguageChoices,
  groupKey: string,
  sourceId: string,
): EngineLanguageChoices {
  const current = selectedEngineLanguageIds(choices, groupKey);
  const next = current.includes(sourceId)
    ? current.filter((id) => id !== sourceId)
    : [...current, sourceId];
  if (next.length === 0) {
    const rest = { ...choices };
    delete rest[groupKey];
    return rest;
  }
  return { ...choices, [groupKey]: next };
}

export function clearEngineLanguageChoice(
  choices: EngineLanguageChoices,
  groupKey: string,
): EngineLanguageChoices {
  if (!(groupKey in choices)) return choices;
  const rest = { ...choices };
  delete rest[groupKey];
  return rest;
}

export const parseEngineLanguageChoices = (value: unknown): EngineLanguageChoices => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: EngineLanguageChoices = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string' && v) {
      out[k] = [v];
    } else if (Array.isArray(v)) {
      const ids = v.filter((item): item is string => typeof item === 'string' && item.length > 0);
      if (ids.length > 0) out[k] = [...new Set(ids)];
    }
  }
  return out;
};

/** The extension an engine source belongs to, by its name. */
export const engineGroupKey = (source: Pick<DisplaySource, 'name'>) =>
  source.name.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * The engine's sources with each extension's languages folded into one: the first selected
 * language (if any), else the reader's own language, else its first. With a language filter
 * on, only that language's sources are candidates. `languagesOf` gives every language of that
 * extension, and `selectedOf` gives the explicitly selected edition ids (empty = Multilingual).
 */
export function collapseEngineLanguages(
  sources: readonly DisplaySource[],
  choices: EngineLanguageChoices,
  options: { language?: string; preferredLanguage?: string } = {},
): {
  sources: DisplaySource[];
  languagesOf: Map<string, DisplaySource[]>;
  selectedOf: Map<string, string[]>;
} {
  const groups = new Map<string, DisplaySource[]>();
  for (const source of sources) {
    if (source.provider !== 'suwayomi') continue;
    const key = engineGroupKey(source);
    groups.set(key, [...(groups.get(key) ?? []), source]);
  }

  const preferred = (options.preferredLanguage ?? '').toLowerCase().split('-')[0];
  const shown: DisplaySource[] = [];
  const languagesOf = new Map<string, DisplaySource[]>();
  const selectedOf = new Map<string, string[]>();
  for (const source of sources) {
    const members = source.provider === 'suwayomi' ? groups.get(engineGroupKey(source)) : null;
    if (!members || members.length < 2) {
      shown.push(source);
      continue;
    }
    // Each group is placed once, where its first source was.
    if (members[0] !== source) continue;
    const key = engineGroupKey(source);
    // A grouped extension is multilingual: that filter keeps all of its languages.
    const candidates =
      options.language && options.language !== 'multi'
        ? members.filter((member) => sourceLanguageGroup(member.lang) === options.language)
        : members;
    if (candidates.length === 0) continue;
    const selectedIds = selectedEngineLanguageIds(choices, key).filter((id) =>
      members.some((member) => member.id === id),
    );
    const chosen = candidates.find((member) => selectedIds.includes(member.id));
    const inPreferred = preferred
      ? candidates.find((member) => member.lang.toLowerCase().split('-')[0] === preferred)
      : undefined;
    const pick = chosen ?? inPreferred ?? candidates[0];
    shown.push(pick);
    languagesOf.set(pick.id, members);
    selectedOf.set(pick.id, selectedIds);
  }
  return { sources: shown, languagesOf, selectedOf };
}
