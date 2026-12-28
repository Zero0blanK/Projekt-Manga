'use client';

import type { PublicUser } from '@projekt-manga/api-client';
import { getAppState } from './app-store';
import { parsePreference, profilePreferenceKey } from './profile-preferences';
import { queryClient, queryKeys } from './query-client';

export type AppNotification = {
  title: string;
  body: string;
  tag:
    | 'library-update'
    | 'engine-update'
    | 'anime-engine-update'
    | 'manga-engine-update'
    | 'app-update'
    | 'download-complete'
    | 'test';
  destination?: '/notifications' | '/settings#extensions' | '/settings#about' | '/downloads';
};

interface DesktopNotificationsBridge {
  show: (input: {
    title: string;
    body: string;
    tag?: string;
    destination?: string;
  }) => Promise<{ ok?: boolean }>;
}

function getDesktopNotificationsBridge(): DesktopNotificationsBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as { desktop?: { notifications?: DesktopNotificationsBridge } })
    .desktop?.notifications;
  return bridge && typeof bridge.show === 'function' ? bridge : null;
}

/** True when running inside the Tauri desktop shell with native OS notifications available. */
export function hasNativeDesktopNotifications(): boolean {
  return getDesktopNotificationsBridge() !== null;
}

/** Desktop builds enable OS notifications by default; browsers require an explicit permission grant first. */
export function defaultDesktopNotificationsEnabled(): boolean {
  return hasNativeDesktopNotifications();
}

function resolveNotificationText(title: string, body: string): { title: string; body: string } {
  const user = queryClient.getQueryData<PublicUser | null>(queryKeys.session);
  const privateText = parsePreference(
    getAppState().settings[profilePreferenceKey('contentPrivacy', user?.id ?? 'anonymous')],
    (value) =>
      !!value &&
      typeof value === 'object' &&
      'privateNotifications' in value &&
      value.privateNotifications === true,
    false,
  );
  return privateText
    ? {
        title: 'ProjektManga',
        body: 'You have a notification. Open the app for details.',
      }
    : { title, body };
}

/** One browser/desktop notification shape for automatic checks, downloads, and manual tests. */
export function showWindowNotification({
  title,
  body,
  tag,
  destination,
}: AppNotification): boolean {
  if (typeof window === 'undefined') return false;
  const resolved = resolveNotificationText(title, body);

  const desktopBridge = getDesktopNotificationsBridge();
  if (desktopBridge) {
    void desktopBridge
      .show({
        title: resolved.title,
        body: resolved.body,
        tag,
        destination,
      })
      .catch(() => undefined);
    return true;
  }

  if (!('Notification' in window)) return false;
  if (window.Notification.permission !== 'granted') return false;

  try {
    const notification = new window.Notification(resolved.title, {
      body: resolved.body,
      icon: new URL('/assets/ProjektManga.icon.png', window.location.origin).href,
      tag: `projekt-manga:${tag}`,
      lang: document.documentElement.lang || 'en',
    });
    if (destination) {
      notification.onclick = () => {
        window.focus();
        notification.close();
        if (window.location.pathname !== destination) window.location.assign(destination);
      };
    }
    return true;
  } catch {
    // Permission may be granted even when the OS notification service is unavailable.
    return false;
  }
}

/** Async variant for UI actions (e.g. Send test) that need to report native OS delivery failures. */
export async function showWindowNotificationAsync({
  title,
  body,
  tag,
  destination,
}: AppNotification): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const desktopBridge = getDesktopNotificationsBridge();
  if (desktopBridge) {
    const resolved = resolveNotificationText(title, body);
    try {
      await desktopBridge.show({
        title: resolved.title,
        body: resolved.body,
        tag,
        destination,
      });
      return true;
    } catch {
      return false;
    }
  }
  return showWindowNotification({ title, body, tag, destination });
}
