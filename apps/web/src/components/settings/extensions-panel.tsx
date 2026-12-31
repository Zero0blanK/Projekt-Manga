'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ApiError } from '@projekt-manga/api-client';
import { Panel, Field, Toggle } from '@/components/settings/field-controls';
import { HIDE_LIBRARY_IN_SOURCES } from '@/lib/library-titles';
import {
  GLOBAL_SEARCH_HIDE_EMPTY,
  GLOBAL_SEARCH_RESULTS_FIRST,
} from '@/components/discover/source-search-carousel';
import { GlobalSearchSourcesSetting } from '@/components/discover/global-search-sources-dialog';
import { AUTO_OPEN_CHALLENGE_SETTING } from '@/lib/source-browser';
import {
  clearTrustedUnsignedAuthors,
  untrustUnsignedAuthor,
  useTrustedUnsignedAuthors,
  WARN_UNSIGNED_REPOSITORIES,
} from '@/hooks/use-unsigned-install-confirm';
import { AddRepositoryForm } from '@/components/extensions/add-repository-form';
import { EnginesPanel } from '@/components/settings/engines-panel';
import { TorrentPanel } from '@/components/settings/torrent-panel';
import { getAnimeEngine, getExtensionEngine } from '@projekt-manga/api-client';
import { useQuery } from '@tanstack/react-query';
import { queryClient, queryKeys } from '@/lib/query-client';
import { SourceHealthPanel } from '@/components/settings/source-health-panel';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/hooks/use-toast';
import { websiteUrl } from '@/lib/source-url';
import { extensionActions, useExtensionRepositories } from '@/lib/extensions-store';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';

/**
 * Repository URL configuration only: the URLs the app may fetch source code from.
 * Installing individual sources happens in Discover.
 */

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

type ExtensionsTab = 'repositories' | 'engines' | 'browsing' | 'torrents';

const EXT_TABS: Array<{ id: ExtensionsTab; label: string }> = [
  { id: 'repositories', label: 'Repositories' },
  { id: 'engines', label: 'Engine' },
  { id: 'browsing', label: 'Browsing & Health' },
  { id: 'torrents', label: 'Torrents' },
];

