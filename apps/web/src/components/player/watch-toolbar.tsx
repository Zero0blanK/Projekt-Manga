'use client';

import { useCallback, useEffect, useState } from 'react';
import { getAnimeEngine, type AnimeEngineStatus } from '@projekt-manga/api-client';
import {
  BookmarkCheck,
  BookmarkPlus,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CirclePlay,
  Copy,
  Download,
  Flag,
  Keyboard,
  Lightbulb,
  LightbulbOff,
  Loader2,
  RefreshCw,
  RotateCw,
  SkipForward,
} from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';
import { WATCH_SHORTCUTS } from './watch-helpers';

export type EpisodeDownloadState = 'idle' | 'downloading' | 'downloaded';

export interface WatchToolbarProps {
  autoPlay: boolean;
  onToggleAutoPlay: () => void;
  autoNext: boolean;
  onToggleAutoNext: () => void;
  autoFallback?: boolean;
  onToggleAutoFallback?: () => void;
  dimLights: boolean;
  onToggleDimLights: () => void;
  hasPrevious: boolean;
  hasNext: boolean;
  onPrevious: () => void;
  onNext: () => void;
  inLibrary: boolean;
  libraryPending?: boolean;
  onToggleLibrary: () => void;
  /** Offline download state for the current episode. */
  downloadState?: EpisodeDownloadState;
  /** Optional download percentage (0-100) while downloading. */
  downloadProgress?: number | null;
  onDownloadEpisode?: () => void;
  shortcutsOpen: boolean;
  onShortcutsOpenChange: (open: boolean) => void;
  /** Context displayed inside the "Report problem" dialog. */
  /** `strip`: a slim row attached under the player (the Panels watch layout). */
  variant?: 'bar' | 'strip';
  reportContext: {
    title: string;
    source: string;
    episodeLabel: string | null;
    streamLabel: string | null;
    latestError: string | null;
  };
}

const BASE_BUTTON =
  'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:pointer-events-none disabled:opacity-40';

const INACTIVE_BUTTON =
  'border-border/60 bg-background/60 text-foreground hover:bg-accent hover:text-accent-foreground';

const ACTIVE_BUTTON = 'border-primary/50 bg-primary/15 text-primary hover:bg-primary/20';

const STYLES = {
  bar: {
    root: 'flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border/50 bg-card/60 p-2 backdrop-blur',
    base: BASE_BUTTON,
    inactive: INACTIVE_BUTTON,
    active: ACTIVE_BUTTON,
    next: 'border-primary bg-primary text-primary-foreground hover:opacity-90',
    label: '',
  },
  strip: {
    root: 'flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 border-t border-border/50 px-1.5 py-1',
    base: 'inline-flex min-h-8 items-center justify-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:pointer-events-none disabled:opacity-40',
    inactive: 'text-muted-foreground hover:bg-accent hover:text-foreground',
    active: 'text-primary hover:bg-primary/10',
    next: 'text-primary hover:bg-primary/10',
    /** Icons only: the name stays for screen readers and shows as a tooltip. */
    label: 'sr-only',
  },
} as const;

function buildDiagnosticReport(
  context: WatchToolbarProps['reportContext'],
  engine: AnimeEngineStatus | null,
  engineFetchError: string | null,
): string {
  const lines = [
    `Title: ${context.title}`,
    `Source: ${context.source}`,
    `Episode: ${context.episodeLabel ?? 'Unknown'}`,
    `Stream: ${context.streamLabel ?? 'None selected'}`,
    `Latest stream error: ${context.latestError ?? 'None'}`,
  ];
  if (engine) {
    lines.push(
      `Anime engine state: ${engine.state}${engine.version ? ` (v${engine.version})` : ''}${engine.external ? ' [external]' : ''}`,
    );
    if (engine.error) lines.push(`Anime engine error: ${engine.error}`);
    if (engine.lastLines.length > 0) {
      lines.push('Anime engine recent output:', ...engine.lastLines);
    }
  } else if (engineFetchError) {
    lines.push(`Anime engine status unavailable: ${engineFetchError}`);
  }
  return lines.join('\n');
}

