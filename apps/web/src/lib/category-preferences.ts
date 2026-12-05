import { CONTENT_KIND_VALUES, type ContentKind } from '@projekt-manga/types';
import {
  actions,
  getAppState,
  type AppState,
  type SettingValue,
  type ShelfStatus,
} from '@/lib/app-store';
import { KIND_META } from '@/lib/content-kinds';

export const SHELF_ORDER: readonly ShelfStatus[] = [
  'reading',
  'completed',
  'on-hold',
  'plan',
  'dropped',
];

/** JSON map `Record<string, string>` keyed by `${kind}:${status}` -> custom display name. */
export const SHELF_LABEL_OVERRIDES_SETTING = 'shelfLabelOverrides';

/** JSON map `Record<string, ShelfStatus[]>` keyed by `kind` -> hidden built-in shelves. */
export const HIDDEN_SHELVES_SETTING = 'hiddenShelves';

/** Prefix for built-in shelf keys stored in update rules (intervals, include/exclude, mute). */
export const SHELF_RULE_PREFIX = 'shelf:';

export function shelfRuleKey(status: ShelfStatus): string {
  return `${SHELF_RULE_PREFIX}${status}`;
}

export function parseShelfRuleKey(key: string): ShelfStatus | null {
  if (!key.startsWith(SHELF_RULE_PREFIX)) return null;
  const candidate = key.slice(SHELF_RULE_PREFIX.length);
  return (SHELF_ORDER as readonly string[]).includes(candidate) ? (candidate as ShelfStatus) : null;
}

export function parseShelfLabelOverrides(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string' || !raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) out[key] = trimmed;
    }
  }
  return out;
}

