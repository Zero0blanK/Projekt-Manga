'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  getAnimeEngine,
  getExtensionEngine,
  getSuwayomiSettings,
  type AnimeEngineStatus,
  type ExtensionEngineStatus,
  type SuwayomiSettings,
} from '@projekt-manga/api-client';
import { BookOpen, ChevronDown, Clapperboard, Cpu, Server } from 'lucide-react';
import { ExtensionEngine } from '@/components/settings/extension-engine';
import { AnimeEngine } from '@/components/settings/anime-engine';
import { queryClient, queryKeys } from '@/lib/query-client';
import { cn } from '@/lib/utils';

type StatusTone = 'success' | 'warning' | 'destructive' | 'primary' | 'muted';

interface EngineBadge {
  label: string;
  tone: StatusTone;
}

const SUWAYOMI_SETTINGS_KEY = ['suwayomi', 'settings'] as const;
const SUWAYOMI_ENGINE_KEY = ['suwayomi', 'engine'] as const;

const PILL_STYLES: Record<StatusTone, string> = {
  success: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400',
  warning: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  destructive: 'bg-destructive/15 text-destructive',
  primary: 'bg-primary/15 text-primary',
  muted: 'bg-muted text-muted-foreground',
};

const DOT_STYLES: Record<StatusTone, string> = {
  success: 'bg-emerald-500',
  warning: 'bg-amber-500 animate-pulse',
  destructive: 'bg-destructive',
  primary: 'bg-primary',
  muted: 'bg-muted-foreground/60',
};

function statusFromEngineState(
  state: ExtensionEngineStatus['state'] | AnimeEngineStatus['state'],
): EngineBadge {
  switch (state) {
    case 'running':
      return { label: 'Running', tone: 'success' };
    case 'starting':
      return { label: 'Starting', tone: 'warning' };
    case 'downloading':
      return { label: 'Downloading', tone: 'warning' };
    case 'stopped':
      return { label: 'Stopped', tone: 'muted' };
    case 'error':
      return { label: 'Error', tone: 'destructive' };
    case 'not-installed':
      return { label: 'Not installed', tone: 'muted' };
  }
}

function promaBadge(
  status: AnimeEngineStatus | undefined,
  pending: boolean,
  error: boolean,
): EngineBadge {
  if (pending) return { label: 'Checking…', tone: 'muted' };
  if (error || !status) return { label: 'Unavailable', tone: 'muted' };
  if (status.external) return { label: 'External', tone: 'primary' };
  if (status.update && status.state !== 'downloading' && status.state !== 'error') {
    return { label: 'Update available', tone: 'primary' };
  }
  return statusFromEngineState(status.state);
}

function suwayomiBadge(
  settings: SuwayomiSettings | null | undefined,
  settingsPending: boolean,
  settingsError: boolean,
  engine: ExtensionEngineStatus | null | undefined,
): EngineBadge {
  if (settingsPending) return { label: 'Checking…', tone: 'muted' };
  if (settingsError) return { label: 'Unavailable', tone: 'muted' };
  const mode = settings?.mode ?? 'off';
  if (mode === 'off') return { label: 'Off', tone: 'muted' };
  if (mode === 'external') return { label: 'External', tone: 'primary' };
  if (engine) {
    if (engine.update && engine.state !== 'downloading' && engine.state !== 'error') {
      return { label: 'Update available', tone: 'primary' };
    }
    return statusFromEngineState(engine.state);
  }
  return { label: 'Built-in', tone: 'muted' };
}

function StatusPill({ badge }: { badge: EngineBadge }) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium',
        PILL_STYLES[badge.tone],
      )}
    >
      <span aria-hidden className={cn('size-1.5 rounded-full', DOT_STYLES[badge.tone])} />
      {badge.label}
    </span>
  );
}

/**
 * Unified ProMa-Engines panel inside Settings › Extensions.
 *
 * ProMa-Engines handles both Mihon (manga) and Aniyomi (anime) APK extensions from a single
 * Rust host + ephemeral micro-JVM worker. Self-hosted / legacy Suwayomi-Server configuration
 * remains available underneath in an optional collapsible disclosure so power users aren't
 * disrupted while the default experience stays focused on one engine.
 */
