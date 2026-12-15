'use client';

import { useEffect, useState, type KeyboardEvent } from 'react';
import {
  addNotificationChannel,
  getNotificationChannels,
  removeNotificationChannel,
  testNotificationChannel,
  updateNotificationChannel,
  type NotificationChannel,
} from '@projekt-manga/api-client';
import { ActionButton, LoadingBlock, ToggleSwitch } from '@/components/settings/field-controls';
import { formatRelative } from '@/lib/manga-data';
import { describeLoadError } from '@/lib/load-error';
import { LoadError } from '@/components/load-error';
import { ApiError } from '@projekt-manga/api-client';

type Kind = NotificationChannel['kind'];

const KINDS: Array<{ kind: Kind; label: string; help: string }> = [
  {
    kind: 'ntfy',
    label: 'ntfy',
    help: 'The topic URL, e.g. https://ntfy.sh/your-secret-topic, and a token if the topic is protected.',
  },
  {
    kind: 'discord',
    label: 'Discord',
    help: 'A channel webhook URL (Channel settings › Integrations › Webhooks).',
  },
  {
    kind: 'telegram',
    label: 'Telegram',
    help: 'Your bot token from @BotFather and the chat id (or @channel) the bot posts in.',
  },
  {
    kind: 'webhook',
    label: 'Webhook',
    help: 'Any URL: it receives a JSON POST with the titles and counts.',
  },
];

const INPUT =
  'w-full rounded-lg border border-border/60 bg-background px-3 py-1.5 text-sm text-foreground outline-none focus:border-primary/60';

/** What failed, then why when the API says (an ended sign-in and bare statuses in words). */
const errorText = (error: unknown, failed: string) => {
  const detail = describeLoadError(error);
  return detail ? `${failed} ${detail}` : failed;
};

/**
 * Settings › Notifications › Outside the app: where new-chapter alerts go when a scheduled
 * update finds chapters. The server keeps each destination encrypted and only ever shows
 * its host back.
 */
