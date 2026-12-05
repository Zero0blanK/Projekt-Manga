'use client';

import type { MangaFilter } from '@projekt-manga/types';
import { useProfilePreference } from './profile-preferences';

const LANG_CODE_RE = /^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;

/** Splits a stored preference (`'all'`, `'en'`, or `'en,ja'`) into selected language codes. */
export function parseDisplayLanguageList(value: unknown): string[] {
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (
        typeof item === 'string' &&
        item !== 'all' &&
        LANG_CODE_RE.test(item) &&
        !out.includes(item)
      ) {
        out.push(item);
      }
    }
    return out;
  }
  if (typeof value !== 'string' || !value || value === 'all') return [];
  const out: string[] = [];
  for (const part of value.split(',')) {
    const trimmed = part.trim();
    if (trimmed && trimmed !== 'all' && LANG_CODE_RE.test(trimmed) && !out.includes(trimmed)) {
      out.push(trimmed);
    }
  }
  return out;
}

/** Encodes a selected language list back into the persisted preference string (`'all'` when empty). */
export function formatDisplayLanguageValue(languages: readonly string[]): string {
  const unique = parseDisplayLanguageList(languages);
  return unique.length === 0 ? 'all' : unique.join(',');
}

/** Toggles one language code in/out of the stored preference; empty falls back to `'all'`. */
export function toggleDisplayLanguage(current: string, code: string): string {
  if (code === 'all') return 'all';
  const list = parseDisplayLanguageList(current);
  const next = list.includes(code) ? list.filter((item) => item !== code) : [...list, code];
  return formatDisplayLanguageValue(next);
}

function parseLanguage(value: unknown): string {
  return formatDisplayLanguageValue(parseDisplayLanguageList(value));
}

export function useSourceDisplayLanguage(sourceId: string | null) {
  return useProfilePreference(
    `sourceDisplayLanguage:${encodeURIComponent(sourceId ?? '')}`,
    parseLanguage,
    'all',
  );
}

export function sourceLanguageFilter(filters: MangaFilter[]) {
  return filters.find(
    (filter) =>
      filter.value === 'language' && (filter.type === 'select' || filter.type === 'multi'),
  );
}

export function sourceLanguageValues(
  filters: MangaFilter[],
  language: string,
): { language?: string | string[] } {
  const filter = sourceLanguageFilter(filters);
  if (!filter) return {};
  const selected = parseDisplayLanguageList(language).filter((code) =>
    filter.options?.some((option) => option.value === code),
  );
  if (selected.length === 0) return {};
  if (selected.length === 1) return { language: selected[0] };
  return { language: filter.type === 'multi' ? selected : selected[0] };
}
