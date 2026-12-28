'use client';

import { useEffect, useState } from 'react';
import {
  Panel,
  Field,
  Group,
  Toggle,
  ActionButton,
  Select,
} from '@/components/settings/field-controls';
import { useSetting } from '@/lib/app-store';
import {
  defaultDesktopNotificationsEnabled,
  hasNativeDesktopNotifications,
  showWindowNotificationAsync,
} from '@/lib/window-notification';
import { toast } from '@/hooks/use-toast';
import { AlertChannels } from '@/components/settings/alert-channels';

type PermissionState = NotificationPermission | 'unsupported' | 'native';
const TIME_OPTIONS = Array.from({ length: 48 }, (_, index) => {
  const hour = Math.floor(index / 2);
  const minute = index % 2 === 0 ? '00' : '30';
  return `${String(hour).padStart(2, '0')}:${minute}`;
});

/**
 * Desktop notifications use native OS alerts in the desktop app (no browser permission prompt),
 * and fall back to the browser's Notification API in web sessions.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/API/Notification/requestPermission_static
 */
function useNotificationPermission() {
  const [permission, setPermission] = useState<PermissionState>(() =>
    hasNativeDesktopNotifications() ? 'native' : 'default',
  );

  useEffect(() => {
    if (hasNativeDesktopNotifications()) {
      setPermission('native');
      return;
    }
    setPermission(
      typeof window !== 'undefined' && 'Notification' in window
        ? Notification.permission
        : 'unsupported',
    );
  }, []);

  const request = async () => {
    if (permission === 'unsupported' || permission === 'native') return;
    try {
      setPermission(await Notification.requestPermission());
    } catch {
      toast({
        variant: 'destructive',
        description: "Couldn't request notification permission. Check your browser settings.",
      });
    }
  };

  return { permission, request };
}

export function NotificationsPanel() {
  const { permission, request } = useNotificationPermission();
  const nativeDesktop = permission === 'native';
  const desktopEnabled = useSetting(
    'notifyDesktop',
    defaultDesktopNotificationsEnabled(),
  ) as boolean;
  const quietHours = useSetting('quietHoursEnabled', false) as boolean;
  const granted = permission === 'granted' || nativeDesktop;

  const permissionLabel: Record<PermissionState, string> = {
    native: 'Enabled via system notifications',
    granted: 'Allowed',
    denied: 'Blocked in your browser',
    default: 'Not requested yet',
    unsupported: 'Not supported in this browser',
  };

  const test = async () => {
    if (!granted) return;
    const sent = await showWindowNotificationAsync({
      title: 'Projekt Manga test',
      body: 'Notifications are ready. New release alerts will open your notification inbox.',
      tag: 'test',
      destination: '/notifications',
    });
    if (!sent) {
      toast({
        variant: 'destructive',
        title: "Couldn't show a notification",
        description: 'Check your operating system notification settings.',
      });
    }
  };

  return (
    <div className="space-y-6">
      <Panel title="Notifications" subtitle="What the app tells you about">
        <Field label="New chapter alerts" hint="Bell dot and list of new chapters and episodes">
          <Toggle settingKey="notifyNewChapter" defaultOn />
        </Field>
        <Field label="Update errors" hint="Sources that failed during an update">
          <Toggle settingKey="notifyUpdateErrors" defaultOn />
        </Field>
        <Field
          label="Download finished"
          hint="An alert when a chapter or episode finishes downloading"
        >
          <Toggle settingKey="notifyDownloadComplete" defaultOn />
        </Field>
      </Panel>

      <Panel title="Desktop notifications" subtitle="Alerts outside the app window">
        <Field
          label={nativeDesktop ? 'System notifications' : 'Browser permission'}
          hint={permissionLabel[permission]}
        >
          {permission === 'default' ? (
            <ActionButton onClick={request}>Allow notifications</ActionButton>
          ) : (
            <span className={`text-xs ${granted ? 'text-primary' : 'text-muted-foreground'}`}>
              {permissionLabel[permission]}
            </span>
          )}
        </Field>
        <Field
          label="Show desktop notifications"
          hint={
            granted
              ? 'Used for new releases, downloads, and engine updates'
              : 'Needs browser permission first'
          }
          disabled={!granted}
        >
          <Toggle settingKey="notifyDesktop" defaultOn={nativeDesktop} />
        </Field>
        <Field
          label="Send a test"
          hint="Check it looks right"
          disabled={!granted || !desktopEnabled}
        >
          <ActionButton onClick={() => void test()}>Send test</ActionButton>
        </Field>
        <Group label="Quiet hours" />
        <Field
          label="Pause desktop alerts during quiet hours"
          hint="New releases remain in your notification inbox"
        >
          <Toggle settingKey="quietHoursEnabled" />
        </Field>
        <Field label="Start" nested disabled={!quietHours}>
          <Select settingKey="quietHoursStart" options={TIME_OPTIONS} defaultValue="22:00" />
        </Field>
        <Field label="End" nested disabled={!quietHours}>
          <Select settingKey="quietHoursEnd" options={TIME_OPTIONS} defaultValue="07:00" />
        </Field>
      </Panel>

      <Panel
        title="Outside the app"
        subtitle="New-release alerts to your phone or chat: ntfy, Discord, Telegram or a webhook"
      >
        <AlertChannels />
      </Panel>
    </div>
  );
}
