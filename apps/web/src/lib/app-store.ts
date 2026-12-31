import { useEffect, useSyncExternalStore } from 'react';
import { CONTENT_KIND_VALUES, type ContentKind } from '@projekt-manga/types';
import { toContentKind } from '@/lib/content-kinds';
import { DEFAULT_CATEGORY_KIND } from '@/lib/category-names';
import { APP_STATE_STORAGE_KEY } from '@/lib/theme';

export { categoriesForKind, categoryKey, categoryMembersForKind } from '@/lib/category-names';

/* ------------------------------------------------------------------ types */

export type ShelfStatus = 'reading' | 'completed' | 'on-hold' | 'plan' | 'dropped';

export const SHELF_OPTIONS: Array<{ value: ShelfStatus; label: string }> = [
  { value: 'reading', label: 'Reading' },
  { value: 'completed', label: 'Completed' },
  { value: 'on-hold', label: 'On Hold' },
  { value: 'plan', label: 'Plan to Read' },
  { value: 'dropped', label: 'Dropped' },
];

/** Shared with the Settings > Reader panel's "Page layout" select. */
export const PAGE_LAYOUTS = ['Two-page spread', 'Single page', 'Long strip'] as const;
export type PageLayout = (typeof PAGE_LAYOUTS)[number];

/** Every persisted preference value. Numbers are kept as numbers rather than stringified
 * so sliders (reader brightness) and counters (pages to preload) round-trip cleanly. */
export type SettingValue = string | boolean | number;

export type AppState = {
  settings: Record<string, SettingValue>;
  /** Library display: covers with titles below, covers with titles on them, or rows. */
  view: 'grid' | 'compact' | 'list';
  sort: 'latest' | 'title' | 'rating' | 'progress' | 'lastRead';
  sortDir: 'asc' | 'desc';
  /** The current identity's default-kind library categories, e.g. "Favorites". Kept in sync
   * with `categoriesByKind[DEFAULT_CATEGORY_KIND]` for callers that predate media kinds. */
  customCategories: string[];
  /** Category name -> title ids for the default kind. Kept in sync with `categoryMembersByKind`. */
  categoryMembers: Record<string, string[]>;
  /** Categories scoped by media kind. Two kinds can share a name without colliding. */
  categoriesByKind: Record<ContentKind, string[]>;
  /** Per-kind map of category name -> title ids. */
  categoryMembersByKind: Record<ContentKind, Record<string, string[]>>;
  /** Categories an older version kept in this browser, until they reach the server. */
  pendingCategoryImport?: LocalCategories;
};

type LocalCategories = Pick<AppState, 'customCategories' | 'categoryMembers'>;

function emptyCategoriesByKind(): Record<ContentKind, string[]> {
  return Object.fromEntries(CONTENT_KIND_VALUES.map((kind) => [kind, [] as string[]])) as Record<
    ContentKind,
    string[]
  >;
}

function emptyCategoryMembersByKind(): Record<ContentKind, Record<string, string[]>> {
  return Object.fromEntries(
    CONTENT_KIND_VALUES.map((kind) => [kind, {} as Record<string, string[]>]),
  ) as Record<ContentKind, Record<string, string[]>>;
}

/** Where category edits go; set by lib/category-sync.ts. */
type CategoryBackend = {
  add(name: string, kind: ContentKind): void;
  remove(name: string, kind: ContentKind): void;
  rename(name: string, nextName: string, kind: ContentKind): void;
  setMember(name: string, mangaId: string, member: boolean, kind: ContentKind): void;
  merge(categories: Array<{ name: string; ids: string[] }>, kind: ContentKind): void;
};
let categoryBackend: CategoryBackend | null = null;

export function setCategoryBackend(backend: CategoryBackend) {
  categoryBackend = backend;
}

export type StoredUiSettingsSnapshot = {
  settings: Record<string, SettingValue>;
  view: AppState['view'];
  sort: AppState['sort'];
  sortDir: AppState['sortDir'];
  updatedAt: number;
};

