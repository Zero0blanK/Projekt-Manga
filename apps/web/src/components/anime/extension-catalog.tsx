'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import {
  buildImageProxyUrl,
  getAnimeEngine,
  getAnimeExtensions,
  installAnimeExtension,
  removeAnimeExtension,
  startAnimeEngine,
  type AvailableAnimeExtension,
} from '@projekt-manga/api-client';
import { ArrowUpCircle, Download, Loader2, Power, Search, Trash2 } from 'lucide-react';
import { SelectMenu } from '@/components/ui/select-menu';
import { useContentPrivacy } from '@/components/discover/content-privacy';
import { queryClient, queryKeys } from '@/lib/query-client';
import { reportError } from '@/lib/report-error';
import { toast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';

const ANIME_EXTENSIONS_KEY = ['extensions', 'anime'] as const;
const ENGINE_KEY = ['anime-engine'] as const;

const languageName = (code: string) => {
  if (code === 'all') return 'All languages';
  try {
    return new Intl.DisplayNames(undefined, { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
};

/**
 * The anime extensions every Aniyomi repository in the list offers, installed into the anime
 * engine from here. Installed ones come first; an engine that isn't running is named once,
 * at the top, with the one action that fixes it.
 */
export function AnimeExtensionCatalog() {
  const list = useQuery(
    {
      queryKey: ANIME_EXTENSIONS_KEY,
      queryFn: ({ signal }) => getAnimeExtensions(signal),
      retry: false,
    },
    queryClient,
  );
  const [privacy] = useContentPrivacy();
  const [query, setQuery] = useState('');
  const [language, setLanguage] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const offered = useMemo(
    () => (list.data?.available ?? []).filter((item) => !privacy.hideAdult || !item.nsfw),
    [list.data, privacy.hideAdult],
  );
  const languages = useMemo(
    () =>
      [...new Set(offered.map((item) => item.lang))].sort((a, b) =>
        languageName(a).localeCompare(languageName(b)),
      ),
    [offered],
  );
  const needle = query.trim().toLowerCase();
  const shown = offered
    .filter((item) => !language || item.lang === language)
    .filter((item) => !needle || item.name.toLowerCase().includes(needle))
    .sort((a, b) => a.name.localeCompare(b.name));
  const installed = shown.filter((item) => item.installed_version);
  const available = shown.filter((item) => !item.installed_version);

  const act = async (item: AvailableAnimeExtension, remove: boolean) => {
    setBusy(item.pkg);
    try {
      if (remove) await removeAnimeExtension(item.pkg);
      else await installAnimeExtension(item.repository_id, item.pkg);
      toast({ title: `${item.name} ${remove ? 'removed' : 'installed'}` });
    } catch (error) {
      reportError(error, `Couldn't ${remove ? 'remove' : 'install'} ${item.name}.`);
    } finally {
      setBusy(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ANIME_EXTENSIONS_KEY }),
        queryClient.invalidateQueries({ queryKey: queryKeys.sources }),
      ]);
    }
  };

  if (list.isPending) {
    return (
      <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-busy>
        {Array.from({ length: 9 }, (_, index) => (
          <div key={index} className="h-[4.5rem] animate-pulse rounded-2xl bg-muted" />
        ))}
      </div>
    );
  }
  if (list.isError || !list.data) {
    return (
      <div role="alert" className="mt-16 flex flex-col items-center gap-3 text-center">
        <p className="text-sm text-muted-foreground">The extension list didn&apos;t load.</p>
        <button
          type="button"
          onClick={() => void list.refetch()}
          className="rounded-lg border border-border/60 px-4 py-2 text-sm hover:bg-accent"
        >
          Try again
        </button>
      </div>
    );
  }
  if (list.data.available.length === 0) {
    return (
      <div className="mx-auto mt-16 max-w-md text-center">
        <h2 className="text-lg font-semibold">No anime repository yet</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Add an Aniyomi repository (its <code>index.min.json</code> address) and its extensions
          appear here.
        </p>
        <Link
          href="/settings#extensions"
          className="mt-4 inline-block rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
        >
          Add a repository
        </Link>
      </div>
    );
  }
  const engineRunning = list.data.engine;

  return (
    <div className="mt-6 space-y-8">
      {!engineRunning && <EngineNotice />}

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative w-full sm:w-72">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={`Search ${offered.length} extensions`}
            aria-label="Search anime extensions"
            className="h-10 w-full rounded-full border border-border/60 bg-background pl-9 pr-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary"
          />
        </div>
        {languages.length > 1 && (
          <SelectMenu
            label="Language"
            className="w-48"
            value={language}
            onChange={setLanguage}
            options={[
              { value: '', label: 'Every language' },
              ...languages.map((code) => ({ value: code, label: languageName(code) })),
            ]}
          />
        )}
      </div>

      {shown.length === 0 && (
        <p className="text-sm text-muted-foreground">No extension matches that.</p>
      )}
      {[
        { title: 'Installed', items: installed },
        { title: 'Available', items: available },
      ]
        .filter((section) => section.items.length > 0)
        .map((section) => (
          <section key={section.title} aria-label={section.title}>
            <h2 className="mb-3 flex items-baseline gap-2 text-sm font-semibold uppercase tracking-wide text-muted-foreground">
              {section.title}
              <span className="font-normal normal-case tracking-normal">
                {section.items.length}
              </span>
            </h2>
            <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {section.items.map((item) => (
                <ExtensionCard
                  key={item.pkg}
                  item={item}
                  busy={busy === item.pkg}
                  disabled={busy !== null || !engineRunning}
                  onInstall={() => void act(item, false)}
                  onRemove={() => void act(item, true)}
                />
              ))}
            </ul>
          </section>
        ))}
    </div>
  );
}

function ExtensionCard({
  item,
  busy,
  disabled,
  onInstall,
  onRemove,
}: {
  item: AvailableAnimeExtension;
  busy: boolean;
  disabled: boolean;
  onInstall: () => void;
  onRemove: () => void;
}) {
  const [iconFailed, setIconFailed] = useState(false);
  const outdated = item.installed_version !== null && item.installed_version !== item.version;
  return (
    <li className="flex items-center gap-3 rounded-2xl border border-border/50 bg-card/40 p-3 transition hover:border-border">
      {iconFailed ? (
        <span
          aria-hidden
          className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-muted text-base font-semibold text-muted-foreground"
        >
          {item.name.charAt(0)}
        </span>
      ) : (
        // eslint-disable-next-line @next/next/no-img-element -- a proxied third-party icon
        <img
          src={buildImageProxyUrl(item.icon_url)}
          alt=""
          loading="lazy"
          onError={() => setIconFailed(true)}
          className="h-11 w-11 shrink-0 rounded-xl bg-muted object-cover"
        />
      )}
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 text-sm font-medium">
          <span className="truncate">{item.name}</span>
          {item.nsfw && (
            <span className="shrink-0 rounded bg-destructive/15 px-1 text-[10px] font-semibold text-destructive">
              18+
            </span>
          )}
        </p>
        <p className="truncate text-xs text-muted-foreground">
          {languageName(item.lang)} · v{item.installed_version ?? item.version} ·{' '}
          {item.repository_name}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {(!item.installed_version || outdated) && (
          <button
            type="button"
            disabled={disabled}
            onClick={onInstall}
            aria-label={
              outdated ? `Update ${item.name} to v${item.version}` : `Install ${item.name}`
            }
            className={cn(
              'inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition disabled:opacity-50',
              outdated
                ? 'bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 dark:text-amber-400'
                : 'bg-primary text-primary-foreground hover:opacity-90',
            )}
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
            ) : outdated ? (
              <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden />
            ) : (
              <Download className="h-3.5 w-3.5" aria-hidden />
            )}
            {outdated ? 'Update' : 'Install'}
          </button>
        )}
        {item.installed_version && (
          <button
            type="button"
            disabled={disabled}
            onClick={onRemove}
            aria-label={`Remove ${item.name}`}
            className="grid h-8 w-8 place-items-center rounded-full text-muted-foreground transition hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
          >
            {busy ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <Trash2 className="h-4 w-4" aria-hidden />
            )}
          </button>
        )}
      </div>
    </li>
  );
}

