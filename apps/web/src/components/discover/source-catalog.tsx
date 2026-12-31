'use client';

import { useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowUpCircle,
  CircleArrowUp,
  Download,
  Loader2,
  PackageCheck,
  PackageOpen,
  RefreshCw,
} from 'lucide-react';
import {
  buildInstalledExtensionIconUrl,
  type ExtensionSubSourceInfo,
  type MangaListItem,
  type SuwayomiExtension,
} from '@projekt-manga/api-client';
import { describeLoadError } from '@/lib/load-error';
import { extensionActions, useSourceCatalog, type CatalogEntry } from '@/lib/extensions-store';
import { queryClient, queryKeys } from '@/lib/query-client';
import { Skeleton } from '@/components/ui/skeleton';
import { AddRepositoryForm } from '@/components/extensions/add-repository-form';
import { repairSourceName, sourceLanguageGroup, sourceLanguageName } from '@/lib/source-language';
import { compareLanguageGroups, type DiscoverFilters } from '@/lib/discover-filters';
import {
  buildExtensionStatusBadges,
  formatExtensionVersion,
  isNewerExtensionVersion,
  matchesExtensionStatusFilter,
  needsAttentionStatus,
  resolveExtensionStatus,
  unsignedBatchAuthorKey,
  type ExtensionStatusFilter,
} from '@/lib/extension-status';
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
  type ExtensionPrimaryAction,
  type ExtensionSecondaryAction,
} from '@/components/media';
import { ExtensionDetailsDialog, type ExtensionDetailsModel } from './extension-details-dialog';
import { ExtensionRemoveDialog, type ExtensionRemoveTarget } from './extension-remove-dialog';

function errorMessage(error: unknown, fallback: string): string {
  const detail = describeLoadError(error);
  return detail ? `${fallback.replace(/\.$/, '')}: ${detail}` : fallback;
}

type SectionLabel = 'Needs attention' | 'Updates' | 'Installed' | 'Available';

type CatalogRow =
  | { kind: 'repository'; key: string; name: string; lang: string; item: CatalogEntry }
  | { kind: 'engine'; key: string; name: string; lang: string; extension: SuwayomiExtension };

function rowStatusOf(row: CatalogRow) {
  if (row.kind === 'repository') {
    const installed = row.item.installedId !== null;
    return resolveExtensionStatus({
      installed,
      hasUpdate: installed && row.item.updateAvailable,
      orphaned: row.item.orphaned,
      obsolete: row.item.obsolete,
    });
  }
  const hasUpdate =
    row.extension.installed &&
    (row.extension.has_update ||
      isNewerExtensionVersion(row.extension.installed_version, row.extension.available_version));
  return resolveExtensionStatus({
    status: row.extension.status,
    installed: row.extension.installed,
    hasUpdate,
    orphaned: row.extension.orphaned,
    obsolete: row.extension.obsolete,
    incompatible: row.extension.incompatible,
  });
}

function sectionOf(row: CatalogRow): SectionLabel {
  const status = rowStatusOf(row);
  if (needsAttentionStatus(status)) return 'Needs attention';
  if (status === 'update') return 'Updates';
  if (status === 'installed') return 'Installed';
  return 'Available';
}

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