/** Optional shared-storage persistence hook for UI settings (set by lib/ui-settings-sync.ts). */
type SettingsBackend = {
  save(snapshot: StoredUiSettingsSnapshot): void;
};
let settingsBackend: SettingsBackend | null = null;
let uiSettingsUpdatedAt = 0;

export function setSettingsBackend(backend: SettingsBackend | null) {
  settingsBackend = backend;
}

const initial: AppState = {
  settings: {},
  view: 'grid',
  sort: 'latest',
  sortDir: 'desc',
  customCategories: [],
  categoryMembers: {},
  categoriesByKind: emptyCategoriesByKind(),
  categoryMembersByKind: emptyCategoryMembersByKind(),
};

/* ------------------------------------------------------------------ store */

const KEY = APP_STATE_STORAGE_KEY;
let state: AppState = initial;
let hydrated = false;
const listeners = new Set<() => void>();

function persist() {
  try {
    const {
      customCategories: _names,
      categoryMembers: _members,
      categoriesByKind: _byKind,
      categoryMembersByKind: _membersByKind,
      ...stored
    } = state;
    localStorage.setItem(KEY, JSON.stringify({ ...stored, updatedAt: uiSettingsUpdatedAt }));
    return true;
  } catch {
    /* storage unavailable — keep in memory */
    return false;
  }
}

function emit() {
  listeners.forEach((l) => l());
}

/**
 * Keeps only the fields that are the right *shape*, not merely present.
 *
 * A corrupt-but-parseable value (`categoryMembers: "x"` from a half-written write or an
 * older build) would otherwise land in state and throw later, far from the cause, the
 * first time something called `Object.entries` or `.includes` on it.
 */
function sanitizeStoredState(parsed: unknown): Partial<AppState> {
  if (typeof parsed !== 'object' || parsed === null) return {};
  const raw = parsed as Record<string, unknown>;
  const out: Partial<AppState> = {};

  if (typeof raw.settings === 'object' && raw.settings !== null && !Array.isArray(raw.settings)) {
    const cleanSettings: Record<string, SettingValue> = {};
    for (const [k, v] of Object.entries(raw.settings as Record<string, unknown>)) {
      if (
        typeof v === 'string' ||
        typeof v === 'boolean' ||
        (typeof v === 'number' && Number.isFinite(v))
      ) {
        cleanSettings[k] = v;
      }
    }
    out.settings = cleanSettings as AppState['settings'];
  }
  if (raw.view === 'grid' || raw.view === 'compact' || raw.view === 'list') out.view = raw.view;
  if (
    raw.sort === 'latest' ||
    raw.sort === 'title' ||
    raw.sort === 'rating' ||
    raw.sort === 'progress' ||
    raw.sort === 'lastRead'
  ) {
    out.sort = raw.sort;
  }
  if (raw.sortDir === 'asc' || raw.sortDir === 'desc') out.sortDir = raw.sortDir;
  const pending = readLocalCategories(raw.pendingCategoryImport) ?? readLocalCategories(raw);
  if (pending) out.pendingCategoryImport = pending;

  return out;
}

/** Categories as an older version stored them, or null if there are none worth keeping. */
function readLocalCategories(raw: unknown): LocalCategories | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { customCategories, categoryMembers } = raw as Record<string, unknown>;
  if (!Array.isArray(customCategories) || !customCategories.every((c) => typeof c === 'string')) {
    return undefined;
  }
  const members: Record<string, string[]> = {};
  if (
    typeof categoryMembers === 'object' &&
    categoryMembers !== null &&
    !Array.isArray(categoryMembers)
  ) {
    for (const [name, ids] of Object.entries(categoryMembers as Record<string, unknown>)) {
      if (Array.isArray(ids) && ids.every((id) => typeof id === 'string')) {
        members[name] = ids as string[];
      }
    }
  }
  const names = [...new Set([...(customCategories as string[]), ...Object.keys(members)])];
  return names.length > 0 ? { customCategories: names, categoryMembers: members } : undefined;
}

