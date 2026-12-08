import type { Manga } from './manga-data';

const NOISE_PATTERNS: RegExp[] = [
  /\b(official|fan\s*colored|colou?red|uncensored|censored|digital|webtoon|manhwa|manhua|novel|light\s*novel|raw|scan|remastered|full\s*color)\b/g,
  /\b(season|part|vol|volume|chapter|ch)\s*\.?\s*\d+\b/g,
];

/** Normalizes a title for cross-source matching, preserving non-Latin letters and digits. */
export function normalizeTitle(title: string): string {
  let out = title.toLowerCase();

  out = out.replace(/[[({][^\])}]*[\])}]/g, ' ');
  out = out.normalize('NFD').replace(/[̀-ͯ]/g, '');

  for (const pattern of NOISE_PATTERNS) {
    out = out.replace(pattern, ' ');
  }

  // Keep letters/digits in any script so CJK titles don't collapse to empty strings.
  out = out.replace(/[^\p{L}\p{N}]+/gu, ' ');

  return out.trim().replace(/\s+/g, ' ');
}

/** Sørensen–Dice coefficient over character bigrams (0–1). */
export function titleSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;

  const bigrams = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const gram = a.slice(i, i + 2);
    bigrams.set(gram, (bigrams.get(gram) ?? 0) + 1);
  }

  let shared = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const gram = b.slice(i, i + 2);
    const count = bigrams.get(gram) ?? 0;
    if (count > 0) {
      bigrams.set(gram, count - 1);
      shared++;
    }
  }

  return (2 * shared) / (a.length - 1 + b.length - 1);
}

export const DUPLICATE_THRESHOLD = 0.8;

export interface DuplicateMatch {
  manga: Manga;
  score: number;
  exact: boolean;
}

/** Returns in-library entries matching `title` above `DUPLICATE_THRESHOLD`, sorted best first. */
export function findLibraryDuplicates(
  title: string,
  library: Manga[],
  options: { excludeSource?: string; excludeSlug?: string } = {},
): DuplicateMatch[] {
  const normalized = normalizeTitle(title);
  if (!normalized) return [];

  const matches: DuplicateMatch[] = [];

  for (const manga of library) {
    if (!manga.inLibrary) continue;
    if (
      options.excludeSource &&
      manga.source === options.excludeSource &&
      manga.slug === options.excludeSlug
    ) {
      continue;
    }

    const candidate = normalizeTitle(manga.title);
    if (!candidate) continue;

    if (candidate === normalized) {
      matches.push({ manga, score: 1, exact: true });
      continue;
    }

    const score = titleSimilarity(normalized, candidate);
    if (score >= DUPLICATE_THRESHOLD) {
      matches.push({ manga, score, exact: false });
    }
  }

  return matches.sort((a, b) => b.score - a.score);
}