/** Merged installable source catalog combining extension repositories and the extension engine. */
export function SourceCatalog({
  filters = emptySourceFilters,
  language = '',
  statusFilter = '',
  repositoryId = null,
  showRepositories = true,
  showEngine = false,
  engineRepository = null,
}: {
  filters?: SourceFiltersValue;
  language?: string;
  statusFilter?: ExtensionStatusFilter;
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
  const [inspectTarget, setInspectTarget] = useState<ExtensionDetailsModel | null>(null);
  const [removeTarget, setRemoveTarget] = useState<ExtensionRemoveTarget | null>(null);
  const [updatingAll, setUpdatingAll] = useState<{ done: number; total: number } | null>(null);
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
              (item.installedId !== null || !repositoryById.get(item.repositoryId)?.fetchError),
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
      .filter((row) =>
        matchesExtensionStatusFilter(
          {
            status: rowStatusOf(row),
            installed:
              row.kind === 'engine' ? row.extension.installed : row.item.installedId !== null,
          },
          statusFilter,
        ),
      )
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [visibleEntries, engineExtensions, activeLanguage, statusFilter]);

  const updatableRows = useMemo(() => rows.filter((row) => sectionOf(row) === 'Updates'), [rows]);

  const affectedTitlesFor = (sourceIds: string[]): string[] => {
    if (sourceIds.length === 0) return [];
    const idSet = new Set(sourceIds);
    const cached = queryClient.getQueryData<MangaListItem[]>(queryKeys.mangaLibrary) ?? [];
    return cached
      .filter((title) => title.in_library !== false && idSet.has(title.source))
      .map((title) => title.title);
  };

  const resetKey = [
    filters.name,
    filters.rating,
    filters.status,
    statusFilter,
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

  const repoAuthorInfo = (item: CatalogEntry) => {
    const repo = repositoryById.get(item.repositoryId);
    const author = (repo ? repositoryAuthor(repo) : null) ?? (item.repositoryName || undefined);
    return {
      author,
      authorKey: unsignedBatchAuthorKey(author, item.repositoryId),
    };
  };

  const handleInstall = (item: CatalogEntry) =>
    runRow(`${item.repositoryId}:${item.entry.source_key}`, 'install', async () => {
      const displayName = repairSourceName(item.entry.name);
      const { author, authorKey } = repoAuthorInfo(item);
      let declined = false;
      try {
        await extensionActions.install(item.repositoryId, item.entry.source_key, async () => {
          const ok = await confirmUnsigned({
            name: displayName,
            kind: 'extension',
            author,
            authorKey,
          });
          if (!ok) declined = true;
          return ok;
        });
        toast({ description: `${displayName} installed.` });
      } catch (error) {
        if (declined) return;
        toast({
          description: errorMessage(error, `Couldn't install ${displayName}.`),
        });
      }
    });

  const performUninstallRepo = (item: CatalogEntry) =>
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

  const requestUninstallRepo = (item: CatalogEntry) => {
    const affected = affectedTitlesFor([item.entry.source_key]);
    if (affected.length > 0) {
      setRemoveTarget({
        name: repairSourceName(item.entry.name),
        kind: 'manga',
        affectedTitles: affected,
        onConfirm: () => void performUninstallRepo(item),
      });
      return;
    }
    void performUninstallRepo(item);
  };

  const requestUninstallEngine = (extension: SuwayomiExtension) => {
    const sourceIds = (extension.sources ?? []).map((src) => src.id);
    const affected = affectedTitlesFor(sourceIds);
    if (affected.length > 0) {
      setRemoveTarget({
        name: extension.name,
        kind: 'manga',
        affectedTitles: affected,
        onConfirm: () => void engineActions.change(extension, 'uninstall'),
      });
      return;
    }
    void engineActions.change(extension, 'uninstall');
  };

  const handleUpdate = (item: CatalogEntry) =>
    runRow(`${item.repositoryId}:${item.entry.source_key}`, 'update', async () => {
      if (!item.installedId) return;
      const displayName = repairSourceName(item.entry.name);
      const { author, authorKey } = repoAuthorInfo(item);
      let declined = false;
      try {
        const changed = await extensionActions.checkForUpdate(item.installedId, async () => {
          const ok = await confirmUnsigned({
            name: displayName,
            kind: 'extension',
            author,
            authorKey,
          });
          if (!ok) declined = true;
          return ok;
        });
        toast({
          description: changed ? `${displayName} updated.` : `${displayName} is up to date.`,
        });
      } catch (error) {
        if (declined) return;
        toast({
          description: errorMessage(error, `Couldn't update ${displayName}.`),
        });
      }
    });

  const handleUpdateAll = async () => {
    if (updatingAll || updatableRows.length === 0) return;
    const targets = [...updatableRows];
    setUpdatingAll({ done: 0, total: targets.length });

    // Count items per unsigned author/repository so each distinct publisher is prompted once.
    const countByAuthorKey = new Map<
      string,
      { count: number; label: string; kind: 'apk' | 'extension' }
    >();
    const metaFor = (row: CatalogRow) => {
      if (row.kind === 'engine') {
        const author = engineAuthor(row.extension.repo) ?? row.extension.repo ?? 'this repository';
        return {
          key: unsignedBatchAuthorKey(author, row.extension.repo),
          label: author,
          kind: 'apk' as const,
        };
      }
      const repo = repositoryById.get(row.item.repositoryId);
      const author = (repo ? repositoryAuthor(repo) : null) ?? row.item.repositoryName;
      return {
        key: unsignedBatchAuthorKey(author, row.item.repositoryId),
        label: author || 'this repository',
        kind: 'extension' as const,
      };
    };
    for (const row of targets) {
      const m = metaFor(row);
      const prev = countByAuthorKey.get(m.key);
      if (prev) prev.count += 1;
      else countByAuthorKey.set(m.key, { count: 1, label: m.label, kind: m.kind });
    }

    const approvedAuthors = new Set<string>();
    const declinedAuthors = new Set<string>();
    let updated = 0;
    let failed = 0;
    let skipped = 0;

    try {
      for (let i = 0; i < targets.length; i++) {
        const row = targets[i];
        const m = metaFor(row);
        if (declinedAuthors.has(m.key)) {
          skipped += 1;
          setUpdatingAll({ done: i + 1, total: targets.length });
          continue;
        }
        const batchInfo = countByAuthorKey.get(m.key)!;
        const confirmForBatch = async () => {
          if (approvedAuthors.has(m.key)) return true;
          if (declinedAuthors.has(m.key)) return false;
          const ok = await confirmUnsigned({
            name: row.name,
            kind: m.kind,
            batchCount: batchInfo.count,
            author: batchInfo.label,
            authorKey: m.key,
          });
          if (ok) approvedAuthors.add(m.key);
          else declinedAuthors.add(m.key);
          return ok;
        };

        if (row.kind === 'engine') {
          const ok = await engineActions.change(row.extension, 'update', confirmForBatch, {
            silent: true,
            preapprovedUnsigned: approvedAuthors.has(m.key),
          });
          if (ok) updated += 1;
          else if (declinedAuthors.has(m.key)) skipped += 1;
          else failed += 1;
        } else if (row.item.installedId) {
          try {
            const changed = await extensionActions.checkForUpdate(
              row.item.installedId,
              confirmForBatch,
            );
            if (changed) updated += 1;
          } catch {
            if (declinedAuthors.has(m.key)) skipped += 1;
            else failed += 1;
          }
        }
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

  const sections = useMemo<ExtensionSectionGroup<CatalogRow>[]>(() => {
    const grouped: ExtensionSectionGroup<CatalogRow>[] = [];
    for (const { label, Icon, iconClassName } of SECTIONS) {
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
      grouped.push({
        label,
        Icon,
        iconClassName,
        totalCount: sectionRows.length,
        languages,
        headerAction:
          label === 'Updates' && sectionRows.length > 1 ? (
            <button
              type="button"
              onClick={() => void handleUpdateAll()}
              disabled={updatingAll !== null}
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
                  Update all ({sectionRows.length})
                </>
              )}
            </button>
          ) : undefined,
      });
    }
    return grouped;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, updatingAll]);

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
    const status = rowStatusOf(row);
    const author =
      row.kind === 'engine'
        ? engineAuthor(row.extension.repo ?? row.extension.installed_repo)
        : repository
          ? repositoryAuthor(repository)
          : row.item.repositoryName || null;
    const isNsfw =
      row.kind === 'engine'
        ? row.extension.is_nsfw
        : (row.item.entry.content_rating ?? (row.item.entry.isNSFW ? 'nsfw' : null)) === 'nsfw';
    const isMixed = row.kind === 'repository' && row.item.entry.content_rating === 'mixed';
    const isInstalled =
      row.kind === 'engine' ? row.extension.installed : row.item.installedId !== null;
    const updateAvailable = status === 'update';
    const installedVersion =
      row.kind === 'engine'
        ? (row.extension.installed_version ??
          (row.extension.installed ? row.extension.version : null))
        : row.item.installedVersion;
    const availableVersion =
      row.kind === 'engine'
        ? (row.extension.available_version ??
          (!row.extension.orphaned ? row.extension.version : null))
        : row.item.orphaned
          ? null
          : row.item.entry.version;
    const badges = buildExtensionStatusBadges({
      status,
      repoOffline: row.kind === 'engine' ? row.extension.repo_offline : row.item.repoOffline,
      conflictsWithInstalled: row.kind === 'repository' ? row.item.conflictsWithInstalled : false,
      isMixed,
      sourceCount: row.kind === 'engine' ? row.extension.source_count : undefined,
      repositoryBadge: repository?.badge_label,
      duplicateRepoCount: row.kind === 'engine' ? (row.extension.duplicate_repos?.length ?? 0) : 0,
    });

    let primaryAction: ExtensionPrimaryAction | undefined;
    let secondaryAction: ExtensionSecondaryAction | undefined;
    if (row.kind === 'engine') {
      const { extension } = row;
      const busy = engineActions.busy.has(extension.pkg_name);
      if (!extension.installed) {
        const engineAuthorKey = unsignedBatchAuthorKey(
          author,
          extension.repo ?? extension.installed_repo,
        );
        primaryAction = {
          label: busy ? 'Installing…' : 'Install',
          ariaLabel: `Install ${row.name}`,
          onClick: () =>
            void engineActions.change(extension, 'install', () =>
              confirmUnsigned({
                name: row.name,
                kind: 'apk',
                author: author ?? undefined,
                authorKey: engineAuthorKey,
              }),
            ),
          disabled: extension.obsolete || extension.incompatible,
          busy,
          tone: 'primary',
          icon: <Download className="h-3.5 w-3.5" aria-hidden />,
        };
      } else if (updateAvailable) {
        const engineAuthorKey = unsignedBatchAuthorKey(
          author,
          extension.repo ?? extension.installed_repo,
        );
        primaryAction = {
          label: busy ? 'Updating…' : 'Update',
          ariaLabel: `Update ${row.name}`,
          onClick: () =>
            void engineActions.change(extension, 'update', () =>
              confirmUnsigned({
                name: row.name,
                kind: 'apk',
                author: author ?? undefined,
                authorKey: engineAuthorKey,
              }),
            ),
          busy,
          tone: 'amber',
          icon: <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden />,
        };
      }
      if (extension.installed) {
        secondaryAction = {
          ariaLabel: `Remove ${row.name}`,
          onClick: () => requestUninstallEngine(extension),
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
          disabled: item.conflictsWithInstalled || item.obsolete,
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
          onClick: () => requestUninstallRepo(item),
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

    const openDetails = () => {
      const subSources: ExtensionSubSourceInfo[] =
        row.kind === 'engine'
          ? (row.extension.sources ?? [])
          : [
              {
                id: row.item.entry.source_key,
                name: row.name,
                lang: row.lang,
                base_url: row.item.entry.base_url || null,
                is_nsfw: isNsfw,
              },
            ];
      setInspectTarget({
        kind: 'manga',
        name: row.name,
        packageId: row.kind === 'engine' ? row.extension.pkg_name : row.item.entry.source_key,
        iconUrl,
        iconCacheKey: row.kind === 'repository' ? row.item.entry.source_key : undefined,
        lang: row.lang,
        nsfw: isNsfw,
        status,
        installed: isInstalled,
        hasUpdate: updateAvailable,
        installedVersion,
        availableVersion,
        repoOffline: row.kind === 'engine' ? row.extension.repo_offline : row.item.repoOffline,
        repositoryLabel: author,
        repositoryUrl: row.kind === 'engine' ? row.extension.repo : (repository?.url ?? null),
        installedRepoUrl: row.kind === 'engine' ? row.extension.installed_repo : null,
        duplicateRepos: row.kind === 'engine' ? row.extension.duplicate_repos : [],
        description: row.kind === 'repository' ? row.item.entry.description : null,
        sources: subSources,
        badges,
        affectedTitles: affectedTitlesFor(subSources.map((src) => src.id)),
        busy:
          row.kind === 'engine'
            ? engineActions.busy.has(row.extension.pkg_name)
            : busyKeys.has(row.key),
        disableInstall:
          row.kind === 'engine'
            ? row.extension.obsolete || row.extension.incompatible
            : row.item.conflictsWithInstalled || row.item.obsolete,
        onInstall: !isInstalled
          ? () => {
              if (row.kind === 'engine') {
                const engineAuthorKey = unsignedBatchAuthorKey(
                  author,
                  row.extension.repo ?? row.extension.installed_repo,
                );
                void engineActions.change(row.extension, 'install', () =>
                  confirmUnsigned({
                    name: row.name,
                    kind: 'apk',
                    author: author ?? undefined,
                    authorKey: engineAuthorKey,
                  }),
                );
              } else {
                void handleInstall(row.item);
              }
            }
          : undefined,
        onUpdate: updateAvailable
          ? () => {
              if (row.kind === 'engine') {
                const engineAuthorKey = unsignedBatchAuthorKey(
                  author,
                  row.extension.repo ?? row.extension.installed_repo,
                );
                void engineActions.change(row.extension, 'update', () =>
                  confirmUnsigned({
                    name: row.name,
                    kind: 'apk',
                    author: author ?? undefined,
                    authorKey: engineAuthorKey,
                  }),
                );
              } else {
                void handleUpdate(row.item);
              }
            }
          : undefined,
        onRemove: isInstalled
          ? () => {
              if (row.kind === 'engine') requestUninstallEngine(row.extension);
              else requestUninstallRepo(row.item);
            }
          : undefined,
      });
    };

    return (
      <ExtensionCard
        key={row.key}
        headingLevel="h5"
        name={row.name}
        iconUrl={iconUrl}
        iconCacheKey={row.kind === 'repository' ? row.item.entry.source_key : undefined}
        lang={sourceLanguageName(row.lang)}
        version={formatExtensionVersion(installedVersion, availableVersion, updateAvailable)}
        repository={author}
        nsfw={isNsfw}
        badges={badges}
        primaryAction={primaryAction}
        secondaryAction={secondaryAction}
        onInspect={openDetails}
        note={
          status === 'orphaned' ? (
            <>No active repository lists this extension — it won&apos;t receive updates.</>
          ) : row.kind === 'repository' && row.item.conflictsWithInstalled ? (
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
      <ExtensionDetailsDialog details={inspectTarget} onClose={() => setInspectTarget(null)} />
      <ExtensionRemoveDialog target={removeTarget} onClose={() => setRemoveTarget(null)} />
    </section>
  );
}