function hydrate() {
  if (hydrated || typeof window === 'undefined') return;
  hydrated = true;
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      state = { ...initial, ...sanitizeStoredState(parsed) };
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        typeof (parsed as Record<string, unknown>).updatedAt === 'number' &&
        Number.isFinite((parsed as Record<string, unknown>).updatedAt)
      ) {
        uiSettingsUpdatedAt = Math.trunc((parsed as Record<string, unknown>).updatedAt as number);
      }
    }
  } catch {
    /* ignore corrupt state */
  }
}

export function getUiSettingsSnapshot(): StoredUiSettingsSnapshot {
  hydrate();
  return {
    settings: { ...state.settings },
    view: state.view,
    sort: state.sort,
    sortDir: state.sortDir,
    updatedAt: uiSettingsUpdatedAt,
  };
}

/** Applies a snapshot fetched from `/api/ui-settings` without echoing a write back. */
export function applyServerUiSettings(snapshot: {
  settings?: Record<string, SettingValue>;
  view?: AppState['view'];
  sort?: AppState['sort'];
  sortDir?: AppState['sortDir'];
  updatedAt?: number;
}) {
  hydrate();
  const sanitized = sanitizeStoredState(snapshot);
  state = {
    ...state,
    ...(sanitized.settings !== undefined ? { settings: sanitized.settings } : {}),
    ...(sanitized.view !== undefined ? { view: sanitized.view } : {}),
    ...(sanitized.sort !== undefined ? { sort: sanitized.sort } : {}),
    ...(sanitized.sortDir !== undefined ? { sortDir: sanitized.sortDir } : {}),
  };
  if (typeof snapshot.updatedAt === 'number' && Number.isFinite(snapshot.updatedAt)) {
    uiSettingsUpdatedAt = Math.trunc(snapshot.updatedAt);
  }
  persist();
  emit();
}

