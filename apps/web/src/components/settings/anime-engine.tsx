'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  cancelAnimeEngineInstall,
  checkAnimeEngineUpdates,
  getAnimeEngine,
  installAnimeEngine,
  removeAnimeEngine,
  setAnimeEngineAutoUpdate,
  setAnimeEngineStartWithServer,
  startAnimeEngine,
  stopAnimeEngine,
  updateAnimeEngine,
  type AnimeEngineStatus,
} from '@projekt-manga/api-client';
import { useConfirm } from '@/hooks/use-confirm';
import { queryClient, queryKeys } from '@/lib/query-client';
import { reportError } from '@/lib/report-error';

const ANIME_ENGINE_KEY = ['anime-engine'] as const;

const STATE_LABELS: Record<AnimeEngineStatus['state'], string> = {
  'not-installed': 'Not installed',
  downloading: 'Downloading',
  stopped: 'Stopped',
  starting: 'Starting…',
  running: 'Running',
  error: 'Stopped with an error',
};

const STEP_LABELS = {
  engine: 'Downloading the engine',
  libs: 'Downloading runtime libraries',
  runtime: 'Downloading Java',
  unpack: 'Unpacking Java',
} as const;

const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
const compactSize = (bytes: number) => {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
};

const button =
  'rounded-lg border border-border/60 px-3 py-1.5 text-xs font-medium text-foreground transition hover:bg-accent disabled:opacity-50';

/**
 * Settings › Extensions › Anime engine: installs, starts and stops the engine that runs
 * Aniyomi anime extensions, the way the extension engine above runs Mihon ones.
 */
