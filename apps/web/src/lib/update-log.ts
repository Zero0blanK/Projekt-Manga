import type { UpdateLogEntry } from '@projekt-manga/api-client';
import { parseUpdateLogDetail, type UpdateLogDetail } from '@projekt-manga/types';

export type LoggedTitle = {
  key: string;
  latest: UpdateLogEntry;
  diagnostic: UpdateLogDetail | null;
  /** How many times this happened to this title. */
  times: number;
};

export type LogGroup = {
  key: string;
  /** Null for "found new chapters". */
  diagnostic: UpdateLogDetail | null;
  titles: LoggedTitle[];
  last: string;
};

export type SourceLog = { sourceId: string; problems: LogGroup[]; found: LogGroup | null };

/**
 * The log as one line per source and cause, failing sources first. A source that is down
 * writes a row for every title on every check, so the raw list is hundreds of copies of the
 * same failure. `entries` arrive newest first, and the groups and titles keep that order.
 */
export function groupUpdateLog(entries: UpdateLogEntry[]): SourceLog[] {
  const sources = new Map<string, Map<string, LogGroup>>();
  for (const entry of entries) {
    const diagnostic = entry.kind === 'ERROR' ? parseUpdateLogDetail(entry.detail) : null;
    const key = diagnostic ? `${diagnostic.category}:${diagnostic.reason}` : 'found';
    const groups = sources.get(entry.source_id) ?? new Map<string, LogGroup>();
    sources.set(entry.source_id, groups);
    const group = groups.get(key) ?? { key, diagnostic, titles: [], last: entry.created_at };
    groups.set(key, group);
    const titleKey = entry.manga_id ?? entry.message;
    const title = group.titles.find((item) => item.key === titleKey);
    if (title) title.times += 1;
    else group.titles.push({ key: titleKey, latest: entry, diagnostic, times: 1 });
  }
  return [...sources]
    .map(([sourceId, groups]) => ({
      sourceId,
      problems: [...groups.values()].filter((group) => group.diagnostic),
      found: groups.get('found') ?? null,
    }))
    .sort((a, b) => Number(b.problems.length > 0) - Number(a.problems.length > 0));
}
