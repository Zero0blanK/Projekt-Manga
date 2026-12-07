'use client';

import { useState, type KeyboardEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  getAnimeEngine,
  getExtensionEngine,
  getSuwayomiSettings,
  type AnimeEngineStatus,
  type ExtensionEngineStatus,
  type SuwayomiSettings,
} from '@projekt-manga/api-client';
import { BookOpen, Clapperboard } from 'lucide-react';
import { ExtensionEngine } from '@/components/settings/extension-engine';
import { AnimeEngine } from '@/components/settings/anime-engine';
import { queryClient, queryKeys } from '@/lib/query-client';
import { cn } from '@/lib/utils';

type EngineTab = 'suwayomi' | 'aniyomi';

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

function aniyomiBadge(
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

/**
 * Unified Extension Engines card inside Settings › Extensions, combining the Mihon / Suwayomi
 * manga engine and the Aniyomi anime engine into a single selector + details view.
 */
export function EnginesPanel() {
  const [active, setActive] = useState<EngineTab>('suwayomi');

  const suwayomiSettings = useQuery(
    {
      queryKey: SUWAYOMI_SETTINGS_KEY,
      queryFn: ({ signal }) => getSuwayomiSettings(signal),
      retry: false,
    },
    queryClient,
  );
  const suwayomiBuiltIn = suwayomiSettings.data?.mode === 'built-in';
  const suwayomiEngine = useQuery(
    {
      queryKey: SUWAYOMI_ENGINE_KEY,
      queryFn: ({ signal }) => getExtensionEngine(signal),
      retry: false,
      enabled: suwayomiBuiltIn,
    },
    queryClient,
  );
  const animeEngine = useQuery(
    {
      queryKey: queryKeys.animeEngine,
      queryFn: ({ signal }) => getAnimeEngine(signal),
      retry: false,
    },
    queryClient,
  );

  const tabs: Array<{
    id: EngineTab;
    title: string;
    subtitle: string;
    icon: typeof BookOpen;
    badge: EngineBadge;
  }> = [
    {
      id: 'suwayomi',
      title: 'Manga engine',
      subtitle: 'Run external manga extension packages',
      icon: BookOpen,
      badge: suwayomiBadge(
        suwayomiSettings.data,
        suwayomiSettings.isPending,
        suwayomiSettings.isError,
        suwayomiEngine.data,
      ),
    },
    {
      id: 'aniyomi',
      title: 'Anime engine',
      subtitle: 'Run external anime extension packages',
      icon: Clapperboard,
      badge: aniyomiBadge(animeEngine.data, animeEngine.isPending, animeEngine.isError),
    },
  ];

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    setActive(next.id);
    document.getElementById(`engine-tab-${next.id}`)?.focus();
  };

  return (
    <div className="space-y-4">
      <div role="tablist" aria-label="Extension engines" className="grid gap-2.5 sm:grid-cols-2">
        {tabs.map((tab, index) => {
          const selected = active === tab.id;
          const Icon = tab.icon;
          return (
            <button
              key={tab.id}
              id={`engine-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`engine-panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setActive(tab.id)}
              onKeyDown={(event) => handleKeyDown(event, index)}
              className={cn(
                'flex min-w-0 w-full cursor-pointer items-center gap-3 rounded-xl border p-3.5 text-left transition-colors',
                selected
                  ? 'border-primary/60 bg-primary/[0.06] ring-1 ring-primary/20'
                  : 'border-border/55 bg-background/40 hover:border-border hover:bg-background/70',
              )}
            >
              <span
                aria-hidden
                className={cn(
                  'grid h-9 w-9 shrink-0 place-items-center rounded-xl transition-colors',
                  selected ? 'bg-primary/15 text-primary' : 'bg-muted/80 text-muted-foreground',
                )}
              >
                <Icon className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold text-foreground">
                  {tab.title}
                </span>
                <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                  {tab.subtitle}
                </span>
              </span>
              <span
                className={cn(
                  'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium',
                  PILL_STYLES[tab.badge.tone],
                )}
              >
                <span
                  aria-hidden
                  className={cn('size-1.5 rounded-full', DOT_STYLES[tab.badge.tone])}
                />
                {tab.badge.label}
              </span>
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id={`engine-panel-${active}`}
        aria-labelledby={`engine-tab-${active}`}
        className="rounded-xl border border-border/50 bg-background/40 p-4"
      >
        {active === 'suwayomi' ? <ExtensionEngine /> : <AnimeEngine />}
      </div>
    </div>
  );
}