export function ExtensionsPanel() {
  const { repositories, loading } = useExtensionRepositories();
  const trustedUnsignedAuthors = useTrustedUnsignedAuthors();
  const [subTab, setSubTab] = useState<ExtensionsTab>('repositories');
  // Keyed per repository so one slow refresh doesn't disable every other row's controls.
  const [busyKeys, setBusyKeys] = useState<Set<string>>(new Set());

  const setBusy = (key: string, busy: boolean) =>
    setBusyKeys((prev) => {
      const next = new Set(prev);
      if (busy) next.add(key);
      else next.delete(key);
      return next;
    });

  const handleRefreshRepo = async (id: string, label: string) => {
    setBusy(id, true);
    try {
      await extensionActions.refreshRepository(id);
      toast({ description: `${label} refreshed.` });
    } catch (error) {
      toast({
        variant: 'destructive',
        description: errorMessage(error, "Couldn't refresh that repository."),
      });
    } finally {
      setBusy(id, false);
    }
  };

  const handleDeleteRepo = async (id: string, label: string) => {
    setBusy(id, true);
    try {
      await extensionActions.removeRepository(id);
      toast({ description: `${label} removed.` });
    } catch (error) {
      toast({
        variant: 'destructive',
        description: errorMessage(error, "Couldn't remove that repository."),
      });
    } finally {
      setBusy(id, false);
    }
  };

  return (
    <div className="space-y-6">
      <div
        role="tablist"
        aria-label="Extensions sections"
        className="inline-flex flex-wrap gap-1 rounded-xl border border-border/60 bg-surface/50 p-1"
      >
        {EXT_TABS.map((tab) => {
          const isActive = subTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => setSubTab(tab.id)}
              className={`rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
                isActive
                  ? 'bg-background text-foreground shadow-sm ring-1 ring-border/60'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {tab.label}
              {tab.id === 'repositories' && repositories.length > 0 && (
                <span className="ml-1.5 rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                  {repositories.length}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {subTab === 'browsing' && (
        <>
          <Panel title="Browsing sources" subtitle="How source listings and searches show titles">
            <Field
              label="Hide titles already in your library"
              hint="Leave them out of source listings and searches"
            >
              <Toggle settingKey={HIDE_LIBRARY_IN_SOURCES} />
            </Field>
            <Field
              label="Show sources with results first"
              hint="In a search across all sources, list the sources that found the most titles first"
            >
              <Toggle settingKey={GLOBAL_SEARCH_RESULTS_FIRST} defaultOn />
            </Field>
            <Field
              label="Hide sources with no results"
              hint="In a search across all sources, leave out sources that found nothing"
            >
              <Toggle settingKey={GLOBAL_SEARCH_HIDE_EMPTY} />
            </Field>
            <Field
              label="Global search sources"
              hint="Pick which sources to search and drag to rank their order; leave empty to search all"
            >
              <GlobalSearchSourcesSetting />
            </Field>
            <Field
              label="Pass browser checks automatically"
              hint="Turn this off to open checks manually. In the desktop reader, select Open source window, complete the check, then select Try again to resume."
            >
              <Toggle settingKey={AUTO_OPEN_CHALLENGE_SETTING} defaultOn />
            </Field>
            <Field
              label="Warn before installing from unsigned repositories"
              hint="Ask before installing a source whose repository doesn't sign its sources"
            >
              <Toggle settingKey={WARN_UNSIGNED_REPOSITORIES} defaultOn />
            </Field>
            {trustedUnsignedAuthors.length > 0 && (
              <Field
                nested
                label="Trusted unsigned authors"
                hint="Skipped on future unsigned repository prompts until removed"
              >
                <div className="flex flex-wrap items-center justify-end gap-1.5">
                  {trustedUnsignedAuthors.map((entry) => (
                    <span
                      key={entry.key}
                      className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-surface/60 px-2.5 py-1 text-xs text-foreground"
                    >
                      <span>{entry.label}</span>
                      <button
                        type="button"
                        onClick={() => untrustUnsignedAuthor(entry.key)}
                        aria-label={`Remove ${entry.label} from trusted unsigned authors`}
                        className="ml-0.5 rounded-full px-1 text-muted-foreground transition hover:bg-accent hover:text-foreground"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  {trustedUnsignedAuthors.length > 1 && (
                    <button
                      type="button"
                      onClick={() => clearTrustedUnsignedAuthors()}
                      className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    >
                      Clear all
                    </button>
                  )}
                </div>
              </Field>
            )}
          </Panel>
          <SourceHealthPanel />
        </>
      )}

      {subTab === 'repositories' && (
        <Panel
          title="Extension repositories"
          subtitle="Add Projekt Manga, Mihon (manga), or Aniyomi (anime) index URLs. Install sources under Discover."
        >
          <details className="rounded-xl border border-border/50 bg-surface/40 px-3.5 py-2.5 text-xs text-muted-foreground">
            <summary className="cursor-pointer font-medium text-foreground/90 select-none">
              Repository security &amp; sandboxing notice
            </summary>
            <p className="mt-2 leading-relaxed">
              A repository can ship real code, which runs in its own restricted process — no access
              to your database, your files outside its own install folder, or your settings, and
              network access limited to the hosts it declares. Only add a repository whose
              maintainer you trust.
            </p>
          </details>

          <Field
            label="Add a repository"
            hint="Paste a repository index URL (index.json or index.min.json)"
          >
            <AddRepositoryForm />
          </Field>

          {loading ? (
            <div className="space-y-2 border-t border-border/50 pt-5">
              <Skeleton className="h-10 w-full rounded-xl" />
              <Skeleton className="h-10 w-full rounded-xl" />
            </div>
          ) : repositories.length === 0 ? (
            <Field label="Repositories" hint="No repositories added yet">
              <span className="text-xs text-muted-foreground">None</span>
            </Field>
          ) : (
            repositories.map((repo) => {
              const label = repo.name || repo.url;
              const busy = busyKeys.has(repo.id);
              const website = websiteUrl(repo.website);

              return (
                <div key={repo.id} className="border-t border-border/50 pt-5">
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {label}
                        </span>
                        {repo.badge_label && (
                          <span className="shrink-0 rounded border border-border/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {repo.badge_label}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-muted-foreground">
                        {repo.url}
                      </div>
                      {repo.description && (
                        <div className="mt-1 text-xs text-muted-foreground">{repo.description}</div>
                      )}
                      {website && (
                        <a
                          href={website}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="mt-1 inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                        >
                          Repository homepage
                        </a>
                      )}
                      {repo.format === 'mihon' || repo.format === 'aniyomi' ? (
                        <ApkRepositoryNote format={repo.format} />
                      ) : repo.fetchError ? (
                        <div className="mt-1 text-xs text-destructive">
                          Couldn&apos;t fetch listing: {repo.fetchError}
                        </div>
                      ) : (
                        <div className="mt-1 text-xs text-muted-foreground">
                          {repo.sources.length} {repo.sources.length === 1 ? 'source' : 'sources'}{' '}
                          offered ·{' '}
                          <Link
                            href="/discover"
                            className="underline underline-offset-2 hover:text-foreground"
                          >
                            install from Discover
                          </Link>
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 gap-2">
                      <button
                        type="button"
                        onClick={() => void handleRefreshRepo(repo.id, label)}
                        disabled={busy}
                        className="rounded-lg border border-border/60 px-3 py-1.5 text-xs font-medium text-foreground transition hover:bg-accent disabled:opacity-50"
                      >
                        {busy ? '…' : 'Refresh'}
                      </button>
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <button
                            type="button"
                            disabled={busy}
                            className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs font-medium text-destructive transition hover:bg-destructive/20 disabled:opacity-50"
                          >
                            Remove
                          </button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>Remove this repository?</AlertDialogTitle>
                            <AlertDialogDescription>
                              Every source installed from {label} will be removed too.
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>Cancel</AlertDialogCancel>
                            <AlertDialogAction
                              onClick={() => void handleDeleteRepo(repo.id, label)}
                            >
                              Remove
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </Panel>
      )}

      {subTab === 'engines' && (
        <Panel
          title="Extension engine"
          subtitle="Manage ProMa-Engines for Mihon (manga) and Aniyomi (anime) extension packages, or connect an external Suwayomi server"
        >
          <EnginesPanel />
        </Panel>
      )}

      {subTab === 'torrents' && (
        <Panel
          title="Torrent sources"
          subtitle="Browse your own Torznab or RSS indexers and stream via an optional TorrServer instance"
        >
          <TorrentPanel />
        </Panel>
      )}
    </div>
  );
}

/**
 * What an APK repository needs before its extensions can be used. Both Mihon (manga) and
 * Aniyomi (anime) repositories run on ProMa-Engines; Mihon repositories also work with an
 * external or legacy built-in Suwayomi server.
 */
function ApkRepositoryNote({ format }: { format: 'mihon' | 'aniyomi' }) {
  const proma = useQuery(
    {
      queryKey: queryKeys.animeEngine,
      queryFn: ({ signal }) => getAnimeEngine(signal),
      retry: false,
      enabled: format === 'mihon',
    },
    queryClient,
  );
  const suwayomi = useQuery(
    {
      queryKey: ['suwayomi', 'engine'],
      queryFn: ({ signal }) => getExtensionEngine(signal),
      retry: false,
      enabled: format === 'mihon',
    },
    queryClient,
  );
  if (format === 'aniyomi') {
    return (
      <div className="mt-1 text-xs text-muted-foreground">
        Anime extension repository ·{' '}
        <Link
          href="/discover?kind=anime&view=extensions"
          className="underline underline-offset-2 hover:text-foreground"
        >
          browse them in Discover
        </Link>
      </div>
    );
  }
  const mangaReady = proma.data?.state === 'running' || suwayomi.data?.state === 'running';
  return (
    <div className="mt-1 text-xs text-muted-foreground">
      Manga extension repository ·{' '}
      {mangaReady ? (
        <Link href="/discover" className="underline underline-offset-2 hover:text-foreground">
          install from Discover
        </Link>
      ) : (
        'used once ProMa-Engines is installed and running under Engine'
      )}
    </div>
  );
}
