'use client';

import { useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowUpCircle,
  CircleArrowUp,
  Download,
  PackageCheck,
  PackageOpen,
  RefreshCw,
} from 'lucide-react';
import { buildInstalledExtensionIconUrl, type SuwayomiExtension } from '@projekt-manga/api-client';
import { describeLoadError } from '@/lib/load-error';
import { extensionActions, useSourceCatalog, type CatalogEntry } from '@/lib/extensions-store';
import { Skeleton } from '@/components/ui/skeleton';
import { AddRepositoryForm } from '@/components/extensions/add-repository-form';
import { repairSourceName, sourceLanguageGroup, sourceLanguageName } from '@/lib/source-language';
import { compareLanguageGroups, type DiscoverFilters } from '@/lib/discover-filters';
import { toast } from '@/hooks/use-toast';
import { useUnsignedInstallConfirm } from '@/hooks/use-unsigned-install-confirm';
import { repositoryAuthor } from '@/lib/repository-url';
import {
  engineAuthor,
  matchesEngineFilters,
  useEngineExtensionActions,
  useSuwayomiExtensions,
} from '@/lib/engine-extensions';
import {
  EngineStatusNotice,
  InfiniteGroupedExtensions,
  type ExtensionSectionGroup,
} from './suwayomi-extensions';
import {
  emptySourceFilters,
  matchesSourceFilters,
  type SourceFiltersValue,
} from './source-filters';
import { useContentPrivacy, isAdultSource } from './content-privacy';
import { sourceIconUrl } from '@/lib/source-url';
import {
  EmptyState,
  ExtensionCard,
  type ExtensionBadge,
  type ExtensionPrimaryAction,
  type ExtensionSecondaryAction,
} from '@/components/media';

function errorMessage(error: unknown, fallback: string): string {
  const detail = describeLoadError(error);
  return detail ? `${fallback.replace(/\.$/, '')}: ${detail}` : fallback;
}

type SectionLabel = 'Updates' | 'Installed' | 'Available';

type CatalogRow =
  | { kind: 'repository'; key: string; name: string; lang: string; item: CatalogEntry }
  | { kind: 'engine'; key: string; name: string; lang: string; extension: SuwayomiExtension };

function sectionOf(row: CatalogRow): SectionLabel {
  if (row.kind === 'repository') {
    if (row.item.installedId === null) return 'Available';
    return row.item.updateAvailable ? 'Updates' : 'Installed';
  }
  if (!row.extension.installed) return 'Available';
  return row.extension.has_update ? 'Updates' : 'Installed';
}

const SECTIONS: Array<{ label: SectionLabel; Icon: typeof PackageOpen }> = [
  { label: 'Updates', Icon: CircleArrowUp },
  { label: 'Installed', Icon: PackageCheck },
  { label: 'Available', Icon: PackageOpen },
];

const CARD_GRID_CLASS = 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3';

