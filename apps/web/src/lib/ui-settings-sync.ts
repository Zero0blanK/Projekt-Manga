'use client';

import { useEffect } from 'react';
import {
  ApiError,
  getUiSettings,
  saveUiSettings,
  type UiSettingsSnapshot,
} from '@projekt-manga/api-client';
import {
  applyServerUiSettings,
  getUiSettingsSnapshot,
  setSettingsBackend,
  type StoredUiSettingsSnapshot,
} from '@/lib/app-store';

/**
 * Keeps UI settings (`theme`, `appearance`, `reader`, `player`, `view`, `sort`, `displayName`,
 * etc.) synchronized with `<data_dir>/ui-settings.json` on the active backend.
 *
 * When Web and Desktop share the same data directory (the default), changing a setting in
 * either one immediately persists to disk and propagates to the other on boot or window focus.
 * When Desktop is configured to use separate storage, each side talks to its own `data_dir`
 * and stays completely independent.
 */

const SAVE_DEBOUNCE_MS = 250;
const FOCUS_REFRESH_THROTTLE_MS = 2000;

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSnapshot: StoredUiSettingsSnapshot | null = null;
let savingInFlight = false;
let lastKnownServerUpdatedAt = 0;
let lastFocusPullAt = 0;

function hasCustomLocalSettings(snap: StoredUiSettingsSnapshot): boolean {
  return (
    Object.keys(snap.settings).length > 0 ||
    snap.view !== 'grid' ||
    snap.sort !== 'latest' ||
    snap.sortDir !== 'desc'
  );
}

async function flushPendingSave(): Promise<void> {
  if (savingInFlight || !pendingSnapshot) return;
  const toSave = pendingSnapshot;
  pendingSnapshot = null;
  savingInFlight = true;
  try {
    const saved = await saveUiSettings(toSave);
    if (saved && typeof saved.updatedAt === 'number') {
      lastKnownServerUpdatedAt = Math.max(lastKnownServerUpdatedAt, saved.updatedAt);
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      // Server held a slightly newer timestamp (e.g. minor clock skew or another window):
      // advance past it once so the reader's latest setting change isn't overwritten on focus.
      try {
        const remote = await getUiSettings();
        const remoteTs = typeof remote?.updatedAt === 'number' ? remote.updatedAt : 0;
        const bumped: StoredUiSettingsSnapshot = {
          ...toSave,
          updatedAt: Math.max(Date.now(), remoteTs + 1),
        };
        const retried = await saveUiSettings(bumped);
        if (retried && typeof retried.updatedAt === 'number') {
          lastKnownServerUpdatedAt = Math.max(lastKnownServerUpdatedAt, retried.updatedAt);
        }
      } catch {
        // Offline or server unavailable: localStorage still holds the user's latest settings.
      }
    }
    // Offline or server unavailable: localStorage still holds the user's latest settings.
  } finally {
    savingInFlight = false;
    if (pendingSnapshot) {
      void flushPendingSave();
    }
  }
}

function scheduleSave(snapshot: StoredUiSettingsSnapshot): void {
  pendingSnapshot = snapshot;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushPendingSave();
  }, SAVE_DEBOUNCE_MS);
}

export async function pullSharedUiSettings(signal?: AbortSignal): Promise<void> {
  if (savingInFlight || pendingSnapshot) return;
  let server: UiSettingsSnapshot | null;
  try {
    server = await getUiSettings(signal);
  } catch {
    return;
  }
  if (signal?.aborted || savingInFlight || pendingSnapshot) return;

  const local = getUiSettingsSnapshot();
  if (!server) {
    // First run on a shared data dir: seed ui-settings.json from existing local settings.
    if (hasCustomLocalSettings(local)) {
      const seeded: StoredUiSettingsSnapshot = {
        ...local,
        updatedAt: local.updatedAt || Date.now(),
      };
      scheduleSave(seeded);
    }
    return;
  }

  const serverTs = typeof server.updatedAt === 'number' ? server.updatedAt : 0;
  if (local.updatedAt > 0 && local.updatedAt > serverTs) {
    // Local client has newer changes made while offline: push them up.
    scheduleSave(local);
    return;
  }

  if (
    serverTs > lastKnownServerUpdatedAt ||
    (lastKnownServerUpdatedAt === 0 &&
      (serverTs >= local.updatedAt || Object.keys(local.settings).length === 0))
  ) {
    lastKnownServerUpdatedAt = Math.max(lastKnownServerUpdatedAt, serverTs);
    applyServerUiSettings(server);
  }
}

/** Mount once in AppShell so UI settings stay synced across Web and Desktop. */
export function useUiSettingsSync(): void {
  useEffect(() => {
    setSettingsBackend({ save: scheduleSave });
    const controller = new AbortController();
    void pullSharedUiSettings(controller.signal);

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastFocusPullAt < FOCUS_REFRESH_THROTTLE_MS) return;
      lastFocusPullAt = now;
      void pullSharedUiSettings();
    };

    const onOnline = () => {
      void pullSharedUiSettings();
    };

    window.addEventListener('focus', onFocusOrVisible);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    return () => {
      controller.abort();
      if (saveTimer !== null) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      window.removeEventListener('focus', onFocusOrVisible);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      setSettingsBackend(null);
    };
  }, []);
}
