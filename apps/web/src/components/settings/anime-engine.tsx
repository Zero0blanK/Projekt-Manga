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
import { Download, ExternalLink, Play, RefreshCw, Square, Trash2, X } from 'lucide-react';
import { ActionButton, LoadingBlock, ToggleSwitch } from '@/components/settings/field-controls';
import { ProMaSolverSection } from '@/components/settings/proma-solver-section';
import { useConfirm } from '@/hooks/use-confirm';
import { toast } from '@/hooks/use-toast';
import { queryClient, queryKeys } from '@/lib/query-client';
import { reportError } from '@/lib/report-error';

const ANIME_ENGINE_KEY = queryKeys.animeEngine;

const STEP_LABELS = {
  engine: 'Downloading ProMa-Engines',
  libs: 'Downloading runtime libraries',
  runtime: 'Downloading Java 21 runtime',
  unpack: 'Unpacking Java 21 runtime',
} as const;

const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
const compactSize = (bytes: number) => {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
};

function formatRuntime(runtime: string | null | undefined): string {
  if (!runtime) return 'Java 21';
  if (runtime === 'rust-proma-engines') return 'Rust host · 0 MB Java idle';
  return `Java ${runtime}`;
}

/**
 * Settings › Extensions › Engine (ProMa-Engines): installs, starts, stops, updates, and
 * configures the unified Rust + micro-JVM engine for both Mihon (manga) and Aniyomi (anime)
 * APK extensions.
 */