/** Merged installable source catalog combining extension repositories and the extension engine. */
export function SourceCatalog({
  filters = emptySourceFilters,
  language = '',
  repositoryId = null,
  showRepositories = true,
  showEngine = false,
  engineRepository = null,
}: {
  filters?: SourceFiltersValue;
  language?: string;
  repositoryId?: string | null;
  showRepositories?: boolean;
  showEngine?: boolean;
  engineRepository?: string | null;
}) {
  const { repositories, entries, loading, hasNoRepositories } = useSourceCatalog();
  const engine = useSuwayomiExtensions(showEngine);
  const engineActions = useEngineExtensionActions();
  const withEngine = showEngine && engine.enabled;
  const repositoryById = useMemo(
    () => new Map(repositories.map((repository) => [repository.id, repository])),
    [repositories],
  );
  const [privacy] = useContentPrivacy();
  const { confirmUnsigned, dialog } = useUnsignedInstallConfirm();
  const activeLanguage = language || 'all';
  const visibleEntries = useMemo(
    () =>
      showRepositories
        ? entries.filter(
            (item) =>
              (!privacy.hideAdult ||
                !isAdultSource(item.entry.content_rating, item.entry.isNSFW)) &&
              matchesSourceFilters(item.entry, item.installedId !== null, filters) &&
              (!repositoryId || item.repositoryId === repositoryId) &&
              !repositoryById.get(item.repositoryId)?.fetchError,
          )
        : [],
    [showRepositories, entries, privacy.hideAdult, filters, repositoryId, repositoryById],
  );
  const engineListData = engine.list.data;
  const engineExtensions = useMemo(
    () =>
      withEngine
        ? (engineListData ?? []).filter(
            (extension) =>
              (engineRepository === null || (extension.repo ?? '') === engineRepository) &&
              matchesEngineFilters(
                extension,
                filters.name,
                { language: '', rating: filters.rating as DiscoverFilters['rating'] },
                privacy.hideAdult,
              ),
          )
        : [],
    [withEngine, engineListData, engineRepository, filters.name, filters.rating, privacy.hideAdult],
  );
  const rows = useMemo<CatalogRow[]>(() => {
    const inLanguage = (lang: string) =>
      activeLanguage === 'all' || sourceLanguageGroup(lang) === activeLanguage;
    return [
      ...visibleEntries.map((item): CatalogRow => ({
        kind: 'repository',
        key: `${item.repositoryId}:${item.entry.source_key}`,
        name: repairSourceName(item.entry.name),
        lang: item.entry.lang,
        item,
      })),
      ...engineExtensions.map((extension): CatalogRow => ({
        kind: 'engine',
        key: `engine:${extension.pkg_name}`,
        name: extension.name,
        lang: extension.lang,
        extension,
      })),
    ]
      .filter((row) => inLanguage(row.lang))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [visibleEntries, engineExtensions, activeLanguage]);
  const sections = useMemo<ExtensionSectionGroup<CatalogRow>[]>(() => {
    const grouped: ExtensionSectionGroup<CatalogRow>[] = [];
    for (const { label, Icon } of SECTIONS) {
      const sectionRows = rows.filter((row) => sectionOf(row) === label);
      if (sectionRows.length === 0) continue;
      const byLang = new Map<string, CatalogRow[]>();
      for (const row of sectionRows) {
        const group = sourceLanguageGroup(row.lang);
        const bucket = byLang.get(group);
        if (bucket) bucket.push(row);
        else byLang.set(group, [row]);
      }
      const languages = [...byLang.keys()].sort(compareLanguageGroups).map((group) => ({
        languageKey: group,
        languageLabel: sourceLanguageName(group),
        items: byLang.get(group)!,
      }));
      grouped.push({ label, Icon, totalCount: sectionRows.length, languages });
    }
    return grouped;
  }, [rows]);
  const resetKey = [
    filters.name,
    filters.rating,
    filters.status,
    Array.isArray(filters.language) ? filters.language.join(',') : filters.language,
    activeLanguage,
    repositoryId ?? '',
    showRepositories ? '1' : '0',
    showEngine ? '1' : '0',
    engineRepository ?? '',
    privacy.hideAdult ? '1' : '0',
  ].join('|');
  const resultCount = rows.length;
  const [busyKeys, setBusyKeys] = useState<Set<string>>(new Set());
  const activeKeys = useRef(new Set<string>());

  const setBusy = (key: string, busy: boolean) =>
    setBusyKeys((prev) => {
      const next = new Set(prev);
      if (busy) next.add(key);
      else next.delete(key);
      return next;
    });

  const run = async (key: string, action: () => Promise<void>) => {
    if (activeKeys.current.has(key)) return;
    activeKeys.current.add(key);
    setBusy(key, true);
    try {
      await action();
    } finally {
      activeKeys.current.delete(key);
      setBusy(key, false);
    }
  };

  const [rowActions, setRowActions] = useState<Record<string, 'install' | 'remove' | 'update'>>({});
  const runRow = (
    key: string,
    kind: 'install' | 'remove' | 'update',
    action: () => Promise<void>,
  ) => {
    if (activeKeys.current.has(key)) return Promise.resolve();
    setRowActions((prev) => ({ ...prev, [key]: kind }));
    return run(key, action).finally(() =>
      setRowActions((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      }),
    );
  };

  const handleInstall = (item: CatalogEntry) =>
    runRow(`${item.repositoryId}:${item.entry.source_key}`, 'install', async () => {
      try {
        await extensionActions.install(item.repositoryId, item.entry.source_key, confirmUnsigned);
        toast({ description: `${repairSourceName(item.entry.name)} installed.` });
      } catch (error) {
        toast({
          description: errorMessage(
            error,
            `Couldn't install ${repairSourceName(item.entry.name)}.`,
          ),
        });
      }
    });

  const handleUninstall = (item: CatalogEntry) =>
    runRow(`${item.repositoryId}:${item.entry.source_key}`, 'remove', async () => {
      if (!item.installedId) return;
      try {
        await extensionActions.uninstall(item.installedId);
        toast({ description: `${repairSourceName(item.entry.name)} removed.` });
      } catch (error) {
        toast({
          description: errorMessage(error, `Couldn't remove ${repairSourceName(item.entry.name)}.`),
        });
      }
    });

  const handleUpdate = (item: CatalogEntry) =>
    runRow(`${item.repositoryId}:${item.entry.source_key}`, 'update', async () => {
      if (!item.installedId) return;
      try {
        const changed = await extensionActions.checkForUpdate(item.installedId, confirmUnsigned);
        toast({
          description: changed
            ? `${repairSourceName(item.entry.name)} updated.`
            : `${repairSourceName(item.entry.name)} is up to date.`,
        });
      } catch (error) {
        toast({
          description: errorMessage(error, `Couldn't update ${repairSourceName(item.entry.name)}.`),
        });
      }
    });

  const handleRefreshRepo = (repositoryId: string, label: string) =>
    run(`repo:${repositoryId}`, async () => {
      try {
        await extensionActions.refreshRepository(repositoryId);
        toast({ description: `${label} refreshed.` });
      } catch (error) {
        toast({ description: errorMessage(error, `Couldn't refresh ${label}.`) });
      }
    });

  const refreshingAll = busyKeys.has('repo:all');
  const handleRefreshAll = () =>
    run('repo:all', async () => {
      const lists = [
        ...repositories.map(
          (repository) => () => extensionActions.refreshRepository(repository.id),
        ),
        ...(withEngine ? [engineActions.refresh] : []),
      ];
      const results = await Promise.allSettled(lists.map((refresh) => refresh()));
      const failed = results.filter((result) => result.status === 'rejected').length;
      toast({
        description:
          failed === 0
            ? `${lists.length} ${lists.length === 1 ? 'list' : 'lists'} refreshed.`
            : `${failed} of ${lists.length} could not be refreshed.`,
      });
    });

  const renderRow = (row: CatalogRow) => {
    const repository = row.kind === 'repository' ? repositoryById.get(row.item.repositoryId) : null;
    const author =
      row.kind === 'engine'
        ? engineAuthor(row.extension.repo)
        : repository
          ? repositoryAuthor(repository)
          : null;
    const isNsfw =
      row.kind === 'engine'
        ? row.extension.is_nsfw
        : (row.item.entry.content_rating ?? (row.item.entry.isNSFW ? 'nsfw' : null)) === 'nsfw';
    const isMixed = row.kind === 'repository' && row.item.entry.content_rating === 'mixed';
    const updateAvailable =
      row.kind === 'engine'
        ? row.extension.installed && row.extension.has_update
        : row.item.updateAvailable;
    const badges: ExtensionBadge[] = [];
    if (isMixed) badges.push({ label: 'Mixed', tone: 'primary' });
    if (row.kind === 'engine' && row.extension.obsolete) {
      badges.push({ label: 'Obsolete', tone: 'muted' });
    }
    if (repository?.badge_label) {
      badges.push({ label: repository.badge_label, tone: 'muted' });
    }

    let primaryAction: ExtensionPrimaryAction | undefined;
    let secondaryAction: ExtensionSecondaryAction | undefined;
    if (row.kind === 'engine') {
      const { extension } = row;
      const busy = engineActions.busy.has(extension.pkg_name);
      if (!extension.installed) {
        primaryAction = {
          label: busy ? 'Installing…' : 'Install',
          ariaLabel: `Install ${row.name}`,
          onClick: () =>
            void engineActions.change(extension, 'install', () =>
              confirmUnsigned({ name: row.name, kind: 'apk' }),
            ),
          disabled: extension.obsolete,
          busy,
          tone: 'primary',
          icon: <Download className="h-3.5 w-3.5" aria-hidden />,
        };
      } else if (extension.has_update) {
        primaryAction = {
          label: busy ? 'Updating…' : 'Update',
          ariaLabel: `Update ${row.name}`,
          onClick: () =>
            void engineActions.change(extension, 'update', () =>
              confirmUnsigned({ name: row.name, kind: 'apk' }),
            ),
          busy,
          tone: 'amber',
          icon: <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden />,
        };
      }
      if (extension.installed) {
        secondaryAction = {
          ariaLabel: `Remove ${row.name}`,
          onClick: () => void engineActions.change(extension, 'uninstall'),
          busy,
          tone: 'destructive',
        };
      }
    } else {
      const { item, key } = row;
      const busy = busyKeys.has(key);
      if (item.installedId === null) {
        primaryAction = {
          label: rowActions[key] === 'install' ? 'Installing…' : 'Install',
          ariaLabel: `Install ${row.name}`,
          onClick: () => void handleInstall(item),
          disabled: item.conflictsWithInstalled,
          busy,
          tone: 'primary',
          icon: <Download className="h-3.5 w-3.5" aria-hidden />,
        };
      } else if (updateAvailable) {
        primaryAction = {
          label: rowActions[key] === 'update' ? 'Updating…' : 'Update',
          ariaLabel: `Update ${row.name}`,
          onClick: () => void handleUpdate(item),
          busy,
          tone: 'amber',
          icon: <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden />,
        };
      }
      if (item.installedId !== null) {
        secondaryAction = {
          ariaLabel: `Remove ${row.name}`,
          onClick: () => void handleUninstall(item),
          busy,
          tone: 'destructive',
        };
      }
    }

    const iconUrl =
      row.kind === 'engine'
        ? sourceIconUrl(row.extension.icon_url)
        : row.item.installedId
          ? buildInstalledExtensionIconUrl(row.item.installedId)
          : sourceIconUrl(row.item.entry.icon_url);

    return (
      <ExtensionCard
        key={row.key}
        headingLevel="h5"
        name={row.name}
        iconUrl={iconUrl}
        iconCacheKey={row.kind === 'repository' ? row.item.entry.source_key : undefined}
        lang={sourceLanguageName(row.lang)}
        version={row.kind === 'engine' ? row.extension.version : row.item.entry.version}
        repository={author}
        nsfw={isNsfw}
        badges={badges}
        primaryAction={primaryAction}
        secondaryAction={secondaryAction}
        note={
          row.kind === 'repository' && row.item.conflictsWithInstalled ? (
            <>
              Another repository already provides{' '}
              <span className="text-foreground">{row.item.entry.source_key}</span>. Remove that one
              first — two sources cannot share an id.
            </>
          ) : undefined
        }
      />
    );
  };

  if (loading && !withEngine) {
    return (
      <section className="mt-12">
        <h2 className="text-sm font-semibold text-foreground">Available sources</h2>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Skeleton className="h-[4.5rem] w-full rounded-2xl" />
          <Skeleton className="h-[4.5rem] w-full rounded-2xl" />
          <Skeleton className="h-[4.5rem] w-full rounded-2xl" />
        </div>
      </section>
    );
  }

  if (hasNoRepositories && !withEngine) {
    return (
      <section className="mt-12">
        <EmptyState
          icon={PackageOpen}
          title="No source repositories yet"
          description="A repository lists the sources you can install. Add one to see them here."
        >
          <div className="mt-2 w-full">
            <AddRepositoryForm compact />
          </div>
          <p className="mt-2 max-w-md text-xs text-muted-foreground">
            Sources run in a restricted process.{' '}
            <Link href="/settings#extensions" className="underline underline-offset-4">
              Manage repositories
            </Link>
          </p>
        </EmptyState>
      </section>
    );
  }

  return (
    <section id="source-catalog" className="mt-12">
      <div className="flex items-center justify-between gap-4">
        <h2 className="text-sm font-semibold text-foreground">Available sources</h2>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handleRefreshAll}
            disabled={refreshingAll || repositories.length === 0}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1 text-xs font-medium text-foreground transition hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${refreshingAll ? 'animate-spin' : ''}`} />
            {refreshingAll ? 'Refreshing…' : 'Refresh'}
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
          {resultCount} catalog results
        </p>
        {withEngine && !engine.list.data?.length && (
          <div className="mt-4">
            <EngineStatusNotice builtIn={engine.builtIn} list={engine.list} />
          </div>
        )}
        {((loading && showRepositories) || (withEngine && engine.list.isPending)) && (
          <div className="mt-4 space-y-2">
            <Skeleton className="h-16 w-full rounded-xl" />
            <Skeleton className="h-16 w-full rounded-xl" />
          </div>
        )}
        {resultCount === 0 && !loading && !(withEngine && engine.list.isPending) && (
          <p className="mt-4 text-sm text-muted-foreground">
            No sources match the current filters.
          </p>
        )}
        <div className="mt-4">
          <InfiniteGroupedExtensions
            sections={sections}
            resetKey={resetKey}
            cardGridClassName={CARD_GRID_CLASS}
            renderItem={renderRow}
          />
        </div>
      </div>
      {repositories
        .filter((repository) => repository.fetchError)
        .map((repository) => {
          const label = repository.name || repository.url;
          const busy = busyKeys.has(`repo:${repository.id}`);
          return (
            <div key={repository.id} className="mt-4 rounded-2xl border border-border/60 p-5">
              <div className="flex items-center justify-between gap-3">
                <h3 className="truncate text-sm font-medium">{label}</h3>
                <button
                  type="button"
                  onClick={() => handleRefreshRepo(repository.id, label)}
                  disabled={busy}
                  aria-label={`Refresh ${label}`}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1 text-xs hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <RefreshCw className={`size-3 ${busy ? 'animate-spin' : ''}`} />
                  Refresh
                </button>
              </div>
              <p className="mt-3 text-sm text-destructive">
                Couldn&apos;t load this repository&apos;s source list: {repository.fetchError}
              </p>
            </div>
          );
        })}
      {dialog}
    </section>
  );
}
