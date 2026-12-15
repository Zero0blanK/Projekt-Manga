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
import { AUTO_OPEN_CHALLENGE_SETTING } from '@/lib/source-browser';
import { WARN_UNSIGNED_REPOSITORIES } from '@/hooks/use-unsigned-install-confirm';
import { AddRepositoryForm } from '@/components/extensions/add-repository-form';
import { EnginesPanel } from '@/components/settings/engines-panel';
import { TorrentPanel } from '@/components/settings/torrent-panel';
import { getExtensionEngine } from '@projekt-manga/api-client';
import { useQuery } from '@tanstack/react-query';
import { queryClient } from '@/lib/query-client';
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

export function ExtensionsPanel() {
  const { repositories, loading } = useExtensionRepositories();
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
          label="Pass browser checks automatically"
          hint="Desktop app: when a source asks for a Cloudflare check, pass it in the background. One that needs a click waits until you use the source"
        >
          <Toggle settingKey={AUTO_OPEN_CHALLENGE_SETTING} defaultOn />
        </Field>
        <Field
          label="Warn before installing from unsigned repositories"
          hint="Ask before installing a source whose repository doesn't sign its sources"
        >
          <Toggle settingKey={WARN_UNSIGNED_REPOSITORIES} defaultOn />
        </Field>
      </Panel>
      <Panel
        title="Extension repositories"
        subtitle="Where the app may fetch manga sources from. Install sources under Discover."
      >
        <div className="border-l-2 border-border pl-3.5 py-0.5 text-xs leading-relaxed text-muted-foreground">
          A repository can ship real code, which runs in its own restricted process — no access to
          your database, your files outside its own install folder, or your settings, and network
          access limited to the hosts it declares. Only add a repository whose maintainer you trust:
          sandboxing limits the damage a compromised or malicious one can do, but it doesn&apos;t
          vet what the code legitimately does with the network access it&apos;s granted.
        </div>

        <Field
          label="Add a repository"
          hint="The URL of an extension repository index (index.json or index.min.json)"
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
                      <span className="truncate text-sm font-medium text-foreground">{label}</span>
                      {repo.badge_label && (
                        <span className="shrink-0 rounded border border-border/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {repo.badge_label}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">{repo.url}</div>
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
                          <AlertDialogAction onClick={() => void handleDeleteRepo(repo.id, label)}>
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
      <SourceHealthPanel />
      <Panel
        title="Extension engines"
        subtitle="Run manga and anime extension packages built in or on your own server"
      >
        <EnginesPanel />
      </Panel>
      <Panel
        title="Torrent sources"
        subtitle="Browse your own Torznab or RSS indexers and stream via an optional TorrServer instance"
      >
        <TorrentPanel />
      </Panel>
    </div>
  );
}

/**
 * What an APK repository needs before its extensions can be used. Mihon ones are handed to
 * the extension engine and installed from Discover once it runs; Aniyomi (anime) ones list
 * their extensions here, installed into the anime engine.
 */
function ApkRepositoryNote({ format }: { format: 'mihon' | 'aniyomi' }) {
  const engine = useQuery(
    {
      // Shared with Settings › Extension engine, which keeps it current.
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
  return (
    <div className="mt-1 text-xs text-muted-foreground">
      Manga extension repository ·{' '}
      {engine.data?.state === 'running' ? (
        <Link href="/discover" className="underline underline-offset-2 hover:text-foreground">
          install from Discover
        </Link>
      ) : (
        'used once the extension engine below is installed and running'
      )}
    </div>
  );
}
