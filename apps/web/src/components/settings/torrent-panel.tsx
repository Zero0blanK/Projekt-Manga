'use client';

import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  createTorrentIndexer,
  deleteTorrentIndexer,
  getTorrentSettings,
  getTorrentStatus,
  listTorrentIndexers,
  testTorrentEngine,
  updateTorrentIndexer,
  updateTorrentSettings,
  type TorrentIndexer,
  type TorrentIndexerFormat,
  type TorrentSettings,
  type TorrentStatus,
} from '@projekt-manga/api-client';
import { CONTENT_KIND_VALUES, isContentKind, type ContentKind } from '@projekt-manga/types';
import { ActionButton, LoadingBlock, ToggleSwitch } from '@/components/settings/field-controls';
import { SelectMenu } from '@/components/ui/select-menu';
import { useConfirm } from '@/hooks/use-confirm';
import { KIND_META } from '@/lib/content-kinds';
import { describeLoadError } from '@/lib/load-error';
import { queryClient, queryKeys } from '@/lib/query-client';

const SETTINGS_KEY = ['torrent', 'settings'] as const;
const STATUS_KEY = ['torrent', 'status'] as const;
const INDEXERS_KEY = ['torrent', 'indexers'] as const;

const INPUT =
  'w-full rounded-lg border border-border/60 bg-background px-3 py-1.5 text-sm text-foreground outline-none focus:border-primary/60';

const FORMAT_OPTIONS: ReadonlyArray<{ value: TorrentIndexerFormat; label: string }> = [
  { value: 'torznab', label: 'Torznab (Prowlarr / Jackett)' },
  { value: 'rss', label: 'RSS feed' },
];

const KIND_OPTIONS = CONTENT_KIND_VALUES.map((value) => ({
  value,
  label: KIND_META[value].label,
}));

const DEFAULT_INDEXER_KIND: ContentKind =
  CONTENT_KIND_VALUES[CONTENT_KIND_VALUES.length - 1] ?? CONTENT_KIND_VALUES[0];

const errorText = (error: unknown, fallback: string) =>
  describeLoadError(error) ?? (error instanceof Error && error.message ? error.message : fallback);

const refreshTorrentQueries = () =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.sources }),
    queryClient.invalidateQueries({ queryKey: ['torrent'] }),
  ]);

/**
 * Settings › Extensions › Torrent sources: configure an optional TorrServer instance for
 * sequential HTTP streaming and manage user-supplied Torznab/RSS indexers.
 *
 * No trackers or feeds are bundled; every URL is added explicitly by the administrator.
 */