/** Says why nothing can be installed yet, with the one action that fixes it. */
function EngineNotice() {
  const engine = useQuery(
    { queryKey: ENGINE_KEY, queryFn: ({ signal }) => getAnimeEngine(signal), retry: false },
    queryClient,
  );
  const [starting, setStarting] = useState(false);
  const state = engine.data?.state;
  const installed = state !== undefined && state !== 'not-installed' && state !== 'downloading';

  const start = async () => {
    setStarting(true);
    try {
      queryClient.setQueryData(ENGINE_KEY, await startAnimeEngine());
      await queryClient.invalidateQueries({ queryKey: ANIME_EXTENSIONS_KEY });
    } catch (error) {
      reportError(error, "Couldn't start the anime engine.");
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-3">
      <Power className="h-5 w-5 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden />
      <p className="min-w-0 flex-1 text-sm">
        {state === 'downloading'
          ? 'The anime engine is downloading; extensions install once it is running.'
          : installed
            ? 'The anime engine is stopped. Start it to install and use extensions.'
            : 'Extensions run in the anime engine, which isn’t installed yet.'}
      </p>
      {installed ? (
        <button
          type="button"
          disabled={starting}
          onClick={() => void start()}
          className="inline-flex h-8 items-center gap-1.5 rounded-full bg-primary px-3 text-xs font-medium text-primary-foreground disabled:opacity-50"
        >
          {starting && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
          Start engine
        </button>
      ) : (
        state !== 'downloading' && (
          <Link
            href="/settings#extensions"
            className="inline-flex h-8 items-center rounded-full bg-primary px-3 text-xs font-medium text-primary-foreground"
          >
            Set it up
          </Link>
        )
      )}
    </div>
  );
}