export function AnimeEngine() {
  const engine = useQuery(
    {
      queryKey: ANIME_ENGINE_KEY,
      queryFn: ({ signal }) => getAnimeEngine(signal),
      retry: false,
      refetchInterval: (query) =>
        query.state.data?.state === 'downloading' ||
        query.state.data?.state === 'starting' ||
        query.state.data?.cloudflareBypass?.managedFlareSolverr.downloading
          ? 1000
          : false,
    },
    queryClient,
  );
  const [busy, setBusy] = useState(false);
  const [keepData, setKeepData] = useState(true);
  const { confirm, dialog } = useConfirm();

  const act = async (
    run: () => Promise<AnimeEngineStatus>,
    failed: string,
    done?: string | ((next: AnimeEngineStatus) => string | undefined),
  ) => {
    setBusy(true);
    try {
      const next = await run();
      queryClient.setQueryData(ANIME_ENGINE_KEY, next);
      const text = typeof done === 'function' ? done(next) : done;
      if (text) toast({ description: text });
    } catch (error) {
      reportError(error, failed);
    } finally {
      setBusy(false);
      // A start, stop, install, or remove changes available manga and anime APK sources.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ANIME_ENGINE_KEY }),
        queryClient.invalidateQueries({ queryKey: queryKeys.sources }),
        queryClient.invalidateQueries({ queryKey: ['extensions', 'anime'] }),
        queryClient.invalidateQueries({ queryKey: ['suwayomi'] }),
      ]);
    }
  };

  const status = engine.data;
  if (engine.isPending) return <LoadingBlock label="Loading ProMa-Engines status" rows={3} />;
  if (!status) {
    return (
      <p role="alert" className="text-xs text-destructive">
        Couldn&apos;t read ProMa-Engines&apos; state.
      </p>
    );
  }
  if (status.external) {
    return (
      <div className="rounded-xl border border-primary/25 bg-primary/[0.04] px-3.5 py-3 text-xs text-muted-foreground">
        Using an externally managed ProMa-Engines instance configured via{' '}
        <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
          PROMA_ENGINES_URL
        </code>{' '}
        or{' '}
        <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
          ANIME_ENGINE_URL
        </code>
        . Lifecycle controls are managed outside the app.
      </div>
    );
  }
  if (!status.supported) {
    return (
      <p className="text-xs text-muted-foreground">
        ProMa-Engines needs a compatible runtime, and no build is published for this computer. You
        can still connect an external Suwayomi server below.
      </p>
    );
  }

  const download = status.download;
  const percent =
    download?.total && download.total > 0
      ? Math.min(100, Math.round((download.received / download.total) * 100))
      : null;

  return (
    <div className="space-y-4">
      {status.state === 'not-installed' && (
        <div className="space-y-3.5">
          <p className="text-xs leading-relaxed text-muted-foreground">
            One lightweight engine runs both <strong>Mihon (manga)</strong> and{' '}
            <strong>Aniyomi (anime)</strong> APK extension packages locally. Downloads the native
            Rust host, thin DEX worker, and Java 21 runtime unmodified from their publishers — the
            JVM stays at 0 MB RAM while idle.
          </p>

          {status.error && (
            <p
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              The download didn&apos;t finish: {status.error}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <LicenseLinks repository={status.repository} licenses={status.licenses} />
            <button
              type="button"
              disabled={busy}
              onClick={() => void act(installAnimeEngine, "Couldn't start the download.")}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-xs font-medium text-primary-foreground shadow-sm transition hover:opacity-95 disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              Install ProMa-Engines
            </button>
          </div>
        </div>
      )}

      {status.state === 'downloading' && (
        <div className="space-y-2.5 rounded-xl border border-border/50 bg-muted/30 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground" role="status">
              {STEP_LABELS[download?.step ?? 'engine']}
              {percent !== null ? ` · ${percent}%` : '…'}
            </p>
            {download && download.received > 0 && (
              <span className="text-[11px] tabular-nums text-muted-foreground">
                {compactSize(download.received)}
                {download.total ? ` / ${compactSize(download.total)}` : ''}
              </span>
            )}
          </div>
          <div
            role="progressbar"
            aria-label="ProMa-Engines download"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
            className="h-2 overflow-hidden rounded-full bg-muted"
          >
            <div
              className={`h-full rounded-full bg-primary transition-all ${percent === null ? 'w-1/3 animate-pulse' : ''}`}
              style={percent !== null ? { width: `${percent}%` } : undefined}
            />
          </div>
          <div className="flex justify-end pt-1">
            <ActionButton
              disabled={busy}
              onClick={() => void act(cancelAnimeEngineInstall, "Couldn't cancel the download.")}
            >
              <span className="inline-flex items-center gap-1.5">
                <X className="h-3.5 w-3.5" />
                Cancel
              </span>
            </ActionButton>
          </div>
        </div>
      )}

      {status.version && status.state !== 'downloading' && status.state !== 'not-installed' && (
        <div className="space-y-4">
          {/* Metrics + Primary Actions */}
          <div className="flex flex-col gap-3 rounded-xl border border-border/50 bg-muted/25 p-3.5 sm:flex-row sm:items-center sm:justify-between">
            <dl className="grid grid-cols-2 gap-x-5 gap-y-2 text-xs sm:flex sm:flex-wrap sm:items-center sm:gap-x-6">
              <div>
                <dt className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                  Version
                </dt>
                <dd className="mt-0.5 font-medium tabular-nums text-foreground">
                  {status.version}
                </dd>
              </div>
              <div>
                <dt className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                  Runtime
                </dt>
                <dd className="mt-0.5 font-medium text-foreground">
                  {formatRuntime(status.runtime)}
                </dd>
              </div>
              <div>
                <dt className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                  Disk usage
                </dt>
                <dd className="mt-0.5 font-medium tabular-nums text-foreground">
                  {megabytes(status.diskBytes)}
                </dd>
              </div>
            </dl>

            <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
              {status.state === 'running' || status.state === 'starting' ? (
                <ActionButton
                  disabled={busy}
                  onClick={() => void act(stopAnimeEngine, "Couldn't stop ProMa-Engines.")}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Square className="h-3 w-3" />
                    Stop
                  </span>
                </ActionButton>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(startAnimeEngine, "Couldn't start ProMa-Engines.")}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition hover:opacity-95 disabled:opacity-50"
                >
                  <Play className="h-3 w-3" />
                  Start
                </button>
              )}

              {status.update ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(updateAnimeEngine, "Couldn't start the update.")}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-primary/50 bg-primary/10 px-3 py-1.5 text-xs font-medium text-primary transition hover:bg-primary/15 disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  Update to {status.update.version}
                  {typeof status.update.downloadBytes === 'number' &&
                  status.update.downloadBytes > 0
                    ? ` (${compactSize(status.update.downloadBytes)})`
                    : ''}
                </button>
              ) : (
                <ActionButton
                  disabled={busy}
                  onClick={() =>
                    void act(checkAnimeEngineUpdates, "Couldn't check for updates.", (next) =>
                      next.update
                        ? `ProMa-Engines ${next.update.version} is available.`
                        : 'You have the latest versions.',
                    )
                  }
                >
                  <span className="inline-flex items-center gap-1.5">
                    <RefreshCw className="h-3 w-3" />
                    Check for updates
                  </span>
                </ActionButton>
              )}
            </div>
          </div>

          {status.state === 'error' && (
            <div
              role="alert"
              className="space-y-1.5 rounded-xl border border-destructive/30 bg-destructive/10 p-3"
            >
              <p className="text-xs font-medium text-destructive">{status.error}</p>
              {status.lastLines.length > 0 && (
                <pre className="max-h-36 overflow-auto rounded-lg bg-background/80 p-2 text-[11px] leading-snug text-muted-foreground">
                  {status.lastLines.join('\n')}
                </pre>
              )}
            </div>
          )}

          {/* Engine Behaviour Toggles */}
          <div className="divide-y divide-border/45 rounded-xl border border-border/50 bg-background/50">
            <div className="flex items-center justify-between gap-4 px-3.5 py-3">
              <div className="min-w-0">
                <div className="text-xs font-medium text-foreground">Start with the server</div>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  Starts ProMa-Engines automatically when the app starts.
                </p>
              </div>
              <ToggleSwitch
                label="Start with the server"
                on={status.startWithServer !== false}
                disabled={busy}
                onToggle={() => {
                  const next = status.startWithServer === false;
                  void act(() => setAnimeEngineStartWithServer(next), "Couldn't save that.");
                }}
              />
            </div>

            <div className="flex items-center justify-between gap-4 px-3.5 py-3">
              <div className="min-w-0">
                <div className="text-xs font-medium text-foreground">Update automatically</div>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  Installs verified ProMa-Engines releases when a newer version is found.
                </p>
              </div>
              <ToggleSwitch
                label="Update automatically when there’s a new version"
                on={status.autoUpdate !== false}
                disabled={busy}
                onToggle={() => {
                  const next = status.autoUpdate === false;
                  void act(() => setAnimeEngineAutoUpdate(next), "Couldn't save that.");
                }}
              />
            </div>
          </div>

          {/* Cloudflare Solver (FlareSolverr / Byparr) */}
          {status.cloudflareBypass && (
            <ProMaSolverSection solver={status.cloudflareBypass} disabled={busy} onMutate={act} />
          )}

          {/* Footer: Credits + Uninstall */}
          <div className="flex flex-col gap-3 border-t border-border/45 pt-3.5 sm:flex-row sm:items-center sm:justify-between">
            <LicenseLinks repository={status.repository} licenses={status.licenses} />

            <div className="flex flex-wrap items-center justify-end gap-3">
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={keepData}
                  onChange={(event) => setKeepData(event.target.checked)}
                />
                Keep installed extensions
              </label>
              <ActionButton
                variant="destructive"
                disabled={busy}
                onClick={async () => {
                  const confirmed = await confirm({
                    title: 'Uninstall ProMa-Engines?',
                    description: keepData
                      ? 'The engine binary, worker, and Java runtime are deleted. Installed manga and anime extensions and their settings are kept for when you reinstall.'
                      : 'The engine, its Java runtime, and all installed manga and anime extensions with their settings are deleted. Titles in your library stay until you reinstall.',
                    confirmLabel: 'Uninstall',
                  });
                  if (!confirmed) return;
                  void act(() => removeAnimeEngine(keepData), "Couldn't uninstall ProMa-Engines.");
                }}
              >
                <span className="inline-flex items-center gap-1.5">
                  <Trash2 className="h-3 w-3" />
                  Uninstall
                </span>
              </ActionButton>
            </div>
          </div>
        </div>
      )}

      {dialog}
    </div>
  );
}

function LicenseLinks({
  repository,
  licenses,
}: {
  repository: string;
  licenses: AnimeEngineStatus['licenses'];
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
      <a
        href={`https://github.com/${repository}`}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1 font-medium text-foreground/85 underline-offset-2 hover:underline"
      >
        {repository}
        <ExternalLink className="h-3 w-3" />
      </a>
      {licenses.length > 0 && (
        <span>
          ·{' '}
          {licenses.map((item, index) => (
            <span key={item.name}>
              {index > 0 && ', '}
              <a
                href={item.url}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-2 hover:text-foreground"
              >
                {item.name}
              </a>{' '}
              ({item.license})
            </span>
          ))}
        </span>
      )}
    </div>
  );
}