export function TorrentPanel() {
  const settingsQuery = useQuery<TorrentSettings>(
    {
      queryKey: SETTINGS_KEY,
      queryFn: ({ signal }) => getTorrentSettings(signal),
      retry: false,
    },
    queryClient,
  );
  const statusQuery = useQuery<TorrentStatus>(
    {
      queryKey: STATUS_KEY,
      queryFn: ({ signal }) => getTorrentStatus(signal),
      retry: false,
    },
    queryClient,
  );
  const indexersQuery = useQuery<TorrentIndexer[]>(
    {
      queryKey: INDEXERS_KEY,
      queryFn: ({ signal }) => listTorrentIndexers(signal),
      retry: false,
    },
    queryClient,
  );

  const [torrServerUrl, setTorrServerUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [allowLocal, setAllowLocal] = useState(false);
  const [settingsLoaded, setSettingsLoaded] = useState(false);

  const [busySettings, setBusySettings] = useState(false);
  const [testing, setTesting] = useState(false);
  const [settingsMessage, setSettingsMessage] = useState('');

  // Add-indexer form state
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [format, setFormat] = useState<TorrentIndexerFormat>('torznab');
  const [kind, setKind] = useState<ContentKind>(DEFAULT_INDEXER_KIND);
  const [lang, setLang] = useState('en');
  const [apiKey, setApiKey] = useState('');
  const [isNSFW, setIsNSFW] = useState(false);
  const [addingIndexer, setAddingIndexer] = useState(false);
  const [indexerMessage, setIndexerMessage] = useState('');
  const [busyIndexerIds, setBusyIndexerIds] = useState<Set<string>>(new Set());

  const { confirm, dialog } = useConfirm();

  useEffect(() => {
    if (settingsQuery.data && !settingsLoaded) {
      setTorrServerUrl(settingsQuery.data.torrserver_url);
      setUsername(settingsQuery.data.username ?? '');
      setAllowLocal(settingsQuery.data.allow_local_indexers);
      setSettingsLoaded(true);
    }
  }, [settingsQuery.data, settingsLoaded]);

  if (settingsQuery.isError) {
    return (
      <p className="text-xs text-muted-foreground">
        Torrent sources need administrator access to a server that supports them.
      </p>
    );
  }

  if (settingsQuery.isPending) {
    return <LoadingBlock label="Loading torrent source settings" rows={3} />;
  }

  const savedSettings = settingsQuery.data;
  const status = statusQuery.data;
  const indexers = indexersQuery.data ?? [];

  const setIndexerBusy = (id: string, busy: boolean) =>
    setBusyIndexerIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });

  const handleSaveSettings = async (clearPassword = false) => {
    setBusySettings(true);
    setSettingsMessage('');
    try {
      const saved = await updateTorrentSettings({
        torrserver_url: torrServerUrl.trim(),
        username: username.trim() || null,
        ...(!clearPassword && password ? { password } : {}),
        ...(clearPassword ? { clear_password: true } : {}),
        allow_local_indexers: allowLocal,
      });
      queryClient.setQueryData(SETTINGS_KEY, saved);
      setTorrServerUrl(saved.torrserver_url);
      setUsername(saved.username ?? '');
      setPassword('');
      setAllowLocal(saved.allow_local_indexers);
      await refreshTorrentQueries();
      if (!saved.torrserver_url) {
        setSettingsMessage('Saved. TorrServer streaming is turned off.');
      } else {
        const nextStatus = await testTorrentEngine();
        queryClient.setQueryData(STATUS_KEY, nextStatus);
        setSettingsMessage(
          nextStatus.connected
            ? `Saved. Connected to TorrServer${nextStatus.version ? ` (${nextStatus.version})` : ''}.`
            : `Saved, but TorrServer didn't answer: ${nextStatus.error ?? 'unreachable'}.`,
        );
      }
    } catch (error) {
      setSettingsMessage(errorText(error, "Couldn't save torrent settings."));
    } finally {
      setPassword('');
      setBusySettings(false);
    }
  };

  const handleToggleAllowLocal = async () => {
    const nextAllow = !allowLocal;
    setAllowLocal(nextAllow);
    setBusySettings(true);
    setSettingsMessage('');
    try {
      const saved = await updateTorrentSettings({ allow_local_indexers: nextAllow });
      queryClient.setQueryData(SETTINGS_KEY, saved);
      setAllowLocal(saved.allow_local_indexers);
      await refreshTorrentQueries();
    } catch (error) {
      setAllowLocal(!nextAllow);
      setSettingsMessage(errorText(error, "Couldn't update local indexer access."));
    } finally {
      setBusySettings(false);
    }
  };

  const handleTestEngine = async () => {
    setTesting(true);
    setSettingsMessage('');
    try {
      const nextStatus = await testTorrentEngine();
      queryClient.setQueryData(STATUS_KEY, nextStatus);
      setSettingsMessage(
        nextStatus.engine === 'unconfigured'
          ? 'Enter and save a TorrServer URL first.'
          : nextStatus.connected
            ? `Connected to TorrServer${nextStatus.version ? ` (${nextStatus.version})` : ''}.`
            : nextStatus.error || 'Could not reach TorrServer.',
      );
    } catch (error) {
      setSettingsMessage(errorText(error, "Couldn't reach TorrServer."));
    } finally {
      setTesting(false);
    }
  };

  const handleAddIndexer = async () => {
    setAddingIndexer(true);
    setIndexerMessage('');
    try {
      await createTorrentIndexer({
        name: name.trim(),
        url: url.trim(),
        format,
        kind,
        lang: lang.trim() || 'en',
        isNSFW,
        enabled: true,
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
      });
      setName('');
      setUrl('');
      setApiKey('');
      setIsNSFW(false);
      setIndexerMessage('Indexer added. It now appears in Discover.');
      await refreshTorrentQueries();
    } catch (error) {
      setIndexerMessage(errorText(error, "Couldn't add that indexer."));
    } finally {
      setAddingIndexer(false);
    }
  };

  const handleToggleIndexer = async (indexer: TorrentIndexer) => {
    setIndexerBusy(indexer.id, true);
    setIndexerMessage('');
    try {
      await updateTorrentIndexer(indexer.id, { enabled: !indexer.enabled });
      await refreshTorrentQueries();
    } catch (error) {
      setIndexerMessage(errorText(error, `Couldn't update ${indexer.name}.`));
    } finally {
      setIndexerBusy(indexer.id, false);
    }
  };

  const handleDeleteIndexer = async (indexer: TorrentIndexer) => {
    const confirmed = await confirm({
      title: `Remove ${indexer.name}?`,
      description:
        'This indexer will stop appearing in Discover. Titles already in your library remain, but episodes from this indexer cannot be resolved until it is added again.',
      confirmLabel: 'Remove indexer',
    });
    if (!confirmed) return;

    setIndexerBusy(indexer.id, true);
    setIndexerMessage('');
    try {
      await deleteTorrentIndexer(indexer.id);
      setIndexerMessage(`${indexer.name} removed.`);
      await refreshTorrentQueries();
    } catch (error) {
      setIndexerMessage(errorText(error, `Couldn't remove ${indexer.name}.`));
    } finally {
      setIndexerBusy(indexer.id, false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-border/60 bg-background/40 p-4 text-xs text-muted-foreground">
        No trackers or feeds are built in. Point at your own Torznab (Prowlarr / Jackett) or RSS
        feeds, and optionally connect a self-hosted TorrServer instance for sequential HTTP
        streaming.
      </div>

      {status && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/60 bg-background/40 px-4 py-3 text-xs">
          <div className="flex items-center gap-2">
            <span
              aria-hidden="true"
              className={`h-2 w-2 rounded-full ${
                status.connected
                  ? 'bg-emerald-500'
                  : status.engine === 'torrserver'
                    ? 'bg-destructive'
                    : 'bg-muted-foreground/40'
              }`}
            />
            <span className="font-medium text-foreground">
              {status.engine === 'unconfigured'
                ? 'TorrServer not configured'
                : status.connected
                  ? `TorrServer connected${status.version ? ` · ${status.version}` : ''}`
                  : 'TorrServer unreachable'}
            </span>
          </div>
          <span className="text-muted-foreground">
            {status.enabled_indexer_count} of {status.indexer_count}{' '}
            {status.indexer_count === 1 ? 'indexer' : 'indexers'} enabled
          </span>
        </div>
      )}

      <form
        aria-label="TorrServer streaming bridge"
        className="space-y-3 rounded-xl border border-border/60 bg-background/40 p-4"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSaveSettings(false);
        }}
      >
        <div>
          <h3 className="text-sm font-medium text-foreground">TorrServer streaming bridge</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Optional self-hosted TorrServer URL used to turn magnet links and .torrent files into
            seekable HTTP streams.
          </p>
        </div>

        <input
          aria-label="TorrServer URL"
          placeholder="http://127.0.0.1:8090"
          type="url"
          value={torrServerUrl}
          onChange={(event) => setTorrServerUrl(event.target.value)}
          className={INPUT}
        />

        <div className="grid gap-2 sm:grid-cols-2">
          <input
            aria-label="TorrServer username (optional)"
            placeholder="Username (optional Basic Auth)"
            autoComplete="off"
            spellCheck={false}
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            className={INPUT}
          />
          <input
            aria-label="TorrServer password (optional)"
            placeholder={
              savedSettings?.has_auth
                ? 'Password saved — type to replace'
                : 'Password (optional Basic Auth)'
            }
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={password}
            disabled={!username.trim()}
            onChange={(event) => setPassword(event.target.value)}
            className={INPUT}
          />
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-border/40 pt-3">
          <div>
            <div className="text-xs font-medium text-foreground">Allow local indexers</div>
            <div className="text-xs text-muted-foreground">
              Permit loopback Torznab/RSS URLs such as local Prowlarr or Jackett (127.0.0.1 /
              localhost).
            </div>
          </div>
          <ToggleSwitch
            label="Allow local indexers"
            on={allowLocal}
            disabled={busySettings}
            onToggle={() => void handleToggleAllowLocal()}
          />
        </div>

        <div className="flex flex-wrap justify-end gap-2 pt-1">
          {savedSettings?.has_auth && (
            <ActionButton disabled={busySettings} onClick={() => void handleSaveSettings(true)}>
              Remove password
            </ActionButton>
          )}
          {savedSettings?.torrserver_url && (
            <ActionButton
              disabled={busySettings || testing}
              onClick={() => void handleTestEngine()}
            >
              {testing ? 'Testing…' : 'Test connection'}
            </ActionButton>
          )}
          <button
            type="submit"
            disabled={busySettings}
            className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
          >
            {busySettings ? 'Saving…' : 'Save'}
          </button>
        </div>

        {settingsMessage && (
          <p role="status" className="text-xs text-muted-foreground">
            {settingsMessage}
          </p>
        )}
      </form>

      <div className="space-y-3 rounded-xl border border-border/60 bg-background/40 p-4">
        <div>
          <h3 className="text-sm font-medium text-foreground">Torznab / RSS indexers</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Enabled indexers appear as sources in Discover. API keys are encrypted at rest and never
            shown again.
          </p>
        </div>

        <form
          aria-label="Add torrent indexer"
          className="space-y-2 border-t border-border/40 pt-3"
          onSubmit={(event) => {
            event.preventDefault();
            void handleAddIndexer();
          }}
        >
          <div className="grid gap-2 sm:grid-cols-2">
            <input
              aria-label="Indexer name"
              placeholder="Name (e.g. My Prowlarr Feed)"
              required
              value={name}
              onChange={(event) => setName(event.target.value)}
              className={INPUT}
            />
            <input
              aria-label="Indexer URL"
              placeholder="https://… or http://127.0.0.1:9696/1/api"
              type="url"
              required
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              className={INPUT}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SelectMenu
              label="Indexer format"
              value={format}
              options={FORMAT_OPTIONS}
              onChange={(value) => setFormat(value === 'rss' ? 'rss' : 'torznab')}
            />
            <SelectMenu
              label="Content kind"
              value={kind}
              options={KIND_OPTIONS}
              onChange={(value) => {
                if (isContentKind(value)) setKind(value);
              }}
              className="min-w-28"
            />
            <input
              aria-label="Language code"
              placeholder="Lang (en)"
              value={lang}
              onChange={(event) => setLang(event.target.value)}
              className="w-24 rounded-lg border border-border/60 bg-background px-3 py-1.5 text-xs text-foreground outline-none focus:border-primary/60"
            />
            <input
              aria-label="API key (optional)"
              placeholder="API key (optional)"
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              className="min-w-40 flex-1 rounded-lg border border-border/60 bg-background px-3 py-1.5 text-xs text-foreground outline-none focus:border-primary/60"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={isNSFW}
                onChange={(event) => setIsNSFW(event.target.checked)}
              />
              Mark indexer as adult (18+)
            </label>
            <button
              type="submit"
              disabled={addingIndexer}
              className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
            >
              {addingIndexer ? 'Adding…' : 'Add indexer'}
            </button>
          </div>
        </form>

        {indexerMessage && (
          <p role="status" className="text-xs text-muted-foreground">
            {indexerMessage}
          </p>
        )}

        {indexersQuery.isPending ? (
          <LoadingBlock label="Loading torrent indexers" rows={2} />
        ) : indexersQuery.isError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-3 text-xs text-destructive"
          >
            <span>{errorText(indexersQuery.error, "Couldn't load torrent indexers.")}</span>
            <ActionButton onClick={() => void indexersQuery.refetch()}>Retry</ActionButton>
          </div>
        ) : indexers.length === 0 ? (
          <p className="border-t border-border/40 pt-3 text-xs text-muted-foreground">
            No torrent indexers configured yet.
          </p>
        ) : (
          <div className="divide-y divide-border/40 border-t border-border/40">
            {indexers.map((indexer) => {
              const rowBusy = busyIndexerIds.has(indexer.id);
              const kindLabel = KIND_META[indexer.kind]?.label ?? indexer.kind;
              return (
                <div
                  key={indexer.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {indexer.name}
                      </span>
                      <span className="rounded border border-border/60 px-1.5 py-0.5 text-[10px] font-medium uppercase text-muted-foreground">
                        {indexer.format}
                      </span>
                      <span className="rounded border border-border/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {kindLabel}
                      </span>
                      <span className="rounded border border-border/60 px-1.5 py-0.5 text-[10px] font-medium uppercase text-muted-foreground">
                        {indexer.lang}
                      </span>
                      {indexer.isNSFW && (
                        <span className="rounded border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
                          18+
                        </span>
                      )}
                      {indexer.has_api_key && (
                        <span className="text-[10px] text-muted-foreground">API key saved</span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">
                      {indexer.url}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    <ToggleSwitch
                      label={`Enable ${indexer.name}`}
                      on={indexer.enabled}
                      disabled={rowBusy}
                      onToggle={() => void handleToggleIndexer(indexer)}
                    />
                    <ActionButton
                      variant="destructive"
                      disabled={rowBusy}
                      onClick={() => void handleDeleteIndexer(indexer)}
                    >
                      Remove
                    </ActionButton>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {dialog}
    </div>
  );
}
