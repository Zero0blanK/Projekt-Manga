import type { FilterValue, MangaFilter } from '@projekt-manga/types';

/**
 * Maps Aniyomi `AnimeFilter` DTOs returned by `projektmanga-anime-engine`
 * (`GET /sources/{id}/filters`) into Projekt Manga's `MangaFilter[]` contract and converts
 * chosen filter values back into change records for `POST /sources/{id}/search`.
 *
 * Compatible with the same positional filter model as Suwayomi (`f0`, `f1`, ...).
 */

export type AnimeEngineTriState = 'IGNORE' | 'INCLUDE' | 'EXCLUDE';

export type AnimeEngineFilterDto =
  | { type: 'header' | 'separator'; name: string }
  | { type: 'select'; name: string; values: string[]; default?: number }
  | { type: 'text'; name: string; default?: string }
  | { type: 'checkbox'; name: string; default?: boolean }
  | { type: 'tristate'; name: string; default?: AnimeEngineTriState | number }
  | {
      type: 'sort';
      name: string;
      values: string[];
      default?: { index: number; ascending: boolean } | null;
    }
  | { type: 'group'; name: string; filters: AnimeEngineFilterDto[] };

export interface AnimeEngineFilterChange {
  position: number;
  selectState?: number;
  textState?: string;
  checkBoxState?: boolean;
  triState?: AnimeEngineTriState;
  sortState?: { index: number; ascending: boolean };
  groupChange?: AnimeEngineFilterChange;
}

const key = (position: number) => `f${position}`;

function normalizeTriDefault(value: AnimeEngineTriState | number | undefined): AnimeEngineTriState {
  if (value === 'INCLUDE' || value === 1) return 'INCLUDE';
  if (value === 'EXCLUDE' || value === 2) return 'EXCLUDE';
  return 'IGNORE';
}

function groupKind(children: AnimeEngineFilterDto[]): 'multi' | 'tri-state' | null {
  if (children.some((child) => child.type === 'tristate')) return 'tri-state';
  if (children.some((child) => child.type === 'checkbox')) return 'multi';
  return null;
}

export function toAnimeMangaFilters(filters: AnimeEngineFilterDto[]): MangaFilter[] {
  const out: MangaFilter[] = [];
  filters.forEach((filter, position) => {
    const label = filter.name || `Filter ${position + 1}`;
    switch (filter.type) {
      case 'select':
        out.push({
          label,
          value: key(position),
          type: 'select',
          options: filter.values.map((value, index) => ({ label: value, value: String(index) })),
        });
        break;
      case 'text':
        out.push({ label, value: key(position), type: 'input' });
        break;
      case 'checkbox':
        out.push({
          label,
          value: key(position),
          type: 'checkbox',
          options: [{ label, value: '0' }],
        });
        break;
      case 'tristate':
        out.push({
          label,
          value: key(position),
          type: 'tri-state',
          options: [{ label, value: '0' }],
        });
        break;
      case 'sort':
        out.push({
          label,
          value: key(position),
          type: 'select',
          options: filter.values.flatMap((value, index) => [
            { label: `${value} ↓`, value: `${index}:desc` },
            { label: `${value} ↑`, value: `${index}:asc` },
          ]),
        });
        break;
      case 'group': {
        const kind = groupKind(filter.filters);
        if (kind) {
          out.push({
            label,
            value: key(position),
            type: kind,
            options: filter.filters.flatMap((child, index) =>
              child.type === 'checkbox' || child.type === 'tristate'
                ? [{ label: child.name || `Option ${index + 1}`, value: String(index) }]
                : [],
            ),
          });
        }
        filter.filters.forEach((child, index) => {
          const childKey = `${key(position)}.${index}`;
          const childLabel = filter.name
            ? `${label} · ${child.name || `Option ${index + 1}`}`
            : child.name || `Option ${index + 1}`;
          if (child.type === 'select') {
            out.push({
              label: childLabel,
              value: childKey,
              type: 'select',
              options: child.values.map((v, i) => ({ label: v, value: String(i) })),
            });
          } else if (child.type === 'text') {
            out.push({ label: childLabel, value: childKey, type: 'input' });
          } else if (child.type === 'sort') {
            out.push({
              label: childLabel,
              value: childKey,
              type: 'select',
              options: child.values.flatMap((v, i) => [
                { label: `${v} ↓`, value: `${i}:desc` },
                { label: `${v} ↑`, value: `${i}:asc` },
              ]),
            });
          }
        });
        break;
      }
    }
  });
  return out;
}

const asStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

function triSelection(value: FilterValue | undefined): { include: string[]; exclude: string[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { include: asStrings(value), exclude: [] };
  }
  return { include: asStrings(value.include), exclude: asStrings(value.exclude) };
}

function desiredTri(
  id: string,
  selection: { include: string[]; exclude: string[] },
): AnimeEngineTriState {
  if (selection.exclude.includes(id)) return 'EXCLUDE';
  if (selection.include.includes(id)) return 'INCLUDE';
  return 'IGNORE';
}

export function toAnimeFilterChanges(
  filters: AnimeEngineFilterDto[],
  values: Record<string, FilterValue> = {},
): AnimeEngineFilterChange[] {
  const changes: AnimeEngineFilterChange[] = [];
  filters.forEach((filter, position) => {
    if (filter.type === 'group') {
      const groupVal = values[key(position)];
      const kind = groupKind(filter.filters);
      if (kind && groupVal !== undefined) {
        const selection =
          kind === 'multi' ? { include: asStrings(groupVal), exclude: [] } : triSelection(groupVal);
        filter.filters.forEach((child, index) => {
          const state = desiredTri(String(index), selection);
          if (child.type === 'checkbox') {
            const checked = state === 'INCLUDE';
            if (checked !== Boolean(child.default)) {
              changes.push({ position, groupChange: { position: index, checkBoxState: checked } });
            }
          } else if (child.type === 'tristate' && state !== normalizeTriDefault(child.default)) {
            changes.push({ position, groupChange: { position: index, triState: state } });
          }
        });
      }
      filter.filters.forEach((child, index) => {
        const nestedVal = values[`${key(position)}.${index}`];
        if (nestedVal === undefined) return;
        if (child.type === 'select') {
          const idx = Number(nestedVal);
          if (Number.isInteger(idx) && idx >= 0 && idx < child.values.length) {
            if (idx !== (child.default ?? 0)) {
              changes.push({ position, groupChange: { position: index, selectState: idx } });
            }
          }
        } else if (child.type === 'text') {
          if (typeof nestedVal === 'string' && nestedVal !== (child.default ?? '')) {
            changes.push({
              position,
              groupChange: { position: index, textState: nestedVal.slice(0, 500) },
            });
          }
        } else if (child.type === 'sort') {
          const match = typeof nestedVal === 'string' ? /^(\d+):(asc|desc)$/.exec(nestedVal) : null;
          if (!match) return;
          const idx = Number(match[1]);
          const ascending = match[2] === 'asc';
          if (idx >= child.values.length) return;
          if (child.default?.index === idx && child.default.ascending === ascending) return;
          changes.push({
            position,
            groupChange: { position: index, sortState: { index: idx, ascending } },
          });
        }
      });
      return;
    }
    const value = values[key(position)];
    if (value === undefined) return;
    switch (filter.type) {
      case 'select': {
        const index = Number(value);
        if (Number.isInteger(index) && index >= 0 && index < filter.values.length) {
          if (index !== (filter.default ?? 0)) changes.push({ position, selectState: index });
        }
        break;
      }
      case 'text':
        if (typeof value === 'string' && value !== (filter.default ?? '')) {
          changes.push({ position, textState: value.slice(0, 500) });
        }
        break;
      case 'checkbox': {
        const checked = value === true || asStrings(value).includes('0');
        if (checked !== Boolean(filter.default)) changes.push({ position, checkBoxState: checked });
        break;
      }
      case 'tristate': {
        const state = desiredTri('0', triSelection(value));
        if (state !== normalizeTriDefault(filter.default)) {
          changes.push({ position, triState: state });
        }
        break;
      }
      case 'sort': {
        const match = typeof value === 'string' ? /^(\d+):(asc|desc)$/.exec(value) : null;
        if (!match) break;
        const index = Number(match[1]);
        const ascending = match[2] === 'asc';
        if (index >= filter.values.length) break;
        if (filter.default?.index === index && filter.default.ascending === ascending) break;
        changes.push({ position, sortState: { index, ascending } });
        break;
      }
    }
  });
  return changes;
}