export function EnginesPanel() {
  const [suwayomiManualOpen, setSuwayomiManualOpen] = useState<boolean | null>(null);

  const promaEngine = useQuery(
    {
      queryKey: queryKeys.animeEngine,
      queryFn: ({ signal }) => getAnimeEngine(signal),
      retry: false,
    },
    queryClient,
  );

  const suwayomiSettings = useQuery(
    {
      queryKey: SUWAYOMI_SETTINGS_KEY,
      queryFn: ({ signal }) => getSuwayomiSettings(signal),
      retry: false,
    },
    queryClient,
  );

  const suwayomiMode = suwayomiSettings.data?.mode ?? 'off';
  const suwayomiBuiltIn = suwayomiMode === 'built-in';
  const suwayomiEngine = useQuery(
    {
      queryKey: SUWAYOMI_ENGINE_KEY,
      queryFn: ({ signal }) => getExtensionEngine(signal),
      retry: false,
      enabled: suwayomiBuiltIn,
    },
    queryClient,
  );

  const primaryBadge = promaBadge(promaEngine.data, promaEngine.isPending, promaEngine.isError);
  const secondaryBadge = suwayomiBadge(
    suwayomiSettings.data,
    suwayomiSettings.isPending,
    suwayomiSettings.isError,
    suwayomiEngine.data,
  );

  // Auto-open the Suwayomi section only when an external or legacy built-in Suwayomi setup is active.
  const suwayomiOpen = suwayomiManualOpen ?? (suwayomiMode === 'external' || suwayomiBuiltIn);
  const isRustHost = promaEngine.data?.runtime === 'rust-proma-engines';

  return (
    <div className="space-y-4">
      {/* Primary Unified Engine: ProMa-Engines */}
      <section
        aria-label="ProMa-Engines"
        className="overflow-hidden rounded-2xl border border-primary/30 bg-background/60 shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/50 bg-primary/[0.04] px-4 py-3.5">
          <div className="flex min-w-0 items-start gap-3">
            <span
              aria-hidden
              className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-primary/15 text-primary"
            >
              <Cpu className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold tracking-tight text-foreground">
                  ProMa-Engines
                </h3>
                <span className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  <BookOpen className="h-2.5 w-2.5 text-primary/80" />
                  Manga
                </span>
                <span className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  <Clapperboard className="h-2.5 w-2.5 text-primary/80" />
                  Anime
                </span>
                {isRustHost && (
                  <span className="inline-flex items-center rounded-md bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                    Rust host
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Unified engine for Mihon (manga) and Aniyomi (anime) extension packages
              </p>
            </div>
          </div>
          <StatusPill badge={primaryBadge} />
        </div>

        <div className="p-4">
          <AnimeEngine />
        </div>
      </section>

      {/* Optional External / Legacy Suwayomi Server */}
      <section
        aria-label="External Suwayomi server"
        className="overflow-hidden rounded-xl border border-border/55 bg-background/35"
      >
        <button
          type="button"
          aria-expanded={suwayomiOpen}
          aria-controls="suwayomi-advanced-panel"
          onClick={() => setSuwayomiManualOpen(!suwayomiOpen)}
          className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-background/60"
        >
          <div className="flex min-w-0 items-center gap-3">
            <span
              aria-hidden
              className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-muted/80 text-muted-foreground"
            >
              <Server className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="text-xs font-semibold text-foreground">
                External Suwayomi server{' '}
                <span className="font-normal text-muted-foreground">(optional)</span>
              </div>
              <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                Connect your own remote Suwayomi-Server or manage a legacy built-in manga engine
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <StatusPill badge={secondaryBadge} />
            <ChevronDown
              aria-hidden
              className={cn(
                'h-4 w-4 text-muted-foreground transition-transform duration-150',
                suwayomiOpen && 'rotate-180',
              )}
            />
          </div>
        </button>

        {suwayomiOpen && (
          <div
            id="suwayomi-advanced-panel"
            className="border-t border-border/45 bg-background/50 p-4"
          >
            <ExtensionEngine />
          </div>
        )}
      </section>
    </div>
  );
}