export function AlertChannels() {
  const [channels, setChannels] = useState<NotificationChannel[] | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [loadFailure, setLoadFailure] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<Kind>('ntfy');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [message, setMessage] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setLoadFailure(null);
    getNotificationChannels(controller.signal)
      .then((found) => setChannels(Array.isArray(found) ? found : []))
      // An aborted request (this effect cleaned up, as Strict Mode does on mount) says
      // nothing about the server. Only a server without the endpoint (404) means alerts
      // aren't available; anything else (down, offline, an error) can be retried.
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 404) setUnavailable(true);
        else setLoadFailure(error);
      });
    return () => controller.abort();
  }, [attempt]);

  if (unavailable)
    return (
      <p className="text-xs text-muted-foreground">
        Alerts outside the app need a server that supports them.
      </p>
    );
  if (loadFailure)
    return (
      <LoadError error={loadFailure} onRetry={() => setAttempt((n) => n + 1)}>
        Alert channels didn&apos;t load.
      </LoadError>
    );
  if (!channels) return <LoadingBlock label="Loading alert channels" />;

  const replace = (next: NotificationChannel) =>
    setChannels((current) => current?.map((c) => (c.id === next.id ? next : c)) ?? null);

  const act = async (id: string, failed: string, work: () => Promise<void>) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
    setMessage('');
    try {
      await work();
    } catch (error) {
      setMessage(errorText(error, failed));
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  const add = () =>
    act('add', "Couldn't add the channel.", async () => {
      const label = name.trim() || KINDS.find((k) => k.kind === kind)!.label;
      const created = await addNotificationChannel(
        kind === 'telegram'
          ? { kind, name: label, token: token.trim(), chat_id: chatId.trim() }
          : kind === 'ntfy'
            ? { kind, name: label, url: url.trim(), ...(token.trim() && { token: token.trim() }) }
            : { kind, name: label, url: url.trim() },
      );
      setChannels((current) => [...(current ?? []), created]);
      setAdding(false);
      setName('');
      setUrl('');
      setToken('');
      setChatId('');
    });

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        When a scheduled update finds new chapters, one message goes to each channel here, following
        your muted sources, muted categories and quiet hours.
      </p>
      {channels.length > 0 && (
        <ul className="divide-y divide-border/50 rounded-xl border border-border/60">
          {channels.map((channel) => (
            <li key={channel.id} className="flex flex-wrap items-center gap-3 p-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{channel.name}</p>
                <p className="truncate text-xs text-muted-foreground">
                  {KINDS.find((k) => k.kind === channel.kind)?.label} · {channel.destination}
                  {channel.last_error
                    ? ` · Last try failed: ${channel.last_error}`
                    : channel.last_sent_at
                      ? ` · Last sent ${formatRelative(channel.last_sent_at)}`
                      : ''}
                </p>
              </div>
              <ToggleSwitch
                on={channel.enabled}
                disabled={busyIds.has(channel.id)}
                label={`Send alerts to ${channel.name}`}
                onToggle={() =>
                  void act(
                    channel.id,
                    `Couldn't ${channel.enabled ? 'pause' : 'resume'} “${channel.name}”.`,
                    async () =>
                      replace(
                        await updateNotificationChannel(channel.id, { enabled: !channel.enabled }),
                      ),
                  )
                }
              />
              <ActionButton
                disabled={busyIds.has(channel.id)}
                onClick={() =>
                  void act(channel.id, `Couldn't send a test to “${channel.name}”.`, async () =>
                    replace(await testNotificationChannel(channel.id)),
                  )
                }
              >
                Send test
              </ActionButton>
              <ActionButton
                variant="destructive"
                disabled={busyIds.has(channel.id)}
                onClick={() =>
                  void act(channel.id, `Couldn't remove “${channel.name}”.`, async () => {
                    await removeNotificationChannel(channel.id);
                    setChannels((current) => current?.filter((c) => c.id !== channel.id) ?? null);
                  })
                }
              >
                Remove
              </ActionButton>
            </li>
          ))}
        </ul>
      )}
      {adding ? (
        <form
          aria-label="Add an alert channel"
          className="space-y-3 border-t border-border/50 pt-4"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Service">
            {KINDS.map((option, index) => {
              const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
                let nextIndex: number | null = null;
                if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
                  nextIndex = (index + 1) % KINDS.length;
                } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
                  nextIndex = (index - 1 + KINDS.length) % KINDS.length;
                } else if (event.key === 'Home') {
                  nextIndex = 0;
                } else if (event.key === 'End') {
                  nextIndex = KINDS.length - 1;
                }
                if (nextIndex === null) return;
                event.preventDefault();
                setKind(KINDS[nextIndex]!.kind);
                const group = event.currentTarget.closest('[role="radiogroup"]');
                const radios = group?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
                radios?.[nextIndex]?.focus();
              };
              return (
                <button
                  key={option.kind}
                  type="button"
                  role="radio"
                  aria-checked={kind === option.kind}
                  tabIndex={kind === option.kind ? 0 : -1}
                  onKeyDown={handleKeyDown}
                  onClick={() => setKind(option.kind)}
                  className={`rounded-full border px-3 py-1 text-xs ${
                    kind === option.kind
                      ? 'border-primary/60 bg-primary/10 text-primary'
                      : 'border-border/60 text-muted-foreground'
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
          <p className="text-xs text-muted-foreground">
            {KINDS.find((k) => k.kind === kind)?.help}
          </p>
          <input
            aria-label="Name"
            placeholder="Name (optional)"
            maxLength={60}
            value={name}
            onChange={(event) => setName(event.target.value)}
            className={INPUT}
          />
          {kind !== 'telegram' && (
            <input
              aria-label="URL"
              placeholder={kind === 'discord' ? 'https://discord.com/api/webhooks/…' : 'https://…'}
              type="url"
              required
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              className={INPUT}
            />
          )}
          {(kind === 'ntfy' || kind === 'telegram') && (
            <input
              aria-label={kind === 'telegram' ? 'Bot token' : 'Access token (optional)'}
              placeholder={kind === 'telegram' ? 'Bot token' : 'Access token (optional)'}
              type="password"
              autoComplete="off"
              required={kind === 'telegram'}
              value={token}
              onChange={(event) => setToken(event.target.value)}
              className={INPUT}
            />
          )}
          {kind === 'telegram' && (
            <input
              aria-label="Chat id"
              placeholder="Chat id or @channel"
              required
              value={chatId}
              onChange={(event) => setChatId(event.target.value)}
              className={INPUT}
            />
          )}
          <div className="flex justify-end gap-2">
            <ActionButton disabled={busyIds.has('add')} onClick={() => setAdding(false)}>
              Cancel
            </ActionButton>
            <button
              type="submit"
              disabled={busyIds.has('add')}
              className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
            >
              Add channel
            </button>
          </div>
        </form>
      ) : (
        <div>
          <ActionButton onClick={() => setAdding(true)}>Add a channel</ActionButton>
        </div>
      )}
      {message && (
        <p role="alert" className="text-xs text-destructive">
          {message}
        </p>
      )}
    </div>
  );
}
