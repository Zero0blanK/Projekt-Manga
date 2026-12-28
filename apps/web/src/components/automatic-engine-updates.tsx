'use client';

import { useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { getAnimeEngine, getExtensionEngine, getSuwayomiSettings } from '@projekt-manga/api-client';
import { ToastAction } from '@/components/ui/toast';
import { toast } from '@/hooks/use-toast';
import { useSetting } from '@/lib/app-store';
import { isQuietHours } from '@/lib/notification-preferences';
import { queryClient, queryKeys } from '@/lib/query-client';
import {
  defaultDesktopNotificationsEnabled,
  showWindowNotification,
} from '@/lib/window-notification';

const STORAGE_KEY = 'pm:notified-engine-updates';
/** Fallback poll when SSE is unavailable; live updates arrive immediately via LibraryLiveUpdates. */
const FALLBACK_POLL_MS = 30 * 60 * 1000;

function formatCompactSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

function readNotifiedKeys(memory: Set<string>): Set<string> {
  if (typeof window === 'undefined') return memory;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return memory;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'string') memory.add(item);
      }
    }
  } catch {
    // Ignore storage errors (private mode / unavailable sessionStorage).
  }
  return memory;
}

function rememberNotifiedKey(key: string, memory: Set<string>): void {
  memory.add(key);
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...memory].slice(-20)));
  } catch {
    // Best-effort deduplication across reloads in the same session.
  }
}

/**
 * Watches the server's background update checks for the built-in manga and anime engines
 * and notifies the user once per discovered version with a toast (and desktop notification
 * when enabled) linking straight to Settings › Extensions.
 */
export function AutomaticEngineUpdates() {
  const router = useRouter();
  const routerRef = useRef(router);
  routerRef.current = router;
  const notifiedRef = useRef<Set<string>>(new Set());

  const notifyOutsideApp = useSetting(
    'notifyDesktop',
    defaultDesktopNotificationsEnabled(),
  ) as boolean;
  const quietHoursEnabled = useSetting('quietHoursEnabled', false) as boolean;
  const quietHoursStart = useSetting('quietHoursStart', '22:00') as string;
  const quietHoursEnd = useSetting('quietHoursEnd', '07:00') as string;

  const animeEngine = useQuery(
    {
      queryKey: queryKeys.animeEngine,
      queryFn: ({ signal }) => getAnimeEngine(signal),
      retry: false,
      refetchInterval: FALLBACK_POLL_MS,
      refetchOnWindowFocus: false,
    },
    queryClient,
  );

  const suwayomiSettings = useQuery(
    {
      queryKey: ['suwayomi', 'settings'] as const,
      queryFn: ({ signal }) => getSuwayomiSettings(signal),
      retry: false,
      refetchOnWindowFocus: false,
    },
    queryClient,
  );

  const suwayomiBuiltIn = suwayomiSettings.data?.mode === 'built-in';
  const suwayomiEngine = useQuery(
    {
      queryKey: ['suwayomi', 'engine'] as const,
      queryFn: ({ signal }) => getExtensionEngine(signal),
      enabled: suwayomiBuiltIn,
      retry: false,
      refetchInterval: FALLBACK_POLL_MS,
      refetchOnWindowFocus: false,
    },
    queryClient,
  );

  useEffect(() => {
    const status = animeEngine.data;
    const offer = status?.update;
    if (!status || !offer || status.external || status.state === 'downloading') return;
    const key = `anime:${offer.version}:${offer.runtime}`;
    if (readNotifiedKeys(notifiedRef.current).has(key)) return;
    rememberNotifiedKey(key, notifiedRef.current);

    const title = `ProMa-Engines ${offer.version} available`;
    const description =
      typeof offer.downloadBytes === 'number' && offer.downloadBytes > 0
        ? offer.incremental
          ? `${formatCompactSize(offer.downloadBytes)} quick update ready in Settings.`
          : `${formatCompactSize(offer.downloadBytes)} update ready in Settings.`
        : 'A new update is ready to install in Settings.';

    toast({
      title,
      description,
      action: (
        <ToastAction
          altText="Open engine settings"
          onClick={() => routerRef.current.push('/settings#extensions')}
        >
          Settings
        </ToastAction>
      ),
    });

    const quiet = quietHoursEnabled && isQuietHours(new Date(), quietHoursStart, quietHoursEnd);
    if (notifyOutsideApp && !quiet) {
      showWindowNotification({
        title,
        body: description,
        tag: 'anime-engine-update',
        destination: '/settings#extensions',
      });
    }
  }, [animeEngine.data, notifyOutsideApp, quietHoursEnabled, quietHoursStart, quietHoursEnd]);

  useEffect(() => {
    const status = suwayomiEngine.data;
    const offer = status?.update;
    if (!status || !offer || status.state === 'downloading') return;
    const key = `manga:${offer.server}:${offer.runtime}`;
    if (readNotifiedKeys(notifiedRef.current).has(key)) return;
    rememberNotifiedKey(key, notifiedRef.current);

    const title = `Manga engine ${offer.server} available`;
    const description = 'A new update is ready to install in Settings.';

    toast({
      title,
      description,
      action: (
        <ToastAction
          altText="Open engine settings"
          onClick={() => routerRef.current.push('/settings#extensions')}
        >
          Settings
        </ToastAction>
      ),
    });

    const quiet = quietHoursEnabled && isQuietHours(new Date(), quietHoursStart, quietHoursEnd);
    if (notifyOutsideApp && !quiet) {
      showWindowNotification({
        title,
        body: description,
        tag: 'manga-engine-update',
        destination: '/settings#extensions',
      });
    }
  }, [suwayomiEngine.data, notifyOutsideApp, quietHoursEnabled, quietHoursStart, quietHoursEnd]);

  return null;
}
