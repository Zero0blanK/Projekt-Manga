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
  type MangaListItem,
} from '@projekt-manga/api-client';
import type { ContentKind } from '@projekt-manga/types';
import {
  AlertTriangle,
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
import {
  buildExtensionStatusBadges,
  formatExtensionVersion,
  isNewerExtensionVersion,
  matchesExtensionStatusFilter,
  needsAttentionStatus,
  resolveExtensionStatus,
  unsignedBatchAuthorKey,
} from '@/lib/extension-status';
import { engineAuthor } from '@/lib/engine-extensions';
import { repositoryAuthor } from '@/lib/repository-url';
import { sourceLanguageGroup, sourceLanguageName } from '@/lib/source-language';
import { SourceCatalog } from './source-catalog';
import { DiscoverFilterBar } from './discover-filter-bar';
import { emptySourceFilters } from './source-filters';
import { InfiniteGroupedExtensions, type ExtensionSectionGroup } from './suwayomi-extensions';
import { ExtensionDetailsDialog, type ExtensionDetailsModel } from './extension-details-dialog';
import { ExtensionRemoveDialog, type ExtensionRemoveTarget } from './extension-remove-dialog';

type SectionLabel = 'Needs attention' | 'Updates' | 'Installed' | 'Available';

const SECTIONS: Array<{
  label: SectionLabel;
  Icon: typeof PackageOpen;
  iconClassName?: string;
}> = [
  { label: 'Needs attention', Icon: AlertTriangle, iconClassName: 'size-4 text-destructive' },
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
        showStatus
        filtered={false}
      />
      <SourceCatalog
        filters={{ ...emptySourceFilters, name: manga.name, rating: manga.filters.rating }}
        language={manga.filters.language}
        statusFilter={manga.filters.status ?? ''}
        repositoryId={manga.repositoryId}
        showRepositories={manga.engineRepository === null}
        showEngine={!manga.repositoryId}
        engineRepository={manga.engineRepository}
      />
    </div>
  );
}

function animeRepoAuthor(item: AvailableAnimeExtension): string | null {
  const url = item.repository_url ?? item.installed_repo ?? '';
  if (url) {
    const byUrl = engineAuthor(url);
    if (byUrl) return byUrl;
  }
  if (item.repository_name) {
    return repositoryAuthor({ url: '', name: item.repository_name });
  }
  return null;
}

function animeStatusOf(item: AvailableAnimeExtension) {
  const installed = item.installed_version !== null;
  const hasUpdate =
    installed && (item.has_update ?? isNewerExtensionVersion(item.installed_version, item.version));
  return resolveExtensionStatus({
    status: item.status,
    installed,
    hasUpdate,
    orphaned: item.orphaned,
    obsolete: item.obsolete,
    incompatible: item.incompatible,
  });
}

function animeSectionOf(item: AvailableAnimeExtension): SectionLabel {
  const status = animeStatusOf(item);
  if (needsAttentionStatus(status)) return 'Needs attention';
  if (status === 'update') return 'Updates';
  if (status === 'installed') return 'Installed';
  return 'Available';
}

