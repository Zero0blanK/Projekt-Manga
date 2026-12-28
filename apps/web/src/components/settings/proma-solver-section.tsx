'use client';

import { useEffect, useRef, useState } from 'react';
import {
  installAnimeEngineSolver,
  saveAnimeEngineSolverSettings,
  testAnimeEngineSolver,
  uninstallAnimeEngineSolver,
  type AnimeEngineStatus,
  type ProMaFlareSolverrMode,
  type ProMaSolverPatch,
  type ProMaSolverProvider,
  type ProMaSolverStatus,
  type ProMaSolverTestResult,
} from '@projekt-manga/api-client';
import {
  CheckCircle2,
  Download,
  ExternalLink,
  Shield,
  TriangleAlert,
  Trash2,
  Wifi,
} from 'lucide-react';
import { ActionButton, ToggleSwitch } from '@/components/settings/field-controls';
import { SelectMenu } from '@/components/ui/select-menu';
import { useConfirm } from '@/hooks/use-confirm';
import { cn } from '@/lib/utils';

const TIMEOUT_OPTIONS = [60, 90, 120, 180, 240];

const PROVIDER_OPTIONS: Array<{ value: ProMaSolverProvider; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'flaresolverr', label: 'FlareSolverr' },
  { value: 'byparr', label: 'Byparr' },
];

const megabytes = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;

function solverSummaryLabel(solver: ProMaSolverStatus): {
  text: string;
  tone: 'success' | 'warning' | 'primary' | 'muted';
} {
  if (solver.provider === 'off') return { text: 'Off', tone: 'muted' };
  if (solver.provider === 'byparr') return { text: 'Byparr · External', tone: 'primary' };
  if (solver.flareSolverrMode === 'external') {
    return { text: 'FlareSolverr · External', tone: 'primary' };
  }
  const m = solver.managedFlareSolverr;
  if (m.downloading) return { text: 'Downloading…', tone: 'warning' };
  if (m.running) return { text: 'FlareSolverr · Running', tone: 'success' };
  if (m.installed) return { text: 'FlareSolverr · Ready', tone: 'success' };
  return { text: 'FlareSolverr · Not installed', tone: 'muted' };
}

const BADGE_CLASSES = {
  success: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400',
  warning: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  primary: 'bg-primary/15 text-primary',
  muted: 'bg-muted text-muted-foreground',
};

