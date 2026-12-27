'use client';

import { useMemo, useRef, useState } from 'react';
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
import type { ContentKind } from '@projekt-manga/types';
import {
  ArrowUpCircle,
  CircleArrowUp,
  Download,
  Loader2,
  PackageCheck,
  PackageOpen,
  Power,
  RefreshCw,
} from 'lucide-react';
import { useContentPrivacy } from '@/components/discover/content-privacy';
import { EmptyState, ErrorState, ExtensionCard } from '@/components/media';
import { queryClient, queryKeys } from '@/lib/query-client';
import { reportError } from '@/lib/report-error';
import { withUnsignedConsent } from '@/lib/extension-install-consent';
import { useUnsignedInstallConfirm } from '@/hooks/use-unsigned-install-confirm';
import { toast } from '@/hooks/use-toast';
import {
  compareLanguageGroups,
  EMPTY_DISCOVER_FILTERS,
  repositoryOrigin,
  type DiscoverFilters,
} from '@/lib/discover-filters';
import { sourceLanguageGroup, sourceLanguageName } from '@/lib/source-language';
import { SourceCatalog } from './source-catalog';
import { DiscoverFilterBar } from './discover-filter-bar';
import { emptySourceFilters } from './source-filters';
import { InfiniteGroupedExtensions, type ExtensionSectionGroup } from './suwayomi-extensions';

type SectionLabel = 'Updates' | 'Installed' | 'Available';

const SECTIONS: Array<{ label: SectionLabel; Icon: typeof PackageOpen }> = [
  { label: 'Updates', Icon: CircleArrowUp },
  { label: 'Installed', Icon: PackageCheck },
  { label: 'Available', Icon: PackageOpen },
];

const CARD_GRID_CLASS = 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3';

export interface ExtensionFilterControlProps {
  name: string;
  filters: DiscoverFilters;
  onFiltersChange: (next: DiscoverFilters) => void;
}

export interface MangaExtensionCatalogProps extends ExtensionFilterControlProps {
  languages: string[];
  origins: Array<{ value: string; label: string }>;
  repositoryId: string | null;
  engineRepository: string | null;
}

function MangaExtensionCatalog({ manga }: { manga?: MangaExtensionCatalogProps }) {
  if (!manga) {
    return <SourceCatalog showEngine />;
  }
  return (
    <div>
      <DiscoverFilterBar
        label="Extension filters"
        value={manga.filters}
        onChange={manga.onFiltersChange}
        languages={manga.languages}
        origins={manga.origins}
        filtered={false}
      />
      <SourceCatalog
        filters={{ ...emptySourceFilters, name: manga.name, rating: manga.filters.rating }}
        language={manga.filters.language}
        repositoryId={manga.repositoryId}
        showRepositories={manga.engineRepository === null}
        showEngine={!manga.repositoryId}
        engineRepository={manga.engineRepository}
      />
    </div>
  );
}

function animeSectionOf(item: AvailableAnimeExtension): SectionLabel {
  if (!item.installed_version) return 'Available';
  return item.installed_version !== item.version ? 'Updates' : 'Installed';
}

/**
 * The anime extensions every Aniyomi repository in the list offers, installed into the anime
 * engine from here. Mirrors Manga Extensions (`SourceCatalog`): shared `DiscoverFilterBar`,
 * Updates / Installed / Available sections, language grouping, and `ExtensionCard` grid.
 */