export function parseHiddenShelves(raw: unknown): Partial<Record<ContentKind, ShelfStatus[]>> {
  if (typeof raw !== 'string' || !raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  const out: Partial<Record<ContentKind, ShelfStatus[]>> = {};
  for (const kind of CONTENT_KIND_VALUES) {
    const list = record[kind];
    if (!Array.isArray(list)) continue;
    const valid = [
      ...new Set(
        list.filter(
          (item): item is ShelfStatus =>
            typeof item === 'string' && (SHELF_ORDER as readonly string[]).includes(item),
        ),
      ),
    ];
    if (valid.length > 0) out[kind] = valid;
  }
  return out;
}

export function shelfDisplayLabel(
  kind: ContentKind,
  status: ShelfStatus,
  overrides: Record<string, string>,
): string {
  const custom = overrides[`${kind}:${status}`]?.trim();
  return custom || KIND_META[kind].shelfLabels[status];
}

export function visibleShelvesForKind(
  kind: ContentKind,
  settings?: Record<string, SettingValue> | null,
): Array<{ value: ShelfStatus; label: string; defaultLabel: string }> {
  const overrides = parseShelfLabelOverrides(settings?.[SHELF_LABEL_OVERRIDES_SETTING]);
  const hidden = new Set(parseHiddenShelves(settings?.[HIDDEN_SHELVES_SETTING])[kind] ?? []);
  return SHELF_ORDER.filter((status) => !hidden.has(status)).map((value) => ({
    value,
    label: shelfDisplayLabel(kind, value, overrides),
    defaultLabel: KIND_META[kind].shelfLabels[value],
  }));
}

export function hiddenShelvesForKind(
  kind: ContentKind,
  settings?: Record<string, SettingValue> | null,
): ShelfStatus[] {
  return parseHiddenShelves(settings?.[HIDDEN_SHELVES_SETTING])[kind] ?? [];
}

export function renameBuiltInShelf(kind: ContentKind, status: ShelfStatus, nextName: string): void {
  const overrides = parseShelfLabelOverrides(getAppState().settings[SHELF_LABEL_OVERRIDES_SETTING]);
  const trimmed = nextName.trim();
  const key = `${kind}:${status}`;
  const defaultLabel = KIND_META[kind].shelfLabels[status];
  if (!trimmed || trimmed === defaultLabel) {
    delete overrides[key];
  } else {
    overrides[key] = trimmed;
  }
  actions.setSetting(
    SHELF_LABEL_OVERRIDES_SETTING,
    Object.keys(overrides).length > 0 ? JSON.stringify(overrides) : '',
  );
}

export function hideBuiltInShelf(kind: ContentKind, status: ShelfStatus): void {
  const hidden = parseHiddenShelves(getAppState().settings[HIDDEN_SHELVES_SETTING]);
  const current = hidden[kind] ?? [];
  if (current.includes(status)) return;
  hidden[kind] = [...current, status];
  actions.setSetting(HIDDEN_SHELVES_SETTING, JSON.stringify(hidden));
}

export function restoreBuiltInShelves(kind: ContentKind): void {
  const hidden = parseHiddenShelves(getAppState().settings[HIDDEN_SHELVES_SETTING]);
  if (!hidden[kind]?.length) return;
  delete hidden[kind];
  actions.setSetting(
    HIDDEN_SHELVES_SETTING,
    Object.keys(hidden).length > 0 ? JSON.stringify(hidden) : '',
  );
}

type CategoryMembersSlice = Partial<Pick<AppState, 'categoryMembers' | 'categoryMembersByKind'>>;

/** Merges flat `categoryMembers` and every per-kind map in `categoryMembersByKind` into one
 * deduplicated map so update rules and muted-category checks cover all media kinds. */
export function combinedCategoryMembers(
  state: CategoryMembersSlice | null | undefined,
): Record<string, string[]> {
  const merged = new Map<string, Set<string>>();
  const addMap = (source: Record<string, string[]> | undefined) => {
    if (!source) return;
    for (const [name, ids] of Object.entries(source)) {
      if (!Array.isArray(ids)) continue;
      let bucket = merged.get(name);
      if (!bucket) {
        bucket = new Set<string>();
        merged.set(name, bucket);
      }
      for (const id of ids) bucket.add(id);
    }
  };
  addMap(state?.categoryMembers);
  const byKind = state?.categoryMembersByKind;
  if (byKind) {
    for (const kind of CONTENT_KIND_VALUES) {
      addMap(byKind[kind]);
    }
  }
  const out: Record<string, string[]> = {};
  for (const [name, ids] of merged.entries()) {
    out[name] = [...ids];
  }
  return out;
}

type RuleCategoriesSlice = Partial<
  Pick<AppState, 'settings' | 'customCategories' | 'categoriesByKind'>
>;

export type RuleCategoryOption = {
  key: string;
  label: string;
  isDefault: boolean;
};

function formatSharedShelfLabel(labels: string[]): string {
  const unique = [...new Set(labels)];
  if (unique.length === 1) return unique[0];
  const sharedPrefix = 'Plan to ';
  if (unique.every((label) => label.startsWith(sharedPrefix))) {
    return `${sharedPrefix}${unique.map((label) => label.slice(sharedPrefix.length)).join(' / ')}`;
  }
  return unique.join(' / ');
}

/** Ordered list of all active built-in shelves plus all custom categories across every kind. */
export function allRuleCategories(
  state: RuleCategoriesSlice | null | undefined,
): RuleCategoryOption[] {
  const settings = state?.settings;
  const overrides = parseShelfLabelOverrides(settings?.[SHELF_LABEL_OVERRIDES_SETTING]);
  const hiddenByKind = parseHiddenShelves(settings?.[HIDDEN_SHELVES_SETTING]);
  const items: RuleCategoryOption[] = [];

  for (const status of SHELF_ORDER) {
    const visibleKinds = CONTENT_KIND_VALUES.filter(
      (kind) => !(hiddenByKind[kind] ?? []).includes(status),
    );
    if (visibleKinds.length === 0) continue;
    const label = formatSharedShelfLabel(
      visibleKinds.map((kind) => shelfDisplayLabel(kind, status, overrides)),
    );
    items.push({ key: shelfRuleKey(status), label, isDefault: true });
  }

  const seenCustom = new Set<string>();
  const addCustom = (names: string[] | undefined) => {
    if (!names) return;
    for (const name of names) {
      if (!name || seenCustom.has(name)) continue;
      seenCustom.add(name);
      items.push({ key: name, label: name, isDefault: false });
    }
  };
  const byKind = state?.categoriesByKind;
  if (byKind) {
    for (const kind of CONTENT_KIND_VALUES) {
      addCustom(byKind[kind]);
    }
  }
  addCustom(state?.customCategories);

  return items;
}

export type MigrationDestination =
  { type: 'shelf'; status: ShelfStatus | null } | { type: 'category'; name: string };

/**
 * Moves titles to a new shelf (or uncategorized `null`) or custom category before deleting
 * their previous shelf/category. Any failing `setShelf` call rejects immediately so the
 * caller never deletes the source category/shelf on a partial or failed migration.
 */
export async function migrateTitlesDestination(
  mangaIds: string[],
  destination: MigrationDestination,
  kind: ContentKind,
  options: {
    setShelf: (mangaId: string, status: ShelfStatus | null) => Promise<void>;
    removeFromCategory?: string;
  },
): Promise<void> {
  const uniqueIds = [...new Set(mangaIds)];
  for (const mangaId of uniqueIds) {
    if (destination.type === 'shelf') {
      await options.setShelf(mangaId, destination.status);
      if (options.removeFromCategory) {
        actions.setCategoryMember(options.removeFromCategory, mangaId, false, kind);
      }
    } else {
      if (!options.removeFromCategory) {
        await options.setShelf(mangaId, null);
      }
      actions.setCategoryMember(destination.name, mangaId, true, kind);
      if (options.removeFromCategory && options.removeFromCategory !== destination.name) {
        actions.setCategoryMember(options.removeFromCategory, mangaId, false, kind);
      }
    }
  }
}
