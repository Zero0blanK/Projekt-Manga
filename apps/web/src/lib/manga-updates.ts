'use client';

import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { fetchSourceMangaUpdates } from '@projekt-manga/api-client';
import { invalidateRecentChapters } from '@/lib/notifications-store';
import { getSetting } from '@/lib/app-store';

export type UpdateCheck = {
  checking: boolean;
  checkedAt: number | null;
  found: number | null;
  error: boolean;
  /** Bumped when chapters are added or changed so the chapter list re-reads from DB. */
  version: number;
};

const IDLE: UpdateCheck = {
  checking: false,
  checkedAt: null,
  found: null,
  error: false,
  version: 0,
};

const COOLDOWN_MS = 60_000;

const state = new Map<string, UpdateCheck>();
const listeners = new Set<() => void>();

const emit = () => listeners.forEach((l) => l());

function get(mangaId: string): UpdateCheck {
  return state.get(mangaId) ?? IDLE;
}

function set(mangaId: string, patch: Partial<UpdateCheck>) {
  state.set(mangaId, { ...get(mangaId), ...patch });
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export type UpdatableManga = { id: string; slug: string; source: string };

/** Scrapes the source for new chapters; resolves to the number of new chapters found. */
export async function checkMangaUpdates(
  manga: UpdatableManga,
  options?: { force?: boolean },
): Promise<number> {
  const current = get(manga.id);
  if (current.checking) return current.found ?? 0;
  if (
    !options?.force &&
    current.checkedAt !== null &&
    Date.now() - current.checkedAt < COOLDOWN_MS
  ) {
    return current.found ?? 0;
  }

  set(manga.id, { checking: true, error: false });
  try {
    const result = await fetchSourceMangaUpdates(manga.source, manga.slug, manga.id);
    if (result.failed) {
      const found = result.newChapters ?? 0;
      set(manga.id, {
        checking: false,
        checkedAt: Date.now(),
        found,
        error: true,
        version: get(manga.id).version + (found > 0 ? 1 : 0),
      });
      if (found > 0) invalidateRecentChapters();
      return found;
    }
    const found = result.newChapters ?? 0;
    const changed = result.changedChapters ?? 0;
    set(manga.id, {
      checking: false,
      checkedAt: Date.now(),
      found,
      error: false,
      version: get(manga.id).version + (found > 0 || changed > 0 ? 1 : 0),
    });
    if (found > 0) invalidateRecentChapters();
    return found;
  } catch {
    set(manga.id, { checking: false, checkedAt: Date.now(), found: null, error: true });
    return 0;
  }
}

export function useMangaUpdateCheck(manga: UpdatableManga) {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => get(manga.id),
    () => IDLE,
  );

  const { id, slug, source } = manga;
  const check = useCallback(
    (options?: { force?: boolean }) => checkMangaUpdates({ id, slug, source }, options),
    [id, slug, source],
  );

  return { ...snapshot, check };
}

// Keyed by path with the shared promise so React StrictMode double-mount still reports once.
const reloadChecks = new Map<string, { promise: Promise<number>; reported: boolean }>();

function isManualReloadOf(pathname: string): boolean {
  if (typeof window === 'undefined') return false;
  const [entry] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
  if (!entry || entry.type !== 'reload') return false;
  try {
    return new URL(entry.name).pathname === pathname;
  } catch {
    return false;
  }
}

/** Triggers a forced update check only when the user manually reloads this title's page. */
export function useCheckOnManualReload(
  manga: UpdatableManga,
  options?: { enabled?: boolean; onResult?: (found: number, error: boolean) => void },
) {
  const enabled = options?.enabled ?? true;
  const onResult = options?.onResult;
  // Held in a ref so inline caller callbacks don't re-trigger the effect.
  const report = useRef(onResult);
  report.current = onResult;
  const { id, slug, source } = manga;

  useEffect(() => {
    if (!enabled) return;
    if (getSetting('checkChaptersOnReload', true) !== true) return;

    const path = window.location.pathname;
    if (!isManualReloadOf(path)) return;

    let entry = reloadChecks.get(path);
    if (!entry) {
      entry = {
        promise: checkMangaUpdates({ id, slug, source }, { force: true }),
        reported: false,
      };
      reloadChecks.set(path, entry);
    }

    let cancelled = false;
    void entry.promise.then((found) => {
      const current = reloadChecks.get(path);
      if (cancelled || !current || current.reported) return;
      current.reported = true;
      report.current?.(found, get(id).error);
    });

    return () => {
      cancelled = true;
    };
  }, [enabled, id, slug, source]);
}

/** Increments when a check brings in new chapters for this title. */
export function useChapterListVersion(mangaId: string): number {
  return useSyncExternalStore(
    subscribe,
    () => get(mangaId).version,
    () => 0,
  );
}