function AnimeExtensionCatalogBody({ controls }: { controls?: ExtensionFilterControlProps }) {
  const list = useQuery(
    {
      queryKey: queryKeys.animeExtensions,
      queryFn: ({ signal }) => getAnimeExtensions(signal),
      staleTime: 5 * 60_000,
      retry: false,
    },
    queryClient,
  );
  const [privacy] = useContentPrivacy();
  const { confirmUnsigned, dialog: unsignedDialog } = useUnsignedInstallConfirm();
  const [localFilters, setLocalFilters] = useState<DiscoverFilters>(EMPTY_DISCOVER_FILTERS);
  const filters = controls?.filters ?? localFilters;
  const onFiltersChange = controls?.onFiltersChange ?? setLocalFilters;
  const name = controls?.name ?? '';
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const activeKeys = useRef(new Set<string>());

  const offered = useMemo(
    () => (list.data?.available ?? []).filter((item) => !privacy.hideAdult || !item.nsfw),
    [list.data, privacy.hideAdult],
  );
  const filterLanguages = useMemo(
    () =>
      [...new Set(offered.map((item) => sourceLanguageGroup(item.lang)))].sort(
        compareLanguageGroups,
      ),
    [offered],
  );
  const origins = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of offered) {
      const value = repositoryOrigin(item.repository_id);
      if (!map.has(value)) map.set(value, item.repository_name);
    }
    return [...map.entries()]
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [offered]);

  const needle = name.trim().toLocaleLowerCase();
  const shown = useMemo(
    () =>
      offered
        .filter((item) => !filters.language || sourceLanguageGroup(item.lang) === filters.language)
        .filter(
          (item) => !filters.origin || repositoryOrigin(item.repository_id) === filters.origin,
        )
        .filter((item) => {
          if (!filters.rating) return true;
          if (filters.rating === 'nsfw') return item.nsfw;
          if (filters.rating === 'safe') return !item.nsfw;
          return false;
        })
        .filter((item) => !needle || item.name.toLocaleLowerCase().includes(needle))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [offered, filters.language, filters.origin, filters.rating, needle],
  );

  const sections = useMemo<ExtensionSectionGroup<AvailableAnimeExtension>[]>(() => {
    const grouped: ExtensionSectionGroup<AvailableAnimeExtension>[] = [];
    for (const { label, Icon } of SECTIONS) {
      const sectionItems = shown.filter((item) => animeSectionOf(item) === label);
      if (sectionItems.length === 0) continue;
      const byLang = new Map<string, AvailableAnimeExtension[]>();
      for (const item of sectionItems) {
        const group = sourceLanguageGroup(item.lang);
        const bucket = byLang.get(group);
        if (bucket) bucket.push(item);
        else byLang.set(group, [item]);
      }
      const languages = [...byLang.keys()].sort(compareLanguageGroups).map((group) => ({
        languageKey: group,
        languageLabel: sourceLanguageName(group),
        items: byLang.get(group)!,
      }));
      grouped.push({ label, Icon, totalCount: sectionItems.length, languages });
    }
    return grouped;
  }, [shown]);

  const resetKey = [
    needle,
    filters.language,
    filters.origin,
    filters.rating,
    privacy.hideAdult ? '1' : '0',
  ].join('|');

  const rowKeyOf = (item: AvailableAnimeExtension) => `${item.repository_id}:${item.pkg}`;

  const act = async (item: AvailableAnimeExtension, remove: boolean, outdated = false) => {
    const key = rowKeyOf(item);
    if (activeKeys.current.has(key)) return;
    activeKeys.current.add(key);
    setBusyKeys((current) => new Set(current).add(key));
    try {
      if (remove) await removeAnimeExtension(item.pkg);
      else {
        await withUnsignedConsent(
          (acknowledge) =>
            acknowledge
              ? installAnimeExtension(item.repository_id, item.pkg, true)
              : installAnimeExtension(item.repository_id, item.pkg),
          () => confirmUnsigned({ name: item.name, kind: 'apk' }),
        );
      }
      toast({ title: `${item.name} ${remove ? 'removed' : outdated ? 'updated' : 'installed'}` });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.animeExtensions }),
        queryClient.invalidateQueries({ queryKey: queryKeys.sources }),
      ]);
    } catch (error) {
      reportError(
        error,
        `Couldn't ${remove ? 'remove' : outdated ? 'update' : 'install'} ${item.name}.`,
      );
    } finally {
      activeKeys.current.delete(key);
      setBusyKeys((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  if (list.isPending) {
    return (
      <section className="mt-4">
        <h2 className="text-sm font-semibold text-foreground">Available sources</h2>
        <div className={`mt-4 ${CARD_GRID_CLASS}`} aria-busy>
          {Array.from({ length: 9 }, (_, index) => (
            <div key={index} className="h-[4.5rem] animate-pulse rounded-2xl bg-muted" />
          ))}
        </div>
      </section>
    );
  }
  if (list.isError || !list.data) {
    return (
      <ErrorState
        className="mt-10"
        message="The extension list didn't load."
        onRetry={() => void list.refetch()}
      />
    );
  }
  if (list.data.available.length === 0) {
    return (
      <EmptyState
        className="mt-10"
        icon={PackageOpen}
        title="No anime repository yet"
        description={
          <>
            Add an anime extension repository (its <code>index.json</code>,{' '}
            <code>index.min.json</code>, or <code>index.pb</code> address) and its extensions appear
            here.
          </>
        }
        action={{ label: 'Add a repository', href: '/settings#extensions' }}
      />
    );
  }
  const engineRunning = list.data.engine;
  const isFiltered = Boolean(needle || filters.language || filters.origin || filters.rating);

  const renderAnimeRow = (item: AvailableAnimeExtension) => {
    const key = rowKeyOf(item);
    const outdated = item.installed_version !== null && item.installed_version !== item.version;
    const rowBusy = busyKeys.has(key);
    const rowDisabled = rowBusy || !engineRunning;
    return (
      <ExtensionCard
        key={key}
        headingLevel="h5"
        name={item.name}
        iconUrl={item.icon_url ? buildImageProxyUrl(item.icon_url) : null}
        lang={sourceLanguageName(item.lang)}
        version={item.installed_version ?? item.version}
        repository={item.repository_name}
        nsfw={item.nsfw}
        primaryAction={
          !item.installed_version || outdated
            ? {
                label: rowBusy
                  ? outdated
                    ? 'Updating…'
                    : 'Installing…'
                  : outdated
                    ? 'Update'
                    : 'Install',
                ariaLabel: outdated
                  ? `Update ${item.name} to v${item.version}`
                  : `Install ${item.name}`,
                onClick: () => void act(item, false, outdated),
                disabled: rowDisabled,
                busy: rowBusy,
                tone: outdated ? 'amber' : 'primary',
                icon: outdated ? (
                  <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden />
                ) : (
                  <Download className="h-3.5 w-3.5" aria-hidden />
                ),
              }
            : undefined
        }
        secondaryAction={
          item.installed_version
            ? {
                ariaLabel: `Remove ${item.name}`,
                onClick: () => void act(item, true),
                disabled: rowDisabled,
                busy: rowBusy,
                tone: 'destructive',
              }
            : undefined
        }
      />
    );
  };

  return (
    <div>
      {!engineRunning && (
        <div className="mb-6">
          <AnimeEngineNotice />
        </div>
      )}

      <DiscoverFilterBar
        label="Extension filters"
        value={filters}
        onChange={onFiltersChange}
        languages={filterLanguages}
        origins={origins}
        filtered={isFiltered}
      />

      <section id="source-catalog" className="mt-12">
        <div className="flex items-center justify-between gap-4">
          <h2 className="text-sm font-semibold text-foreground">Available sources</h2>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => void list.refetch()}
              disabled={list.isFetching}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1 text-xs font-medium text-foreground transition hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${list.isFetching ? 'animate-spin' : ''}`} />
              {list.isFetching ? 'Refreshing…' : 'Refresh'}
            </button>
            <Link
              href="/settings#extensions"
              className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Manage repositories
            </Link>
          </div>
        </div>

        <div className="mt-4">
          <p role="status" className="mt-2 text-xs text-muted-foreground">
            {shown.length} catalog results
          </p>
          {shown.length === 0 && (
            <p className="mt-4 text-sm text-muted-foreground">
              No sources match the current filters.
            </p>
          )}
          <div className="mt-4">
            <InfiniteGroupedExtensions
              sections={sections}
              resetKey={resetKey}
              cardGridClassName={CARD_GRID_CLASS}
              renderItem={renderAnimeRow}
            />
          </div>
        </div>
      </section>
      {unsignedDialog}
    </div>
  );
}

/** Says why nothing can be installed yet, with the one action that fixes it. */
function AnimeEngineNotice() {
  const engine = useQuery(
    {
      queryKey: queryKeys.animeEngine,
      queryFn: ({ signal }) => getAnimeEngine(signal),
      staleTime: 60_000,
      retry: false,
    },
    queryClient,
  );
  const [starting, setStarting] = useState(false);
  const state = engine.data?.state;
  const installed = state !== undefined && state !== 'not-installed' && state !== 'downloading';

  const start = async () => {
    setStarting(true);
    try {
      queryClient.setQueryData(queryKeys.animeEngine, await startAnimeEngine());
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.animeExtensions }),
        queryClient.invalidateQueries({ queryKey: queryKeys.sources }),
      ]);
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
          className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-primary px-3 text-xs font-medium text-primary-foreground disabled:opacity-50"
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

const CATALOG_BY_KIND: Record<
  ContentKind,
  (props: {
    manga?: MangaExtensionCatalogProps;
    shared?: ExtensionFilterControlProps;
  }) => React.ReactNode
> = {
  manga: ({ manga }) => <MangaExtensionCatalog manga={manga} />,
  anime: ({ shared }) => <AnimeExtensionCatalogBody controls={shared} />,
};

/** Extensions catalogue for a single media kind (JS + Mihon for manga, Aniyomi for anime). */
export function ExtensionCatalog({
  kind,
  manga,
  shared,
}: {
  kind: ContentKind;
  manga?: MangaExtensionCatalogProps;
  shared?: ExtensionFilterControlProps;
}) {
  return <>{CATALOG_BY_KIND[kind]({ manga, shared })}</>;
}