export function ProMaSolverSection({
  solver,
  disabled,
  onMutate,
}: {
  solver: ProMaSolverStatus;
  disabled: boolean;
  onMutate: (run: () => Promise<AnimeEngineStatus>, failed: string, done?: string) => Promise<void>;
}) {
  const [flareUrl, setFlareUrl] = useState(solver.flareSolverrUrl);
  const [byparrUrl, setByparrUrl] = useState(solver.byparrUrl);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ProMaSolverTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const activeCheck = useRef<AbortController | null>(null);
  const { confirm, dialog } = useConfirm();

  useEffect(() => {
    setFlareUrl(solver.flareSolverrUrl);
  }, [solver.flareSolverrUrl]);

  useEffect(() => {
    setByparrUrl(solver.byparrUrl);
  }, [solver.byparrUrl]);

  useEffect(() => {
    setTesting(false);
    setTestResult(null);
    setTestError(null);
    return () => {
      activeCheck.current?.abort();
      activeCheck.current = null;
    };
  }, [solver.provider, solver.flareSolverrMode, solver.flareSolverrUrl, solver.byparrUrl]);

  const busy = disabled || testing;
  const managed = solver.managedFlareSolverr;
  const badge = solverSummaryLabel(solver);

  const clearCheck = () => {
    activeCheck.current?.abort();
    activeCheck.current = null;
    setTesting(false);
    setTestResult(null);
    setTestError(null);
  };

  const savePatch = (patch: ProMaSolverPatch, done?: string) => {
    clearCheck();
    void onMutate(
      () => saveAnimeEngineSolverSettings(patch),
      "Couldn't save solver settings.",
      done,
    );
  };

  const selectProvider = (next: ProMaSolverProvider) => {
    if (next === solver.provider) return;
    const patch: ProMaSolverPatch = { provider: next };
    if (next === 'flaresolverr' && !managed.supported) {
      patch.flare_solverr_mode = 'external';
    }
    savePatch(patch);
  };

  const selectFlareMode = (mode: ProMaFlareSolverrMode) => {
    if (mode === solver.flareSolverrMode) return;
    savePatch({ provider: 'flaresolverr', flare_solverr_mode: mode });
  };

  const runTest = async (provider: ProMaSolverProvider, url?: string) => {
    if (activeCheck.current) return;
    const controller = new AbortController();
    activeCheck.current = controller;
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    try {
      const res = await testAnimeEngineSolver(
        url ? { provider, url } : { provider },
        controller.signal,
      );
      if (activeCheck.current === controller) setTestResult(res);
    } catch (error) {
      if (activeCheck.current === controller) {
        setTestError(error instanceof Error ? error.message : 'Solver connection test failed.');
      }
    } finally {
      if (activeCheck.current === controller) {
        activeCheck.current = null;
        setTesting(false);
      }
    }
  };

  const dlPercent =
    managed.downloading && managed.downloadTotal && managed.downloadTotal > 0
      ? Math.min(100, Math.round(((managed.downloadReceived ?? 0) / managed.downloadTotal) * 100))
      : null;

  return (
    <div className="space-y-3 rounded-xl border border-border/50 bg-background/50 p-3.5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-2.5">
          <span
            aria-hidden
            className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground"
          >
            <Shield className="h-3.5 w-3.5" />
          </span>
          <div>
            <div className="text-xs font-semibold text-foreground">Cloudflare solver</div>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Choose FlareSolverr or Byparr for sources behind Cloudflare checks. Only one runs at a
              time.
            </p>
          </div>
        </div>
        <span
          className={cn(
            'inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium',
            BADGE_CLASSES[badge.tone],
          )}
        >
          {badge.text}
        </span>
      </div>

      {/* 3-way provider selector */}
      <div
        role="radiogroup"
        aria-label="Cloudflare solver provider"
        className="inline-flex flex-wrap gap-1 rounded-lg border border-border/60 bg-muted/35 p-1"
      >
        {PROVIDER_OPTIONS.map((option) => {
          const active = solver.provider === option.value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={busy}
              onClick={() => selectProvider(option.value)}
              className={cn(
                'rounded-md px-3 py-1 text-xs font-medium transition disabled:opacity-50',
                active
                  ? 'bg-background text-foreground shadow-sm ring-1 ring-border/60'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {option.label}
            </button>
          );
        })}
      </div>

      {/* Provider: Off */}
      {solver.provider === 'off' && (
        <p className="text-[11px] text-muted-foreground">
          No background solver runs (0 MB extra RAM). When a source asks for a Cloudflare check, the
          desktop app opens a browser window for you to complete it.
        </p>
      )}

      {/* Provider: FlareSolverr */}
      {solver.provider === 'flaresolverr' && (
        <div className="space-y-3 border-t border-border/45 pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="radiogroup"
              aria-label="FlareSolverr mode"
              className="inline-flex gap-1.5 text-xs"
            >
              <button
                type="button"
                role="radio"
                aria-checked={solver.flareSolverrMode === 'managed'}
                disabled={busy || !managed.supported}
                onClick={() => selectFlareMode('managed')}
                className={cn(
                  'rounded-full border px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-45',
                  solver.flareSolverrMode === 'managed'
                    ? 'border-primary/50 bg-primary/10 text-primary'
                    : 'border-border/60 text-muted-foreground hover:text-foreground',
                )}
              >
                Built-in managed
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={solver.flareSolverrMode === 'external'}
                disabled={busy}
                onClick={() => selectFlareMode('external')}
                className={cn(
                  'rounded-full border px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-45',
                  solver.flareSolverrMode === 'external'
                    ? 'border-primary/50 bg-primary/10 text-primary'
                    : 'border-border/60 text-muted-foreground hover:text-foreground',
                )}
              >
                External URL
              </button>
            </div>
            <a
              href={managed.license.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
            >
              {managed.license.name} ({managed.license.license})
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>

          {!managed.supported && (
            <p className="text-[11px] text-muted-foreground">
              Built-in FlareSolverr binaries are only published for Windows and Linux x64. Use an
              external FlareSolverr URL (e.g. Docker) or switch to Byparr.
            </p>
          )}

          {solver.flareSolverrMode === 'managed' && managed.supported && (
            <div className="space-y-2.5">
              {managed.downloading ? (
                <div className="space-y-1.5 rounded-lg border border-border/50 bg-muted/30 p-3">
                  <p className="text-xs font-medium text-foreground" role="status">
                    Downloading FlareSolverr{dlPercent !== null ? ` · ${dlPercent}%` : '…'}
                  </p>
                  <div
                    role="progressbar"
                    aria-label="FlareSolverr download"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={dlPercent ?? undefined}
                    className="h-1.5 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className={`h-full rounded-full bg-primary transition-all ${dlPercent === null ? 'w-1/3 animate-pulse' : ''}`}
                      style={dlPercent !== null ? { width: `${dlPercent}%` } : undefined}
                    />
                  </div>
                </div>
              ) : managed.installed ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/45 bg-muted/25 px-3 py-2">
                  <div className="text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">
                      FlareSolverr {managed.installed}
                    </span>{' '}
                    ·{' '}
                    {managed.running
                      ? 'running on an isolated local port'
                      : 'starts automatically with ProMa-Engines and stops when idle'}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <ActionButton disabled={busy} onClick={() => void runTest('flaresolverr')}>
                      <span className="inline-flex items-center gap-1">
                        <Wifi className="h-3 w-3" />
                        {testing ? 'Testing…' : 'Test'}
                      </span>
                    </ActionButton>
                    <ActionButton
                      variant="destructive"
                      disabled={busy}
                      onClick={async () => {
                        const ok = await confirm({
                          title: 'Uninstall built-in FlareSolverr?',
                          description:
                            'Deletes the downloaded FlareSolverr binary and its Chromium runtime. You can reinstall it or switch to Byparr anytime.',
                          confirmLabel: 'Uninstall',
                        });
                        if (!ok) return;
                        void onMutate(
                          uninstallAnimeEngineSolver,
                          "Couldn't uninstall FlareSolverr.",
                        );
                      }}
                    >
                      <span className="inline-flex items-center gap-1">
                        <Trash2 className="h-3 w-3" />
                        Uninstall
                      </span>
                    </ActionButton>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/45 bg-muted/20 px-3 py-2.5">
                  <p className="max-w-lg text-[11px] leading-relaxed text-muted-foreground">
                    Downloads the official FlareSolverr release (
                    {managed.downloadBytes ? `~${megabytes(managed.downloadBytes)}` : 'Chromium'})
                    unmodified. Runs on a free local port only while ProMa-Engines is active so it
                    never collides with port 8191 or stays in RAM when idle.
                  </p>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void onMutate(
                        installAnimeEngineSolver,
                        "Couldn't start the FlareSolverr download.",
                      )
                    }
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition hover:opacity-95 disabled:opacity-50"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Install FlareSolverr
                  </button>
                </div>
              )}

              {managed.error && (
                <p role="alert" className="text-xs text-destructive">
                  {managed.error}
                </p>
              )}
            </div>
          )}

          {solver.flareSolverrMode === 'external' && (
            <form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                savePatch(
                  {
                    provider: 'flaresolverr',
                    flare_solverr_mode: 'external',
                    flare_solverr_url: flareUrl.trim(),
                  },
                  'FlareSolverr URL saved.',
                );
              }}
            >
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  aria-label="FlareSolverr server URL"
                  type="url"
                  required
                  value={flareUrl}
                  onChange={(e) => {
                    clearCheck();
                    setFlareUrl(e.target.value);
                  }}
                  placeholder="http://127.0.0.1:8191"
                  className="min-w-0 flex-1 rounded-lg border border-border/60 bg-background px-3 py-1.5 text-xs text-foreground outline-none focus:border-primary/60"
                />
                <div className="flex shrink-0 gap-2">
                  <ActionButton
                    disabled={busy || !flareUrl.trim()}
                    onClick={() => void runTest('flaresolverr', flareUrl.trim())}
                  >
                    {testing ? 'Testing…' : 'Test connection'}
                  </ActionButton>
                  <button
                    type="submit"
                    disabled={busy || !flareUrl.trim()}
                    className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition hover:opacity-95 disabled:opacity-50"
                  >
                    Save
                  </button>
                </div>
              </div>
              <p className="text-[11px] text-muted-foreground">
                Base URL only — <code className="font-mono">/v1</code> is appended automatically.
              </p>
            </form>
          )}
        </div>
      )}

      {/* Provider: Byparr */}
      {solver.provider === 'byparr' && (
        <div className="space-y-2.5 border-t border-border/45 pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>
              Drop-in FlareSolverr-compatible solver powered by Camoufox (self-hosted via Docker or
              Python — no standalone binary is published).
            </span>
            <a
              href={solver.byparr.license.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex shrink-0 items-center gap-1 underline underline-offset-2 hover:text-foreground"
            >
              {solver.byparr.license.name} ({solver.byparr.license.license})
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>

          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              savePatch({ provider: 'byparr', byparr_url: byparrUrl.trim() }, 'Byparr URL saved.');
            }}
          >
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                aria-label="Byparr server URL"
                type="url"
                required
                value={byparrUrl}
                onChange={(e) => {
                  clearCheck();
                  setByparrUrl(e.target.value);
                }}
                placeholder={solver.byparr.defaultUrl}
                className="min-w-0 flex-1 rounded-lg border border-border/60 bg-background px-3 py-1.5 text-xs text-foreground outline-none focus:border-primary/60"
              />
              <div className="flex shrink-0 gap-2">
                <ActionButton
                  disabled={busy || !byparrUrl.trim()}
                  onClick={() => void runTest('byparr', byparrUrl.trim())}
                >
                  {testing ? 'Testing…' : 'Test connection'}
                </ActionButton>
                <button
                  type="submit"
                  disabled={busy || !byparrUrl.trim()}
                  className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition hover:opacity-95 disabled:opacity-50"
                >
                  Save
                </button>
              </div>
            </div>
            <p className="text-[11px] text-muted-foreground">
              Base URL only (default <code className="font-mono">http://127.0.0.1:8191</code>) —{' '}
              <code className="font-mono">/v1</code> is stripped if pasted.
            </p>
          </form>

          <details className="rounded-lg border border-border/45 bg-muted/20 px-3 py-2 text-[11px] text-muted-foreground">
            <summary className="cursor-pointer font-medium text-foreground/85 select-none">
              Quick setup (Docker / Python)
            </summary>
            <div className="mt-2 space-y-1.5">
              <p>Docker (recommended):</p>
              <pre className="overflow-x-auto rounded bg-background/80 px-2.5 py-1.5 font-mono text-[11px] text-foreground">
                docker run -d --name byparr -p 8191:8191 ghcr.io/thephaseless/byparr:latest
              </pre>
              <p>Or locally with Python / uv:</p>
              <pre className="overflow-x-auto rounded bg-background/80 px-2.5 py-1.5 font-mono text-[11px] text-foreground">
                git clone https://github.com/ThePhaseless/Byparr &amp;&amp; cd Byparr &amp;&amp; uv
                run main.py
              </pre>
            </div>
          </details>
        </div>
      )}

      {/* Connection Test Result */}
      {testing && (
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span role="status">Checking service health…</span>
          <ActionButton onClick={clearCheck}>Cancel test</ActionButton>
        </div>
      )}
      {testResult && (
        <div
          role="status"
          className={cn(
            'flex items-start gap-2 rounded-lg border px-3 py-2 text-xs',
            testResult.warning || testResult.detectedProvider === 'unknown'
              ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400'
              : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
          )}
        >
          {testResult.warning || testResult.detectedProvider === 'unknown' ? (
            <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          )}
          <div className="space-y-0.5">
            <div>
              {testResult.detectedProvider === 'unknown' ? (
                'Service responded'
              ) : (
                <>
                  Connected to <span className="font-medium">{testResult.detectedProvider}</span>
                </>
              )}
              {testResult.version ? ` v${testResult.version}` : ''} · {testResult.latencyMs} ms
            </div>
            {testResult.warning && (
              <div className="text-[11px] text-amber-700 dark:text-amber-400">
                {testResult.warning}
              </div>
            )}
          </div>
        </div>
      )}
      {testError && (
        <p
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {testError}
        </p>
      )}

      {/* Shared Advanced Solver Options */}
      {solver.provider !== 'off' && (
        <details className="border-t border-border/45 pt-2.5 text-xs">
          <summary className="cursor-pointer font-medium text-muted-foreground select-none hover:text-foreground">
            Advanced solver options
          </summary>
          <div className="mt-3 space-y-3">
            <div className="flex items-center justify-between gap-4">
              <div>
                <div className="text-xs font-medium text-foreground">Challenge timeout</div>
                <p className="text-[11px] text-muted-foreground">
                  ProMa-Engines automatically extends its request deadline above this value.
                </p>
              </div>
              <SelectMenu
                label="Challenge timeout"
                value={String(solver.timeoutSecs)}
                disabled={busy}
                options={TIMEOUT_OPTIONS.map((s) => ({ value: String(s), label: `${s} s` }))}
                onChange={(val) =>
                  savePatch({ timeout_secs: Number(val) }, `Solver timeout set to ${val} s.`)
                }
                className="min-w-24"
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div>
                <div className="text-xs font-medium text-foreground">Response body fallback</div>
                <p className="text-[11px] text-muted-foreground">
                  Use the solver&apos;s returned HTML when a site passes without issuing a
                  cf_clearance cookie (recommended for Byparr).
                </p>
              </div>
              <ToggleSwitch
                label="Response body fallback"
                on={solver.asResponseFallback}
                disabled={busy}
                onToggle={() => savePatch({ as_response_fallback: !solver.asResponseFallback })}
              />
            </div>
          </div>
        </details>
      )}

      {dialog}
    </div>
  );
}