export function setState(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) {
  hydrate();
  const next = typeof patch === 'function' ? patch(state) : patch;
  const uiChanged =
    next.settings !== undefined ||
    next.view !== undefined ||
    next.sort !== undefined ||
    next.sortDir !== undefined;
  const merged: AppState = { ...state, ...next };
  // Keep legacy flat manga category fields and per-kind maps in sync even when callers or
  // tests patch only one side directly.
  if (next.customCategories !== undefined && next.categoriesByKind === undefined) {
    merged.categoriesByKind = {
      ...merged.categoriesByKind,
      [DEFAULT_CATEGORY_KIND]: next.customCategories,
    };
  } else if (next.categoriesByKind !== undefined && next.customCategories === undefined) {
    merged.customCategories = merged.categoriesByKind[DEFAULT_CATEGORY_KIND] ?? [];
  }
  if (next.categoryMembers !== undefined && next.categoryMembersByKind === undefined) {
    merged.categoryMembersByKind = {
      ...merged.categoryMembersByKind,
      [DEFAULT_CATEGORY_KIND]: next.categoryMembers,
    };
  } else if (next.categoryMembersByKind !== undefined && next.categoryMembers === undefined) {
    merged.categoryMembers = merged.categoryMembersByKind[DEFAULT_CATEGORY_KIND] ?? {};
  }
  state = merged;
  if (uiChanged) {
    uiSettingsUpdatedAt = Math.max(Date.now(), uiSettingsUpdatedAt + 1);
  }
  const persisted = persist();
  emit();
  if (uiChanged && settingsBackend) {
    settingsBackend.save({
      settings: { ...state.settings },
      view: state.view,
      sort: state.sort,
      sortDir: state.sortDir,
      updatedAt: uiSettingsUpdatedAt,
    });
  }
  return persisted;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** SSR renders the default state; the client swaps in persisted state after mount. */
export function useAppState<T>(select: (s: AppState) => T): T {
  const value = useSyncExternalStore(
    subscribe,
    () => select(state),
    () => select(initial),
  );
  useEffect(() => {
    if (hydrated) return;
    hydrate();
    emit();
  }, []);
  return value;
}

/* ---------------------------------------------------------------- actions */

export const actions = {
  setSetting(key: string, value: SettingValue) {
    return setState((s) => ({ settings: { ...s.settings, [key]: value } }));
  },
  setView(view: AppState['view']) {
    setState({ view });
  },
  setSort(sort: AppState['sort']) {
    setState({ sort });
  },
  setSortDir(sortDir: AppState['sortDir']) {
    setState({ sortDir });
  },
  addCategory(name: string, kind: ContentKind = DEFAULT_CATEGORY_KIND) {
    const trimmed = name.trim();
    const current = state.categoriesByKind[kind] ?? [];
    if (!trimmed || current.includes(trimmed)) return;
    setState((s) => ({
      categoriesByKind: {
        ...s.categoriesByKind,
        [kind]: [...(s.categoriesByKind[kind] ?? []), trimmed],
      },
    }));
    categoryBackend?.add(trimmed, kind);
  },
  removeCategory(name: string, kind: ContentKind = DEFAULT_CATEGORY_KIND) {
    setState((s) => {
      const nextMembers = { ...(s.categoryMembersByKind[kind] ?? {}) };
      delete nextMembers[name];
      return {
        categoriesByKind: {
          ...s.categoriesByKind,
          [kind]: (s.categoriesByKind[kind] ?? []).filter((c) => c !== name),
        },
        categoryMembersByKind: {
          ...s.categoryMembersByKind,
          [kind]: nextMembers,
        },
      };
    });
    categoryBackend?.remove(name, kind);
  },
  renameCategory(name: string, nextName: string, kind: ContentKind = DEFAULT_CATEGORY_KIND) {
    const trimmed = nextName.trim();
    const current = state.categoriesByKind[kind] ?? [];
    if (!trimmed || trimmed === name || current.includes(trimmed)) return;
    setState((s) => {
      const nextMembers = { ...(s.categoryMembersByKind[kind] ?? {}) };
      nextMembers[trimmed] = nextMembers[name] ?? [];
      delete nextMembers[name];
      return {
        categoriesByKind: {
          ...s.categoriesByKind,
          [kind]: (s.categoriesByKind[kind] ?? []).map((c) => (c === name ? trimmed : c)),
        },
        categoryMembersByKind: {
          ...s.categoryMembersByKind,
          [kind]: nextMembers,
        },
      };
    });
    categoryBackend?.rename(name, trimmed, kind);
  },
  setCategoryMember(
    category: string,
    mangaId: string,
    member: boolean,
    kind: ContentKind = DEFAULT_CATEGORY_KIND,
  ) {
    const list = state.categoryMembersByKind[kind]?.[category] ?? [];
    if (list.includes(mangaId) === member) return;
    setState((s) => {
      const currentKindMembers = s.categoryMembersByKind[kind] ?? {};
      const currentList = currentKindMembers[category] ?? [];
      return {
        categoryMembersByKind: {
          ...s.categoryMembersByKind,
          [kind]: {
            ...currentKindMembers,
            [category]: member
              ? currentList.includes(mangaId)
                ? currentList
                : [...currentList, mangaId]
              : currentList.filter((id) => id !== mangaId),
          },
        },
      };
    });
    categoryBackend?.setMember(category, mangaId, member, kind);
  },
  toggleCategoryMember(
    category: string,
    mangaId: string,
    kind: ContentKind = DEFAULT_CATEGORY_KIND,
  ) {
    const list = state.categoryMembersByKind[kind]?.[category] ?? [];
    const member = !list.includes(mangaId);
    setState((s) => {
      const currentKindMembers = s.categoryMembersByKind[kind] ?? {};
      const currentList = currentKindMembers[category] ?? [];
      return {
        categoryMembersByKind: {
          ...s.categoryMembersByKind,
          [kind]: {
            ...currentKindMembers,
            [category]: member
              ? [...currentList, mangaId]
              : currentList.filter((id) => id !== mangaId),
          },
        },
      };
    });
    categoryBackend?.setMember(category, mangaId, member, kind);
  },
  /** Adds titles to categories in bulk. An existing category of the same name (any case)
   * within the same kind is reused, never duplicated. */
  mergeCategories(
    categories: Array<{ name: string; ids: string[] }>,
    kind: ContentKind = DEFAULT_CATEGORY_KIND,
  ) {
    const existingNames = state.categoriesByKind[kind] ?? [];
    const merged = categories.map(({ name, ids }) => ({
      name:
        existingNames.find((existing) => existing.trim().toLowerCase() === name.toLowerCase()) ??
        name,
      ids,
    }));
    setState((s) => {
      const nextMembers = { ...(s.categoryMembersByKind[kind] ?? {}) };
      const nextNames = [...(s.categoriesByKind[kind] ?? [])];
      for (const { name, ids } of merged) {
        if (!nextNames.includes(name)) nextNames.push(name);
        nextMembers[name] = [...new Set([...(nextMembers[name] ?? []), ...ids])];
      }
      return {
        categoriesByKind: { ...s.categoriesByKind, [kind]: nextNames },
        categoryMembersByKind: { ...s.categoryMembersByKind, [kind]: nextMembers },
      };
    });
    categoryBackend?.merge(merged, kind);
  },
  resetAll() {
    state = {
      ...initial,
      categoriesByKind: emptyCategoriesByKind(),
      categoryMembersByKind: emptyCategoryMembersByKind(),
    };
    uiSettingsUpdatedAt = Date.now();
    persist();
    emit();
    settingsBackend?.save({
      settings: {},
      view: state.view,
      sort: state.sort,
      sortDir: state.sortDir,
      updatedAt: uiSettingsUpdatedAt,
    });
  },
};

export function useSetting(key: string, fallback: SettingValue) {
  const value = useAppState((s) => s.settings[key]);
  return value === undefined ? fallback : value;
}

/** Shows what the server holds for the current identity. */
export function setServerCategories(
  categories: Array<{ name: string; kind?: ContentKind; manga_ids: string[] }>,
) {
  hydrate();
  const categoriesByKind = emptyCategoriesByKind();
  const categoryMembersByKind = emptyCategoryMembersByKind();
  for (const { name, kind, manga_ids } of categories) {
    const resolved = toContentKind(kind);
    categoriesByKind[resolved].push(name);
    categoryMembersByKind[resolved][name] = manga_ids;
  }
  // Not persisted: categories aren't stored here, and writing the whole state on every load
  // would overwrite a setting another tab has just changed.
  state = {
    ...state,
    categoriesByKind,
    categoryMembersByKind,
    customCategories: categoriesByKind[DEFAULT_CATEGORY_KIND],
    categoryMembers: categoryMembersByKind[DEFAULT_CATEGORY_KIND],
  };
  emit();
}

export function getPendingCategoryImport(): LocalCategories | undefined {
  hydrate();
  return state.pendingCategoryImport;
}

export function clearPendingCategoryImport() {
  setState({ pendingCategoryImport: undefined });
}

/** The whole state, for callers outside React (see lib/migrate-manga.ts). Hydrates from
 * storage first, exactly like getSetting — reading before that has happened would report
 * the empty initial state as though the reader had no categories. */
export function getAppState(): AppState {
  hydrate();
  return state;
}

/** Reads a setting outside React, for module-level code that has no hook context.
 * Hydrates on first use so it never reports a default over a persisted value. */
export function getSetting(key: string, fallback: SettingValue): SettingValue {
  hydrate();
  const value = state.settings[key];
  return value === undefined ? fallback : value;
}

/** A setting read back as a number, with the fallback used for anything unparseable —
 * covers values persisted as strings by an earlier build of the same setting. */
export function useNumberSetting(key: string, fallback: number): number {
  const raw = useSetting(key, fallback);
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/** Removes a single setting so it falls back to its default again. */
export function clearSetting(key: string) {
  setState((s) => {
    const settings = { ...s.settings };
    delete settings[key];
    return { settings };
  });
}