export function WatchToolbar({
  autoPlay,
  onToggleAutoPlay,
  autoNext,
  onToggleAutoNext,
  autoFallback = true,
  onToggleAutoFallback,
  dimLights,
  onToggleDimLights,
  hasPrevious,
  hasNext,
  onPrevious,
  onNext,
  inLibrary,
  libraryPending = false,
  onToggleLibrary,
  downloadState = 'idle',
  downloadProgress = null,
  onDownloadEpisode,
  shortcutsOpen,
  onShortcutsOpenChange,
  variant = 'bar',
  reportContext,
}: WatchToolbarProps) {
  const style = STYLES[variant];
  const [reportOpen, setReportOpen] = useState(false);
  const [engine, setEngine] = useState<AnimeEngineStatus | null>(null);
  const [engineLoading, setEngineLoading] = useState(false);
  const [engineError, setEngineError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const loadEngineStatus = useCallback((signal?: AbortSignal) => {
    setEngineLoading(true);
    setEngineError(null);
    getAnimeEngine(signal)
      .then((status) => {
        if (!signal?.aborted) setEngine(status);
      })
      .catch((error: unknown) => {
        if (signal?.aborted) return;
        setEngineError(
          error instanceof Error && error.message
            ? error.message
            : "Couldn't load anime engine status.",
        );
      })
      .finally(() => {
        if (!signal?.aborted) setEngineLoading(false);
      });
  }, []);

  useEffect(() => {
    if (!reportOpen) return;
    setCopied(false);
    const controller = new AbortController();
    loadEngineStatus(controller.signal);
    return () => controller.abort();
  }, [reportOpen, loadEngineStatus]);

  const handleCopyReport = async () => {
    const text = buildDiagnosticReport(reportContext, engine, engineError);
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(text);
      setCopied(true);
      toast({ description: 'Diagnostics copied to clipboard' });
    } catch {
      toast({ variant: 'destructive', description: "Couldn't copy diagnostics to clipboard." });
    }
  };

  return (
    <div role="toolbar" aria-label="Player controls" className={style.root}>
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          aria-pressed={autoPlay}
          title="Auto play"
          onClick={onToggleAutoPlay}
          className={cn(style.base, autoPlay ? style.active : style.inactive)}
        >
          <CirclePlay className="h-4 w-4 shrink-0" aria-hidden />
          <span className={style.label}>Auto play</span>
        </button>

        <button
          type="button"
          aria-pressed={autoNext}
          title="Auto next"
          onClick={onToggleAutoNext}
          className={cn(style.base, autoNext ? style.active : style.inactive)}
        >
          <SkipForward className="h-4 w-4 shrink-0" aria-hidden />
          <span className={style.label}>Auto next</span>
        </button>

        {onToggleAutoFallback && (
          <button
            type="button"
            aria-pressed={autoFallback}
            onClick={onToggleAutoFallback}
            title="Automatically switch to the next mirror if a stream fails"
            className={cn(style.base, autoFallback ? style.active : style.inactive)}
          >
            <RefreshCw className="h-4 w-4 shrink-0" aria-hidden />
            <span className={style.label}>Auto fallback</span>
          </button>
        )}

        <button
          type="button"
          aria-pressed={dimLights}
          title="Dim lights"
          onClick={onToggleDimLights}
          className={cn(style.base, dimLights ? style.active : style.inactive)}
        >
          {dimLights ? (
            <Lightbulb className="h-4 w-4 shrink-0" aria-hidden />
          ) : (
            <LightbulbOff className="h-4 w-4 shrink-0" aria-hidden />
          )}
          <span className={style.label}>Dim lights</span>
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={!hasPrevious}
          onClick={onPrevious}
          aria-label="Previous episode"
          className={cn(style.base, style.inactive)}
        >
          <ChevronLeft className="h-4 w-4 shrink-0" aria-hidden />
          <span>Prev</span>
        </button>

        <button
          type="button"
          disabled={!hasNext}
          onClick={onNext}
          aria-label="Next episode"
          className={cn(style.base, hasNext ? style.next : style.inactive)}
        >
          <span>Next</span>
          <ChevronRight className="h-4 w-4 shrink-0" aria-hidden />
        </button>

        <button
          type="button"
          aria-pressed={inLibrary}
          title={inLibrary ? 'In library' : 'Add to library'}
          disabled={libraryPending}
          onClick={onToggleLibrary}
          className={cn(style.base, inLibrary ? style.active : style.inactive)}
        >
          {inLibrary ? (
            <BookmarkCheck className="h-4 w-4 shrink-0" aria-hidden />
          ) : (
            <BookmarkPlus className="h-4 w-4 shrink-0" aria-hidden />
          )}
          <span className={style.label}>{inLibrary ? 'In library' : 'Add to library'}</span>
        </button>

        {onDownloadEpisode && (
          <button
            type="button"
            aria-pressed={downloadState === 'downloaded'}
            title={
              downloadState === 'downloading' && downloadProgress !== null
                ? `Downloading ${downloadProgress}%`
                : 'Download episode'
            }
            disabled={downloadState !== 'idle'}
            onClick={onDownloadEpisode}
            className={cn(style.base, downloadState !== 'idle' ? style.active : style.inactive)}
          >
            {downloadState === 'downloaded' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden />
            ) : downloadState === 'downloading' ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden />
            ) : (
              <Download className="h-4 w-4 shrink-0" aria-hidden />
            )}
            <span className={style.label}>
              {downloadState === 'downloaded'
                ? 'Downloaded'
                : downloadState === 'downloading'
                  ? downloadProgress !== null
                    ? `Downloading ${downloadProgress}%`
                    : 'Downloading…'
                  : 'Download'}
            </span>
          </button>
        )}

        <button
          type="button"
          onClick={() => setReportOpen(true)}
          title="Report problem"
          className={cn(style.base, style.inactive)}
        >
          <Flag className="h-4 w-4 shrink-0" aria-hidden />
          <span className={style.label}>Report problem</span>
        </button>

        <Popover open={shortcutsOpen} onOpenChange={onShortcutsOpenChange}>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label="Keyboard shortcuts"
              aria-expanded={shortcutsOpen}
              className={cn(
                style.base,
                'min-w-10 px-2.5',
                shortcutsOpen ? style.active : style.inactive,
              )}
            >
              <Keyboard className="h-4 w-4 shrink-0" aria-hidden />
              <span aria-hidden>?</span>
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="max-h-[min(28rem,var(--radix-popover-content-available-height))] w-80 overflow-y-auto p-4"
          >
            <h3 className="text-sm font-semibold text-foreground">Keyboard shortcuts</h3>
            <dl className="mt-3 space-y-2 text-xs">
              {WATCH_SHORTCUTS.map((shortcut) => (
                <div key={shortcut.keys} className="flex items-center justify-between gap-3">
                  <dt className="text-muted-foreground">{shortcut.description}</dt>
                  <dd>
                    <kbd className="rounded-md border border-border/60 bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground">
                      {shortcut.keys}
                    </kbd>
                  </dd>
                </div>
              ))}
            </dl>
          </PopoverContent>
        </Popover>
      </div>

      <Dialog open={reportOpen} onOpenChange={setReportOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Playback diagnostics</DialogTitle>
            <DialogDescription>
              Stream error details and recent anime engine output for troubleshooting.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 text-sm">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 rounded-xl border border-border/50 bg-card/60 p-3 text-xs">
              <dt className="text-muted-foreground">Title</dt>
              <dd className="truncate font-medium text-foreground">{reportContext.title}</dd>
              <dt className="text-muted-foreground">Episode</dt>
              <dd className="truncate text-foreground">{reportContext.episodeLabel ?? '—'}</dd>
              <dt className="text-muted-foreground">Source</dt>
              <dd className="truncate font-mono text-foreground">{reportContext.source}</dd>
              <dt className="text-muted-foreground">Stream</dt>
              <dd className="truncate text-foreground">{reportContext.streamLabel ?? '—'}</dd>
            </dl>

            <div className="space-y-1.5">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Latest stream error
              </h4>
              {reportContext.latestError ? (
                <p
                  role="alert"
                  className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground"
                >
                  {reportContext.latestError}
                </p>
              ) : (
                <p className="rounded-xl border border-border/50 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  No stream errors recorded for this episode.
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Anime engine status
                </h4>
                <button
                  type="button"
                  disabled={engineLoading}
                  onClick={() => loadEngineStatus()}
                  className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-border/60 px-2.5 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-50"
                >
                  <RotateCw
                    className={cn('h-3.5 w-3.5', engineLoading && 'animate-spin')}
                    aria-hidden
                  />
                  Refresh
                </button>
              </div>

              {engineLoading && !engine ? (
                <p className="rounded-xl border border-border/50 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  Checking engine status…
                </p>
              ) : engineError ? (
                <p className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground">
                  {engineError}
                </p>
              ) : engine ? (
                <div className="space-y-2 rounded-xl border border-border/50 bg-card/60 p-3 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium capitalize text-foreground">
                      State: {engine.state.replace(/-/g, ' ')}
                    </span>
                    {engine.version && (
                      <span className="text-muted-foreground">v{engine.version}</span>
                    )}
                    {engine.external && (
                      <span className="rounded-full border border-border/60 px-2 py-0.5 text-[11px] text-muted-foreground">
                        External
                      </span>
                    )}
                  </div>
                  {engine.error && (
                    <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-foreground">
                      {engine.error}
                    </p>
                  )}
                  {engine.lastLines.length > 0 ? (
                    <pre className="max-h-40 overflow-auto rounded-lg bg-muted/60 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
                      {engine.lastLines.join('\n')}
                    </pre>
                  ) : (
                    <p className="text-muted-foreground">No recent engine log lines.</p>
                  )}
                </div>
              ) : null}
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={handleCopyReport}
                className={cn(BASE_BUTTON, INACTIVE_BUTTON)}
              >
                {copied ? (
                  <Check className="h-4 w-4 text-primary" aria-hidden />
                ) : (
                  <Copy className="h-4 w-4" aria-hidden />
                )}
                <span>{copied ? 'Copied' : 'Copy diagnostics'}</span>
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
