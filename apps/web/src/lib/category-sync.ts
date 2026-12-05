'use client';

import {
  addCategory,
  deleteCategory,
  importCategories,
  setCategoryMembership,
  updateCategory,
  type CategoryWithMembers,
} from '@projekt-manga/api-client';
import type { ContentKind } from '@projekt-manga/types';
import {
  getPendingCategoryImport,
  setCategoryBackend,
  setServerCategories,
  clearPendingCategoryImport,
} from '@/lib/app-store';
import { DEFAULT_CATEGORY_KIND, categoryKey } from '@/lib/category-names';
import { toContentKind } from '@/lib/content-kinds';
import { queryClient, queryKeys } from '@/lib/query-client';
import { reportError } from '@/lib/report-error';

/**
 * Keeps the library's categories on the server, one list per account plus one for
 * anonymous use, isolated by media kind.
 *
 * The store still answers every read, so screens stay synchronous: an edit shows at once,
 * and this sends it. Writes run one at a time so "add, then put a title in it" keeps its
 * order. A failed write puts the store back to what the server says.
 */

/** Composite (kind, name) → server id. Screens work in (kind, name); the API works in ids. */
const idsByKey = new Map<string, string>();
let queue: Promise<unknown> = Promise.resolve();
let pendingWrites = 0;
let loadedOwner: string | null | undefined;

const reload = () => queryClient.invalidateQueries({ queryKey: queryKeys.categories });

/** A write failed since the store was last put back to the server's list. */
let writeFailed = false;

function enqueue(write: () => Promise<unknown>) {
  pendingWrites += 1;
  queue = queue
    .then(write)
    .catch((error: unknown) => {
      writeFailed = true;
      reportError(error, "Couldn't save that category change. Try again.");
    })
    .finally(() => {
      pendingWrites -= 1;
      // Whatever the outcome, the server has the last word once the queue is empty.
      if (pendingWrites !== 0) return;
      void reload().then(() => {
        if (!writeFailed) return;
        writeFailed = false;
        // The reload usually answers exactly what it answered before (the failed change
        // never reached the server), and an unchanged answer doesn't reach the store again:
        // put it back to that list here, so a category that wasn't saved doesn't stay.
        const latest = queryClient.getQueryData<CategoryWithMembers[]>([
          ...queryKeys.categories,
          loadedOwner ?? null,
        ]);
        if (latest && pendingWrites === 0) show(latest);
      });
    });
}

async function idOf(name: string, kind: ContentKind): Promise<string> {
  const key = categoryKey(kind, name);
  const known = idsByKey.get(key);
  if (known) return known;
  const created = await addCategory(name, kind);
  idsByKey.set(key, created.id);
  return created.id;
}

setCategoryBackend({
  add: (name, kind) => enqueue(() => idOf(name, kind)),
  remove: (name, kind) =>
    enqueue(async () => {
      const key = categoryKey(kind, name);
      const id = idsByKey.get(key);
      if (id) await deleteCategory(id);
      idsByKey.delete(key);
    }),
  rename: (name, nextName, kind) =>
    enqueue(async () => {
      const id = await idOf(name, kind);
      await updateCategory(id, nextName);
      idsByKey.delete(categoryKey(kind, name));
      idsByKey.set(categoryKey(kind, nextName), id);
    }),
  setMember: (name, mangaId, member, kind) =>
    enqueue(async () => setCategoryMembership(await idOf(name, kind), mangaId, member)),
  merge: (categories, kind) =>
    enqueue(() =>
      importCategories(categories.map(({ name, ids }) => ({ name, kind, manga_ids: ids }))),
    ),
});

const cacheKey = (owner: string | null) => `category-cache:${owner ?? 'anonymous'}`;

function readCache(owner: string | null): CategoryWithMembers[] | null {
  try {
    const raw = localStorage.getItem(cacheKey(owner));
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? (parsed as CategoryWithMembers[]) : null;
  } catch {
    return null;
  }
}

function writeCache(owner: string | null, categories: CategoryWithMembers[]) {
  try {
    localStorage.setItem(cacheKey(owner), JSON.stringify(categories));
  } catch {
    /* A cache: the next load simply fetches. */
  }
}

function show(categories: CategoryWithMembers[]) {
  idsByKey.clear();
  for (const { id, name, kind } of categories) {
    idsByKey.set(categoryKey(toContentKind(kind), name), id);
  }
  setServerCategories(categories);
}

/** On a change of identity, what this device last saw for it, so the library doesn't lose
 * its categories for a moment, or altogether while the server is out of reach. */
export function showCachedCategories(owner: string | null) {
  if (loadedOwner === owner) return;
  loadedOwner = owner;
  show(readCache(owner) ?? []);
}

/** A fresh answer from the server. Ignored while writes are queued: it may predate them,
 * and one more arrives when they finish. */
export function applyServerCategories(owner: string | null, categories: CategoryWithMembers[]) {
  writeCache(owner, categories);
  if (pendingWrites === 0 && loadedOwner === owner) show(categories);
}

let importing = false;

/**
 * Moves categories an older version kept in this browser onto the server, once, into
 * whichever identity uses the browser first. Kept until the upload succeeds, so a failure
 * only means trying again on the next load.
 */
export async function uploadLocalCategories() {
  const pending = getPendingCategoryImport();
  if (importing || !pending) return;
  importing = true;
  try {
    await importCategories(
      pending.customCategories.map((name) => ({
        name,
        kind: DEFAULT_CATEGORY_KIND,
        manga_ids: pending.categoryMembers[name] ?? [],
      })),
    );
    clearPendingCategoryImport();
    await reload();
  } catch {
    /* Silent: the categories are safe in the browser and this runs again on the next load. */
  } finally {
    importing = false;
  }
}