/**
 * The anime extensions offered by configured repositories (plus any orphaned installed
 * packages). Shares the same DiscoverFilterBar, Needs attention / Updates / Installed /
 * Available sections, status tags, and ExtensionCard grid as manga extensions.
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
  const [inspectTarget, setInspectTarget] = useState<ExtensionDetailsModel | null>(null);
  const [removeTarget, setRemoveTarget] = useState<ExtensionRemoveTarget | null>(null);
  const [updatingAll, setUpdatingAll] = useState<{ done: number; total: number } | null>(null);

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
      if (!item.repository_id) continue;
      const value = repositoryOrigin(item.repository_id);
      if (!map.has(value)) map.set(value, animeRepoAuthor(item) ?? item.repository_id);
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
          (item) =>
            !filters.origin ||
            (item.repository_id !== '' && repositoryOrigin(item.repository_id) === filters.origin),
        )
        .filter((item) => {
          if (!filters.rating) return true;
          if (filters.rating === 'nsfw') return item.nsfw;
          if (filters.rating === 'safe') return !item.nsfw;
          return false;
        })
        .filter((item) =>
          matchesExtensionStatusFilter(
            {
              status: animeStatusOf(item),
              installed: item.installed_version !== null,
            },
            filters.status ?? '',
          ),
        )
        .filter((item) => !needle || item.name.toLocaleLowerCase().includes(needle))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [offered, filters.language, filters.origin, filters.rating, filters.status, needle],
  );

  const updatableItems = useMemo(
    () => shown.filter((item) => animeSectionOf(item) === 'Updates'),
    [shown],
  );

  const affectedTitlesFor = (item: AvailableAnimeExtension): string[] => {
    const ids = new Set((item.sources ?? []).map((src) => src.id));
    if (ids.size === 0) return [];
    const cached = queryClient.getQueryData<MangaListItem[]>(queryKeys.mangaLibrary) ?? [];
    return cached
      .filter((title) => title.in_library !== false && ids.has(title.source))
      .map((title) => title.title);
  };

  const resetKey = [
    needle,
    filters.language,
    filters.origin,
    filters.rating,
    filters.status ?? '',
    privacy.hideAdult ? '1' : '0',
  ].join('|');

  const rowKeyOf = (item: AvailableAnimeExtension) => `${item.repository_id}:${item.pkg}`;

  const act = async (
    item: AvailableAnimeExtension,
    remove: boolean,
    outdated = false,
    options?: {
      silent?: boolean;
      preapprovedUnsigned?: boolean;
      confirmOverride?: () => Promise<boolean>;
    },
  ): Promise<boolean> => {
    const key = rowKeyOf(item);
    if (activeKeys.current.has(key)) return false;
    activeKeys.current.add(key);
    setBusyKeys((current) => new Set(current).add(key));
    let declinedUnsigned = false;
    try {
      if (remove) {
        await removeAnimeExtension(item.pkg);
      } else if (options?.preapprovedUnsigned) {
        await installAnimeExtension(item.repository_id, item.pkg, true);
      } else {
        const authorLabel = animeRepoAuthor(item) ?? undefined;
        const authorKey = unsignedBatchAuthorKey(authorLabel, item.repository_id);
        const confirm =
          options?.confirmOverride ??
          (() =>
            confirmUnsigned({
              name: item.name,
              kind: 'apk',
              author: authorLabel,
              authorKey,
            }));
        await withUnsignedConsent(
          (acknowledge) =>
            acknowledge
              ? installAnimeExtension(item.repository_id, item.pkg, true)
              : installAnimeExtension(item.repository_id, item.pkg),
          async () => {
            const ok = await confirm();
            if (!ok) declinedUnsigned = true;
            return ok;
          },
        );
      }
      if (!options?.silent) {
        toast({ title: `${item.name} ${remove ? 'removed' : outdated ? 'updated' : 'installed'}` });
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.animeExtensions }),
        queryClient.invalidateQueries({ queryKey: queryKeys.sources }),
      ]);
      return true;
    } catch (error) {
      if (!options?.silent && !declinedUnsigned) {
        reportError(
          error,
          `Couldn't ${remove ? 'remove' : outdated ? 'update' : 'install'} ${item.name}.`,
        );
      }
      return false;
    } finally {
      activeKeys.current.delete(key);
      setBusyKeys((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  const requestRemove = (item: AvailableAnimeExtension) => {
    const affected = affectedTitlesFor(item);
    if (affected.length > 0) {
      setRemoveTarget({
        name: item.name,
        kind: 'anime',
        affectedTitles: affected,
        onConfirm: () => void act(item, true),
      });
      return;
    }
    void act(item, true);
  };

  const handleUpdateAll = async () => {
    if (updatingAll || updatableItems.length === 0) return;
    const targets = [...updatableItems];
    setUpdatingAll({ done: 0, total: targets.length });

    const countByAuthor = new Map<string, { count: number; label: string }>();
    const authorOf = (item: AvailableAnimeExtension) => {
      const label = animeRepoAuthor(item) ?? 'this repository';
      return {
        key: unsignedBatchAuthorKey(label, item.repository_id),
        label,
      };
    };
    for (const item of targets) {
      const a = authorOf(item);
      const prev = countByAuthor.get(a.key);
      if (prev) prev.count += 1;
      else countByAuthor.set(a.key, { count: 1, label: a.label });
    }

    const approvedAuthors = new Set<string>();
    const declinedAuthors = new Set<string>();
    let updated = 0;
    let failed = 0;
    let skipped = 0;

    try {
      for (let i = 0; i < targets.length; i++) {
        const item = targets[i];
        const a = authorOf(item);
        if (declinedAuthors.has(a.key)) {
          skipped += 1;
          setUpdatingAll({ done: i + 1, total: targets.length });
          continue;
        }
        const batchInfo = countByAuthor.get(a.key)!;
        const confirmForBatch = async () => {
          if (approvedAuthors.has(a.key)) return true;
          if (declinedAuthors.has(a.key)) return false;
          const ok = await confirmUnsigned({
            name: item.name,
            kind: 'apk',
            batchCount: batchInfo.count,
            author: batchInfo.label,
            authorKey: a.key,
          });
          if (ok) approvedAuthors.add(a.key);
          else declinedAuthors.add(a.key);
          return ok;
        };

        const ok = await act(item, false, true, {
          silent: true,
          preapprovedUnsigned: approvedAuthors.has(a.key),
          confirmOverride: confirmForBatch,
        });
        if (ok) updated += 1;
        else if (declinedAuthors.has(a.key)) skipped += 1;
        else failed += 1;
        setUpdatingAll({ done: i + 1, total: targets.length });
      }
      const parts: string[] = [];
      if (updated > 0) parts.push(`Updated ${updated}`);
      if (failed > 0) parts.push(`${failed} failed`);
      if (skipped > 0) parts.push(`${skipped} skipped`);
      toast({
        description:
          parts.length > 0 ? parts.join(' · ') : 'All extensions are already up to date.',
      });
    } finally {
      setUpdatingAll(null);
    }
  };

  const sections = useMemo<ExtensionSectionGroup<AvailableAnimeExtension>[]>(() => {
    const grouped: ExtensionSectionGroup<AvailableAnimeExtension>[] = [];
    for (const { label, Icon, iconClassName } of SECTIONS) {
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
      grouped.push({
        label,
        Icon,
        iconClassName,
        totalCount: sectionItems.length,
        languages,
        headerAction:
          label === 'Updates' && sectionItems.length > 1 ? (
            <button
              type="button"
              onClick={() => void handleUpdateAll()}
              disabled={updatingAll !== null || !list.data?.engine}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-amber-500/15 px-2.5 py-1 text-xs font-medium text-amber-700 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-50 dark:text-amber-400"
            >
              {updatingAll ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                  Updating {updatingAll.done} / {updatingAll.total}…
                </>
              ) : (
                <>
                  <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden />
                  Update all ({sectionItems.length})
                </>
              )}
            </button>
          ) : undefined,
      });
    }
    return grouped;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, updatingAll, list.data?.engine]);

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
  const isFiltered = Boolean(
    needle || filters.language || filters.origin || filters.rating || filters.status,
  );

  const renderAnimeRow = (item: AvailableAnimeExtension) => {
    const key = rowKeyOf(item);
    const status = animeStatusOf(item);
    const isInstalled = item.installed_version !== null;
    const outdated = status === 'update';
    const rowBusy = busyKeys.has(key);
    const rowDisabled = rowBusy || !engineRunning;
    const repoLabel = animeRepoAuthor(item);
    const badges = buildExtensionStatusBadges({
      status,
      repoOffline: item.repo_offline,
      sourceCount: item.source_count,
      duplicateRepoCount: item.duplicate_repos?.length ?? 0,
    });
    const iconUrl = item.icon_url ? buildImageProxyUrl(item.icon_url) : null;

    const openDetails = () => {
      setInspectTarget({
        kind: 'anime',
        name: item.name,
        packageId: item.pkg,
        iconUrl,
        lang: item.lang,
        nsfw: item.nsfw,
        status,
        installed: isInstalled,
        hasUpdate: outdated,
        installedVersion: item.installed_version,
        availableVersion: item.available_version ?? (!item.orphaned ? item.version : null),
        repoOffline: item.repo_offline,
        repositoryLabel: repoLabel,
        repositoryUrl: item.installed_repo ?? null,
        installedRepoUrl: item.installed_repo ?? null,
        duplicateRepos: item.duplicate_repos ?? [],
        sources: item.sources ?? [],
        badges,
        affectedTitles: affectedTitlesFor(item),
        busy: rowBusy,
        disableInstall: rowDisabled || item.obsolete || item.incompatible || !item.repository_id,
        onInstall: !isInstalled ? () => void act(item, false, false) : undefined,
        onUpdate: outdated ? () => void act(item, false, true) : undefined,
        onRemove: isInstalled ? () => requestRemove(item) : undefined,
      });
    };

    return (
      <ExtensionCard
        key={key}
        headingLevel="h5"
        name={item.name}
        iconUrl={iconUrl}
        lang={sourceLanguageName(item.lang)}
        version={formatExtensionVersion(
          item.installed_version,
          item.available_version ?? (!item.orphaned ? item.version : null),
          outdated,
        )}
        repository={repoLabel}
        nsfw={item.nsfw}
        badges={badges}
        onInspect={openDetails}
        note={
          status === 'orphaned' ? (
            <>No active repository lists this extension — it won&apos;t receive updates.</>
          ) : undefined
        }
        primaryAction={
          !isInstalled || outdated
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
                disabled: rowDisabled || item.obsolete || item.incompatible || !item.repository_id,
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
          isInstalled
            ? {
                ariaLabel: `Remove ${item.name}`,
                onClick: () => requestRemove(item),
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
        showStatus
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
      <ExtensionDetailsDialog details={inspectTarget} onClose={() => setInspectTarget(null)} />
      <ExtensionRemoveDialog target={removeTarget} onClose={() => setRemoveTarget(null)} />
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

/** Extensions catalog for a single media kind (manga or anime). */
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