export function AnimeEngine() {
  const engine = useQuery(
    {
      queryKey: ANIME_ENGINE_KEY,
      queryFn: ({ signal }) => getAnimeEngine(signal),
      retry: false,
      // Progress while something is under way.
      refetchInterval: (query) =>
        query.state.data?.state === 'downloading' || query.state.data?.state === 'starting'
          ? 1000
          : false,
    },
    queryClient,
  );
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [keepData, setKeepData] = useState(true);
  const { confirm, dialog } = useConfirm();

  const act = async (
    run: () => Promise<AnimeEngineStatus>,
    failed: string,
    done?: string | ((next: AnimeEngineStatus) => string | undefined),
  ) => {
    setBusy(true);
    setMessage('');
    try {
      const next = await run();
      queryClient.setQueryData(ANIME_ENGINE_KEY, next);
      const text = typeof done === 'function' ? done(next) : done;
      if (text) setMessage(text);
    } catch (error) {
      reportError(error, failed);
    } finally {
      setBusy(false);
      // A start or stop changes which anime sources and extensions there are.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ANIME_ENGINE_KEY }),
        queryClient.invalidateQueries({ queryKey: queryKeys.sources }),
        queryClient.invalidateQueries({ queryKey: ['extensions', 'anime'] }),
      ]);
    }
  };

  const status = engine.data;
  if (engine.isPending) return <p className="text-xs text-muted-foreground">Loading…</p>;
  if (!status) {
    return (
      <p className="text-xs text-destructive">Couldn&apos;t read the anime engine&apos;s state.</p>
    );
  }
  if (status.external) {
    return (
      <p className="text-xs text-muted-foreground">
        Using the anime engine set by <code>ANIME_ENGINE_URL</code>; it is managed outside the app.
      </p>
    );
  }
  if (!status.supported) {
    return (
      <p className="text-xs text-muted-foreground">
        The anime engine needs a Java runtime, and none is published for this computer.
      </p>
    );
  }

  const download = status.download;
  const percent =
    download?.total && download.total > 0
      ? Math.min(100, Math.round((download.received / download.total) * 100))
      : null;

  return (
    <div className="space-y-3">
      {status.state === 'not-installed' && (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            Runs anime extension packages on this computer, out of sight. It downloads the engine
            and a Java runtime, about 230 MB, unmodified from their publishers.{' '}
            <a
              href={`https://github.com/${status.repository}`}
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              Source
            </a>
          </p>
          <p className="text-xs text-muted-foreground">
            Licenses:{' '}
            {status.licenses.map((item, index) => (
              <span key={item.name}>
                {index > 0 && ', '}
                <a href={item.url} target="_blank" rel="noreferrer" className="underline">
                  {item.name}
                </a>{' '}
                ({item.license})
              </span>
            ))}
          </p>
          {status.error && (
            <p role="alert" className="text-xs text-destructive">
              The download didn&apos;t finish: {status.error}
            </p>
          )}
          <div className="flex justify-end">
            <button
              type="button"
              disabled={busy}
              onClick={() => void act(installAnimeEngine, "Couldn't start the download.")}
              className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
            >
              Download
            </button>
          </div>
        </div>
      )}

      {status.state === 'downloading' && (
        <div className="space-y-2">
          <p className="text-sm" role="status">
            {STEP_LABELS[download?.step ?? 'engine']}
            {percent !== null ? `: ${percent}%` : '…'}
          </p>
          <div
            role="progressbar"
            aria-label="Anime engine download"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
            className="h-1.5 overflow-hidden rounded-full bg-muted"
          >
            <div
              className={`h-full bg-primary transition-all ${percent === null ? 'w-1/3 animate-pulse' : ''}`}
              style={percent !== null ? { width: `${percent}%` } : undefined}
            />
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              disabled={busy}
              onClick={() => void act(cancelAnimeEngineInstall, "Couldn't cancel the download.")}
              className={button}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {status.version && status.state !== 'downloading' && status.state !== 'not-installed' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-sm">
              <span className="font-medium">{STATE_LABELS[status.state]}</span>
              <span className="text-xs text-muted-foreground">
                {' '}
                · engine {status.version}
                {status.runtime ? ` · Java ${status.runtime}` : ''} · {megabytes(status.diskBytes)}{' '}
                on disk
              </span>
            </p>
            <div className="flex flex-wrap gap-2">
              {status.state === 'running' || status.state === 'starting' ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(stopAnimeEngine, "Couldn't stop the anime engine.")}
                  className={button}
                >
                  Stop
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(startAnimeEngine, "Couldn't start the anime engine.")}
                  className={button}
                >
                  Start
                </button>
              )}
              {status.update ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(updateAnimeEngine, "Couldn't start the update.")}
                  className={button}
                >
                  Update to {status.update.version}
                  {typeof status.update.downloadBytes === 'number' &&
                  status.update.downloadBytes > 0
                    ? ` (${compactSize(status.update.downloadBytes)})`
                    : ''}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void act(checkAnimeEngineUpdates, "Couldn't check for updates.", (next) =>
                      next.update ? undefined : 'You have the latest versions.',
                    )
                  }
                  className={button}
                >
                  Check for updates
                </button>
              )}
            </div>
          </div>
          {status.state === 'error' && (
            <div role="alert" className="space-y-1">
              <p className="text-xs text-destructive">{status.error}</p>
              {status.lastLines.length > 0 && (
                <pre className="max-h-32 overflow-auto rounded-lg bg-muted p-2 text-[11px] leading-snug">
                  {status.lastLines.join('\n')}
                </pre>
              )}
            </div>
          )}
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={status.startWithServer === true}
              disabled={busy}
              onChange={(event) => {
                const next = event.target.checked;
                void act(() => setAnimeEngineStartWithServer(next), "Couldn't save that.");
              }}
            />
            Start with the server
          </label>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={status.autoUpdate !== false}
              disabled={busy}
              onChange={(event) => {
                const next = event.target.checked;
                void act(() => setAnimeEngineAutoUpdate(next), "Couldn't save that.");
              }}
            />
            Update automatically when there’s a new version
          </label>
          <div className="flex flex-wrap items-center justify-end gap-3 border-t border-border/40 pt-3">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={keepData}
                onChange={(event) => setKeepData(event.target.checked)}
              />
              Keep installed anime extensions
            </label>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                const confirmed = await confirm({
                  title: 'Uninstall the anime engine?',
                  description: keepData
                    ? 'Its Java runtime and the engine are deleted. Its extensions and their settings are kept, for when you download it again.'
                    : 'Its Java runtime, the engine, and its extensions with their settings are deleted. Titles added from its sources stay in your library but can’t play until the engine and those extensions are back.',
                  confirmLabel: 'Uninstall',
                });
                if (!confirmed) return;
                void act(() => removeAnimeEngine(keepData), "Couldn't uninstall the anime engine.");
              }}
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs font-medium text-destructive disabled:opacity-50"
            >
              Uninstall
            </button>
          </div>
        </div>
      )}
      {message && (
        <p role="status" className="text-xs text-muted-foreground">
          {message}
        </p>
      )}
      {dialog}
    </div>
  );
}
