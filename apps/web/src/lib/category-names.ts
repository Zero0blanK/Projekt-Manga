import { CONTENT_KIND_VALUES, type ContentKind } from '@projekt-manga/types';
import { KIND_META } from '@/lib/content-kinds';

/** The longest category name the server accepts (category_name in packages/schemas). */
export const MAX_CATEGORY_NAME = 100;

/** The default kind for legacy callers and pre-kind rows. */
export const DEFAULT_CATEGORY_KIND: ContentKind = CONTENT_KIND_VALUES[0];

/** Built-in shelf labels reserved for `kind` (cannot be reused as custom category names). */
export function reservedShelfLabels(kind: ContentKind = DEFAULT_CATEGORY_KIND): string[] {
  return ['All', ...Object.values(KIND_META[kind].shelfLabels)];
}

/** Composite key isolating identical category names across different media kinds. */
export function categoryKey(kind: ContentKind, name: string): string {
  return `${kind}\0${name}`;
}

type CategoryStateSlice = {
  customCategories?: string[];
  categoryMembers?: Record<string, string[]>;
  categoriesByKind?: Partial<Record<ContentKind, string[]>>;
  categoryMembersByKind?: Partial<Record<ContentKind, Record<string, string[]>>>;
};

/** Category names belonging to `kind`, falling back to legacy manga-only state shapes. */
export function categoriesForKind(
  state: CategoryStateSlice | null | undefined,
  kind: ContentKind = DEFAULT_CATEGORY_KIND,
): string[] {
  const scoped = state?.categoriesByKind?.[kind];
  if (scoped) return scoped;
  return kind === DEFAULT_CATEGORY_KIND ? (state?.customCategories ?? []) : [];
}

/** Category name -> title ids belonging to `kind`, falling back to legacy manga-only shapes. */
export function categoryMembersForKind(
  state: CategoryStateSlice | null | undefined,
  kind: ContentKind = DEFAULT_CATEGORY_KIND,
): Record<string, string[]> {
  const scoped = state?.categoryMembersByKind?.[kind];
  if (scoped) return scoped;
  return kind === DEFAULT_CATEGORY_KIND ? (state?.categoryMembers ?? {}) : {};
}

/**
 * Why a category can't have `name`, in words, or null when it can.
 *
 * Checked before anything is sent, so a name the server would refuse ("Validation failed")
 * or one that would look like something already on screen is caught where it is typed.
 * `current` is the category being renamed: keeping its own name is fine.
 */
export function categoryNameProblem(
  name: string,
  taken: { shelves?: string[]; categories: string[]; current?: string; kind?: ContentKind },
): string | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_CATEGORY_NAME)
    return `Category names can be up to ${MAX_CATEGORY_NAME} characters.`;
  const same = (other: string) => other.trim().toLowerCase() === trimmed.toLowerCase();
  if (taken.current && same(taken.current)) return null;
  const shelves = taken.shelves ?? reservedShelfLabels(taken.kind);
  const shelf = shelves.find(same);
  if (shelf) return `“${shelf}” is already a shelf. Pick another name.`;
  const category = taken.categories.find(same);
  if (category) return `There’s already a category called “${category}”.`;
  return null;
}
