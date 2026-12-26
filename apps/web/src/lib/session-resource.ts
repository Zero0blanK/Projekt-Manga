'use client';

import { desktopBridge } from '@/lib/desktop-bridge';
import {
  ApiError,
  getCurrentUser,
  register as apiRegister,
  login as apiLogin,
  logout as apiLogout,
  deleteAccount as apiDeleteAccount,
  signOutOtherDevices as apiSignOutOtherDevices,
  hasLocalDataBridge,
  localInvoke,
  refreshLocalDataMode,
  type PublicUser,
  type RegisterPayload,
  type LoginPayload,
} from '@projekt-manga/api-client';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { queryClient, queryKeys } from './query-client';
import { reportError } from './report-error';
import { cancelLibraryUpdate } from './run-library-update';
import { forgetSavedLibraries } from './offline-library';
import { clearProgressOutbox } from './progress-outbox';
import { clearOfflineDataCaches } from './service-worker';

const EMPTY_USER: PublicUser | null = null;
let lastObservedUserId: string | null | undefined;

/**
 * The signed-in user, or null when nobody is. Reads through the same query cache as
 * library-store so `sessionActions` below — plain functions called from form handlers,
 * not hooks — can write the result straight into it after a login or logout.
 *
 * The hydration guard matches library-store's: the server renders with no session data
 * (this query only ever runs in the browser), so the first client render has to report
 * null even when the cache is already warm.
 */
export function useCurrentUser() {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);

  const { data, isPending, error } = useQuery(
    {
      queryKey: queryKeys.session,
      queryFn: async ({ signal }) => (await getCurrentUser(signal)).user,
      // "Who am I" is cheap and load-bearing for whether account-only UI renders at all;
      // refetch on focus so signing in or out in Web/Desktop syncs live across shared storage.
      staleTime: 10_000,
      refetchOnWindowFocus: true,
    },
    queryClient,
  );

  // If the active user changes externally (e.g. signed in or out from Web while Desktop is open),
  // refresh library/categories once at module scope so multiple hook consumers don't duplicate refetches.
  useEffect(() => {
    if (!hydrated || isPending) return;
    const nextId = data?.id ?? null;
    if (lastObservedUserId !== undefined && lastObservedUserId !== nextId) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.mangaLibrary });
      void queryClient.invalidateQueries({ queryKey: queryKeys.libraryState });
      void queryClient.invalidateQueries({ queryKey: queryKeys.categories });
    }
    lastObservedUserId = nextId;
  }, [hydrated, isPending, data?.id]);

  return {
    user: hydrated ? (data ?? EMPTY_USER) : EMPTY_USER,
    loading: !hydrated || isPending,
    error,
  };
}

function setSessionUser(user: PublicUser | null, options?: { refetchLibrary?: boolean }) {
  cancelLibraryUpdate();
  lastObservedUserId = user?.id ?? null;
  // Another account now: wipe every cached query (categories, per-manga details, trackers,
  // translation settings, library, history, downloads) and offline copies so nothing bleeds
  // across accounts.
  void forgetSavedLibraries();
  void clearOfflineDataCaches();
  clearProgressOutbox();
  queryClient.clear();
  queryClient.setQueryData(queryKeys.session, user);
  queryClient.setQueryData(queryKeys.mangaLibrary, []);
  queryClient.setQueryData(queryKeys.libraryState, []);
  if (options?.refetchLibrary !== false) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.mangaLibrary });
    void queryClient.invalidateQueries({ queryKey: queryKeys.libraryState });
  }
}

async function seedDesktopAccount(): Promise<void> {
  if (!hasLocalDataBridge()) return;
  await localInvoke('sync', 'seed');
  await queryClient.invalidateQueries({ queryKey: queryKeys.mangaLibrary });
  await queryClient.invalidateQueries({ queryKey: queryKeys.libraryState });
}

async function activateDesktopAccount(user: PublicUser): Promise<void> {
  const bridge = desktopAuthBridge();
  if (!bridge?.syncCachedSession) return;
  try {
    await bridge.syncCachedSession({ user_id: user.id, email: user.email });
    // A signed-in desktop keeps its library locally and syncs it; read the new mode before
    // the seed below refetches the library.
    await refreshLocalDataMode();
    await seedDesktopAccount();
  } catch (error) {
    reportError(error, "Signed in, but your library didn't load.");
  }
}

/** Optional desktop auth-cache bridge (same probe pattern as open-folder-button.tsx's
 * desktopBridge()). The session cookie itself is httpOnly, so this never hands the
 * bridge the raw token — only {user_id, email}; the main process reads the actual
 * session id straight out of Electron's own cookie store (see main/ipc.ts's
 * authSyncCachedSession handler). Without this call, the desktop app's local-first sync
 * runner (main/sync.ts) has no way to learn a login that happened in this renderer ever
 * occurred, and silently never syncs. */
type DesktopAuthBridge = {
  syncCachedSession?: (info: { user_id: string; email: string }) => Promise<unknown>;
  clearCachedSession?: () => Promise<unknown>;
};
function desktopAuthBridge(): DesktopAuthBridge | null {
  if (typeof window === 'undefined') return null;
  return desktopBridge<{ auth: DesktopAuthBridge }>()?.auth ?? null;
}

export const sessionActions = {
  async register(payload: RegisterPayload) {
    const { user } = await apiRegister(payload);
    setSessionUser(user, { refetchLibrary: false });
    await activateDesktopAccount(user);
    void queryClient.invalidateQueries({ queryKey: queryKeys.mangaLibrary });
    void queryClient.invalidateQueries({ queryKey: queryKeys.libraryState });
    return user;
  },
  async login(payload: LoginPayload) {
    const { user } = await apiLogin(payload);
    setSessionUser(user, { refetchLibrary: false });
    await activateDesktopAccount(user);
    void queryClient.invalidateQueries({ queryKey: queryKeys.mangaLibrary });
    void queryClient.invalidateQueries({ queryKey: queryKeys.libraryState });
    return user;
  },
  async logout() {
    try {
      await apiLogout();
    } catch (error) {
      // An expired or revoked session is already signed out on the server. Clear local
      // renderer/desktop identity so the user is not trapped in a failing logout loop.
      if (!(error instanceof ApiError && error.status === 401)) throw error;
    }
    await desktopAuthBridge()
      ?.clearCachedSession?.()
      .catch((error: unknown) => reportError(error, 'Desktop session could not be cleared.'));
    // Signed out, the desktop uses the server's shared library like a browser does.
    await refreshLocalDataMode();
    setSessionUser(null);
  },
  async deleteAccount(password: string) {
    await apiDeleteAccount(password);
    await desktopAuthBridge()
      ?.clearCachedSession?.()
      .catch((error: unknown) => reportError(error, 'Desktop session could not be cleared.'));
    // Signed out, the desktop uses the server's shared library like a browser does.
    await refreshLocalDataMode();
    setSessionUser(null);
  },
  async signOutOtherDevices() {
    const { revoked } = await apiSignOutOtherDevices();
    return revoked;
  },
};
