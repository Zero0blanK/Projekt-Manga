'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  getAnimeExtensions,
  getSourceHealth,
  type AvailableAnimeExtension,
  type ExtensionRepositoryWithListing,
} from '@projekt-manga/api-client';
import { installedExtensionsByKey, isContentKind, type ContentKind } from '@projekt-manga/types';
import { KIND_META } from '@/lib/content-kinds';
import { queryClient, queryKeys } from '@/lib/query-client';
import { useSources } from '@/lib/library-store';
import {
  useInstalledExtensions,
  useSourceCatalog,
  type CatalogEntry,
} from '@/lib/extensions-store';
import {
  sourceLanguageEditions,
  sourceLanguageGroup,
  sourceLanguageName,
} from '@/lib/source-language';
import { EMPTY_IDS, parseIdList, useProfilePreference } from '@/lib/profile-preferences';
import {
  clearEngineLanguageChoice,
  collapseEngineLanguages,
  engineGroupKey,
  parseEngineLanguageChoices,
  toggleEngineLanguageChoice,
  type EngineLanguageChoices,
} from '@/lib/engine-language-groups';
import { useCurrentUser } from '@/lib/session-resource';
import { useContentPrivacy, isAdultSource } from '@/components/discover/content-privacy';
import { toDisplaySource, type DisplaySource } from '@/lib/manga-data';
import {
  GLOBAL_SEARCH_HIDE_EMPTY,
  GLOBAL_SEARCH_RESULTS_FIRST,
  SourceSearchCarousel,
  orderSearchSources,
  type SearchOutcome,
} from '@/components/discover/source-search-carousel';
import { useSetting } from '@/lib/app-store';
import { SourceCardsSkeleton } from '@/components/skeletons';
import { NoSourcesEmptyState } from '@/components/discover/no-sources-empty-state';
import { LoadError } from '@/components/load-error';
import { engineAuthor, useSuwayomiExtensions } from '@/lib/engine-extensions';
import { InstalledSourceCard } from '@/components/discover/installed-source-card';
import { SourceOptionsDialog } from '@/components/discover/source-options-dialog';
import { DiscoverFilterBar } from '@/components/discover/discover-filter-bar';
import {
  DiscoverKindShell,
  readRememberedDiscoverKind,
  rememberDiscoverKind,
  type DiscoverView,
} from '@/components/discover/kind-shell';
import {
  ExtensionCatalog,
  type ExtensionFilterControlProps,
  type MangaExtensionCatalogProps,
} from '@/components/discover/extension-catalog';
import { EmptyState } from '@/components/media';
import { Pin, Search, SlidersHorizontal, X } from 'lucide-react';
import { GlobalSearchSourcesDialog } from '@/components/discover/global-search-sources-dialog';
import { selectGlobalSearchSources, useGlobalSearchSources } from '@/lib/global-search-sources';
import {
  EMPTY_DISCOVER_FILTERS,
  engineOrigin,
  engineOriginRepo,
  compareLanguageGroups,
  originRepositoryId,
  readDiscoverFilters,
  repositoryOrigin,
  writeDiscoverFilters,
  type DiscoverFilters,
} from '@/lib/discover-filters';
import { summarizeSourceHealth } from '@/lib/source-health-status';
import { repositoryAuthor } from '@/lib/repository-url';
import { PAGE_FRAME, PageHeader } from '@/components/page-shell';

/** The Extensions tab's filters in the URL, apart from Installed sources' own. */
const EXTENSION_FILTER_PREFIX = 'x';

/** No language chosen yet for any multilingual engine extension. */
const NO_ENGINE_LANGUAGES: EngineLanguageChoices = {};
const EMPTY_CATALOG_ENTRIES: CatalogEntry[] = [];
const EMPTY_REPOSITORIES: ExtensionRepositoryWithListing[] = [];

/** Query parameters that belong to one kind and should clear when switching kinds. */
const KIND_SCOPED_PARAMS = [
  'source',
  'tab',
  'q',
  'lang',
  'origin',
  'rating',
  'health',
  'xlang',
  'xorigin',
  'xrating',
  'xhealth',
];

function parseView(params: URLSearchParams): DiscoverView {
  if (params.get('view') === 'extensions' || params.get('tab') === 'extensions') {
    return 'extensions';
  }
  return 'browse';
}

function isEngineProvider(provider?: string): boolean {
  return provider === 'suwayomi' || provider === 'anime-engine';
}

function normalizeExtensionName(value: string): string {
  return value
    .trim()
    .toLocaleLowerCase()
    .replace(/^aniyomi:\s*/, '');
}

/**
 * Unified Installed Sources browse screen used by every media kind (manga, anime, …).
 * Renders the shared DiscoverFilterBar, Pinned section, Language sections, and InstalledSourceCard grid.
 */
function InstalledSourcesBrowse({
  kind,
  onOpenExtensions,
  name,
  onNameChange,
  filters,
  onFiltersChange,
}: {
  kind: ContentKind;
  onOpenExtensions: () => void;
  name: string;
  onNameChange: (next: string) => void;
  filters: DiscoverFilters;
  onFiltersChange: (next: DiscoverFilters) => void;
}) {
  const meta = KIND_META[kind];

  const {
    sources: apiSources,
    loading,
    error: sourcesError,
    refresh: refreshSources,
  } = useSources(kind);
  const sourcesFailed = !loading && sourcesError !== null && apiSources.length === 0;
  const sourcesLoadError = (
    <LoadError error={sourcesError} onRetry={refreshSources}>
      Your sources didn&apos;t load.
    </LoadError>
  );
  const { installed } = useInstalledExtensions();
  const { entries: catalogueEntries = EMPTY_CATALOG_ENTRIES, repositories = EMPTY_REPOSITORIES } =
    useSourceCatalog();
  const allSources = useMemo(() => apiSources.map(toDisplaySource), [apiSources]);
  const hasAnimeEngineSource = useMemo(
    () => allSources.some((source) => source.provider === 'anime-engine'),
    [allSources],
  );
  const animeExtensions = useQuery(
    {
      queryKey: queryKeys.animeExtensions,
      queryFn: async ({ signal }) =>
        (await getAnimeExtensions(signal)) ?? { engine: false, available: [] },
      staleTime: 5 * 60_000,
      retry: false,
      enabled: hasAnimeEngineSource,
    },
    queryClient,
  );
  const animeExtensionLookup = useMemo(() => {
    const byNameLang = new Map<string, AvailableAnimeExtension>();
    const byName = new Map<string, AvailableAnimeExtension>();
    const byPkg = new Map<string, AvailableAnimeExtension>();
    const byPkgLeaf = new Map<string, AvailableAnimeExtension>();
    for (const item of animeExtensions.data?.available ?? []) {
      const normName = normalizeExtensionName(item.name);
      const normPkg = item.pkg.trim().toLocaleLowerCase();
      const langKey = sourceLanguageGroup(item.lang);
      if (normName) {
        const nameLangKey = `${normName}:${langKey}`;
        if (!byNameLang.has(nameLangKey)) byNameLang.set(nameLangKey, item);
        if (!byName.has(normName)) byName.set(normName, item);
      }
      if (normPkg) {
        if (!byPkg.has(normPkg)) byPkg.set(normPkg, item);
        const leaf = normPkg.split('.').pop();
        if (leaf && !byPkgLeaf.has(leaf)) byPkgLeaf.set(leaf, item);
      }
    }
    return { byNameLang, byName, byPkg, byPkgLeaf };
  }, [animeExtensions.data]);
  const animeFallbackOf = useMemo(() => {
    return (source: DisplaySource): AvailableAnimeExtension | undefined => {
      if (source.provider !== 'anime-engine') return undefined;
      const normName = normalizeExtensionName(source.name);
      const langKey = sourceLanguageGroup(source.lang);
      const compactName = normName.replace(/[^a-z0-9]/g, '');
      return (
        animeExtensionLookup.byNameLang.get(`${normName}:${langKey}`) ??
        animeExtensionLookup.byName.get(normName) ??
        animeExtensionLookup.byPkg.get(source.id.toLocaleLowerCase()) ??
        (compactName ? animeExtensionLookup.byPkgLeaf.get(compactName) : undefined)
      );
    };
  }, [animeExtensionLookup]);
  const resolvedEngineRepo = useMemo(() => {
    return (source: DisplaySource): string => {
      if (source.repo) return source.repo;
      if (source.provider === 'anime-engine') {
        return animeFallbackOf(source)?.repository_name ?? '';
      }
      return '';
    };
  }, [animeFallbackOf]);
  const installedByKey = useMemo(() => installedExtensionsByKey(installed), [installed]);
  const repositoryById = useMemo(
    () => new Map(repositories.map((item) => [item.id, item])),
    [repositories],
  );
  const [privacy] = useContentPrivacy();
  const [pins, setPins] = useProfilePreference('pinnedSources', parseIdList, EMPTY_IDS);
  const [engineLanguages, setEngineLanguages] = useProfilePreference(
    'engineSourceLanguages',
    parseEngineLanguageChoices,
    NO_ENGINE_LANGUAGES,
  );
  const [incognito, setIncognito] = useProfilePreference(
    'incognitoSources',
    parseIdList,
    EMPTY_IDS,
  );
  const { data: health } = useQuery(
    {
      queryKey: queryKeys.sourceHealth,
      queryFn: ({ signal }) => getSourceHealth(signal),
      staleTime: 2 * 60_000,
      refetchOnWindowFocus: true,
    },
    queryClient,
  );
  const healthBySourceId = useMemo(
    () => new Map((health ?? []).map((entry) => [entry.sourceId, entry])),
    [health],
  );

  const visible = useMemo(
    () =>
      allSources.filter(
        (source) =>
          !privacy.hideAdult ||
          !isAdultSource(installedByKey.get(source.id)?.content_rating, source.isNSFW),
      ),
    [allSources, privacy.hideAdult, installedByKey],
  );
  // A multilingual engine extension is one card, in the language chosen for it.
  const folded = useMemo(
    () =>
      collapseEngineLanguages(visible, engineLanguages, {
        language: filters.language,
        preferredLanguage: typeof navigator === 'undefined' ? '' : navigator.language,
      }),
    [visible, engineLanguages, filters.language],
  );
  // A multilingual extension's card stays under Multilingual whichever language it shows.
  const sectionOf = (source: DisplaySource) =>
    folded.languagesOf.has(source.id) ? 'multi' : sourceLanguageGroup(source.lang);
  const authorOf = (source: DisplaySource) => {
    if (source.provider === 'anime-engine') {
      return (
        engineAuthor(source.repo) ??
        (() => {
          const fallback = animeFallbackOf(source);
          if (!fallback) return 'Anime repository';
          return (
            engineAuthor(fallback.repository_url ?? fallback.installed_repo) ??
            (fallback.repository_name
              ? repositoryAuthor({ url: '', name: fallback.repository_name })
              : 'Anime repository')
          );
        })()
      );
    }
    if (isEngineProvider(source.provider)) return engineAuthor(source.repo);
    const repositoryId = installedByKey.get(source.id)?.repository_id;
    const repository = repositoryId ? repositoryById.get(repositoryId) : undefined;
    return repository ? repositoryAuthor(repository) : null;
  };
  const sources = useMemo(() => {
    const needle = name.trim().toLocaleLowerCase();
    const originOf = (source: DisplaySource) =>
      isEngineProvider(source.provider)
        ? engineOrigin(resolvedEngineRepo(source))
        : repositoryOrigin(installedByKey.get(source.id)?.repository_id ?? '');
    const ratingOf = (source: DisplaySource) =>
      installedByKey.get(source.id)?.content_rating ?? (source.isNSFW ? 'nsfw' : 'safe');
    const isFailing = (source: DisplaySource) =>
      summarizeSourceHealth(healthBySourceId.get(source.id)) === 'failing';
    return folded.sources
      .filter(
        (source) =>
          source.name.toLocaleLowerCase().includes(needle) &&
          (!filters.language ||
            sourceLanguageGroup(source.lang) === filters.language ||
            (folded.languagesOf.has(source.id) ? 'multi' : sourceLanguageGroup(source.lang)) ===
              filters.language) &&
          (!filters.origin || originOf(source) === filters.origin) &&
          (!filters.rating || ratingOf(source) === filters.rating) &&
          (!filters.health || isFailing(source)),
      )
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [
    folded,
    name,
    filters.language,
    filters.origin,
    filters.rating,
    filters.health,
    installedByKey,
    healthBySourceId,
    resolvedEngineRepo,
  ]);
  // A multilingual extension is pinned whichever of its languages the pin was saved under, so
  // choosing another language doesn't drop it.
  const idsOf = useCallback(
    (source: DisplaySource) =>
      folded.languagesOf.get(source.id)?.map((member) => member.id) ?? [source.id],
    [folded],
  );
  const pinOf = useCallback(
    (source: DisplaySource) => {
      const ids = idsOf(source);
      return pins.find((id) => ids.includes(id));
    },
    [pins, idsOf],
  );
  const pinnedSources = useMemo(
    () => pins.flatMap((id) => sources.filter((source) => pinOf(source) === id)),
    [pins, sources, pinOf],
  );
  const unpinned = useMemo(() => sources.filter((source) => !pinOf(source)), [sources, pinOf]);
  const languageGroups = useMemo(
    () =>
      [
        ...new Set(
          unpinned.map((source) =>
            folded.languagesOf.has(source.id) ? 'multi' : sourceLanguageGroup(source.lang),
          ),
        ),
      ].sort(compareLanguageGroups),
    [unpinned, folded],
  );
  const filterLanguages = useMemo(
    () =>
      [...new Set(visible.map((source) => sourceLanguageGroup(source.lang)))].sort(
        compareLanguageGroups,
      ),
    [visible],
  );

  const installedOrigins = useMemo(() => {
    const visibleRepositoryIds = new Set(
      visible
        .map((source) => installedByKey.get(source.id)?.repository_id)
        .filter((id): id is string => Boolean(id)),
    );
    const engineOrigins = new Map<string, string>();
    for (const source of visible) {
      if (!isEngineProvider(source.provider)) continue;
      const repo = resolvedEngineRepo(source);
      const value = engineOrigin(repo);
      if (!engineOrigins.has(value)) {
        const fallbackLabel =
          source.provider === 'anime-engine'
            ? (() => {
                const fallback = animeFallbackOf(source);
                if (!fallback) return 'Anime repository';
                return (
                  engineAuthor(fallback.repository_url ?? fallback.installed_repo) ??
                  (fallback.repository_name
                    ? repositoryAuthor({ url: '', name: fallback.repository_name })
                    : 'Anime repository')
                );
              })()
            : 'Extension engine';
        engineOrigins.set(value, engineAuthor(repo) ?? fallbackLabel);
      }
    }
    return [
      ...repositories
        .filter((repository) => visibleRepositoryIds.has(repository.id))
        .map((repository) => ({
          value: repositoryOrigin(repository.id),
          label: repositoryAuthor(repository),
        })),
      ...[...engineOrigins.entries()].map(([value, label]) => ({ value, label })),
    ].sort((a, b) => a.label.localeCompare(b.label));
  }, [visible, installedByKey, repositories, resolvedEngineRepo, animeFallbackOf]);

  const filtered = Boolean(
    name.trim() || filters.language || filters.origin || filters.rating || filters.health,
  );
  const shownPins = pinnedSources.map((source) => pinOf(source)!);
  const reorder = (id: string, direction: number) =>
    setPins((current) => {
      const position = shownPins.indexOf(id);
      const targetId = shownPins[position + direction];
      if (position < 0 || !targetId) return current;
      const index = current.indexOf(id);
      const target = current.indexOf(targetId);
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  const togglePin = (source: DisplaySource) =>
    setPins((current) =>
      pinOf(source) ? current.filter((id) => !idsOf(source).includes(id)) : [...current, source.id],
    );
  // Every language of the extension, so switching to another one stays private.
  const toggleIncognito = (source: DisplaySource) =>
    setIncognito((current) => {
      const others = current.filter((id) => !idsOf(source).includes(id));
      return current.includes(source.id) ? others : [...others, ...idsOf(source)];
    });

  // Open by extension rather than by source: choosing a language changes which source the card
  // stands for, and pinning moves the card, and neither should close the dialog.
  const [optionsFor, setOptionsFor] = useState<string | null>(null);
  const optionsKey = (source: DisplaySource) =>
    folded.languagesOf.has(source.id) ? `group:${engineGroupKey(source)}` : source.id;
  const optionsSource = optionsFor
    ? folded.sources.find((source) => optionsKey(source) === optionsFor)
    : undefined;

  const listingIconOf = (source: DisplaySource) => {
    const catalogueIconUrl = catalogueEntries.find(
      (item) =>
        item.entry.source_key === source.id &&
        item.repositoryId === installedByKey.get(source.id)?.repository_id,
    )?.entry.icon_url;
    const animeFallbackIconUrl =
      !source.icon_url && source.provider === 'anime-engine'
        ? animeFallbackOf(source)?.icon_url
        : undefined;
    return catalogueIconUrl ?? animeFallbackIconUrl;
  };
  const card = (source: DisplaySource) => (
    <InstalledSourceCard
      key={source.id}
      source={source}
      kind={kind}
      record={installedByKey.get(source.id)}
      author={authorOf(source)}
      listingIconUrl={listingIconOf(source)}
      languageEditions={folded.languagesOf.get(source.id)}
      selectedEditions={folded.selectedOf.get(source.id) ?? []}
      pinned={Boolean(pinOf(source))}
      privateReading={incognito.includes(source.id)}
      onTogglePin={() => togglePin(source)}
      onOpenOptions={() => setOptionsFor(optionsKey(source))}
    />
  );
  const optionsDialog = (source: DisplaySource, position: number) => (
    <SourceOptionsDialog
      source={source}
      record={installedByKey.get(source.id)}
      author={authorOf(source)}
      listingIconUrl={listingIconOf(source)}
      editionEntries={sourceLanguageEditions(
        source.id,
        installedByKey.get(source.id)?.repository_id,
        catalogueEntries,
      ).filter(
        (item) =>
          !privacy.hideAdult || !isAdultSource(item.entry.content_rating, item.entry.isNSFW),
      )}
      languageEditions={folded.languagesOf.get(source.id)}
      selectedEditions={folded.selectedOf.get(source.id) ?? []}
      onToggleEdition={(id) =>
        setEngineLanguages((current) =>
          toggleEngineLanguageChoice(current, engineGroupKey(source), id),
        )
      }
      onResetEditions={() =>
        setEngineLanguages((current) => clearEngineLanguageChoice(current, engineGroupKey(source)))
      }
      pinned={Boolean(pinOf(source))}
      privateReading={incognito.includes(source.id)}
      onTogglePin={() => togglePin(source)}
      onToggleIncognito={() => toggleIncognito(source)}
      canMoveUp={position > 0}
      canMoveDown={position >= 0 && position < shownPins.length - 1}
      onMovePin={(direction) => reorder(shownPins[position], direction)}
      onClose={() => setOptionsFor(null)}
    />
  );

  const section = (key: string, label: string, list: DisplaySource[], icon?: ReactNode) => (
    <section key={key} aria-label={`${label} installed sources`}>
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-foreground">
        {icon}
        {label}
        <span className="text-xs font-normal text-muted-foreground">{list.length}</span>
      </h2>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(17rem,1fr))] gap-3">
        {list.map(card)}
      </div>
    </section>
  );

  return (
    <>
      {optionsSource && optionsDialog(optionsSource, pinnedSources.indexOf(optionsSource))}
      <DiscoverFilterBar
        label="Installed source filters"
        value={filters}
        onChange={onFiltersChange}
        languages={filterLanguages}
        origins={installedOrigins}
        showHealth
        count={sources.length}
        filtered={filtered}
      />
      {loading && !sources.length ? (
        <SourceCardsSkeleton />
      ) : sourcesFailed ? (
        sourcesLoadError
      ) : !sources.length ? (
        <EmptyState
          description={
            allSources.length
              ? 'No sources match your search, filters or content preferences.'
              : `Install a source to start ${meta.verbIng.toLowerCase()}.`
          }
          action={{
            label: allSources.length ? 'Clear search and filters' : 'Browse extensions',
            onClick: () => {
              if (allSources.length) {
                onNameChange('');
                onFiltersChange(EMPTY_DISCOVER_FILTERS);
              } else onOpenExtensions();
            },
          }}
        />
      ) : (
        <div className="space-y-8">
          {pinnedSources.length > 0 &&
            section(
              'pinned',
              'Pinned',
              pinnedSources,
              <Pin size={14} aria-hidden="true" className="text-primary" />,
            )}
          {languageGroups.map((language) =>
            section(
              language,
              sourceLanguageName(language),
              unpinned.filter((source) => sectionOf(source) === language),
            ),
          )}
        </div>
      )}
    </>
  );
}

function CrossSourceSearch({ kind, query }: { kind: ContentKind; query: string }) {
  const {
    sources: apiSources,
    loading,
    error: sourcesError,
    refresh: refreshSources,
  } = useSources(kind);
  const { installed } = useInstalledExtensions();
  const { user } = useCurrentUser();
  const [privacy] = useContentPrivacy();
  const installedByKey = useMemo(() => installedExtensionsByKey(installed), [installed]);
  const allSources = useMemo(() => apiSources.map(toDisplaySource), [apiSources]);
  const visible = useMemo(
    () =>
      allSources.filter(
        (source) =>
          !privacy.hideAdult ||
          !isAdultSource(installedByKey.get(source.id)?.content_rating, source.isNSFW),
      ),
    [allSources, privacy.hideAdult, installedByKey],
  );
  const sourcesFailed = !loading && sourcesError !== null && apiSources.length === 0;

  const resultsFirst = useSetting(GLOBAL_SEARCH_RESULTS_FIRST, true) === true;
  const hideEmpty = useSetting(GLOBAL_SEARCH_HIDE_EMPTY, false) === true;
  const [selectedSourceIds, setSelectedSourceIds] = useGlobalSearchSources(kind);
  const [sourcesDialogOpen, setSourcesDialogOpen] = useState(false);
  const { sources: activeSources, isCustom: hasCustomSourceOrder } = useMemo(
    () => selectGlobalSearchSources(visible, selectedSourceIds),
    [visible, selectedSourceIds],
  );
  // Tagged with the query so a new search starts from a clean slate instead of last
  // search's counts.
  const [outcomes, setOutcomes] = useState<{
    query: string;
    bySource: Record<string, SearchOutcome>;
  }>({ query, bySource: {} });
  const onSettled = useCallback(
    (sourceId: string, outcome: SearchOutcome) =>
      setOutcomes((current) => {
        const bySource = current.query === query ? current.bySource : {};
        if (current.query === query && bySource[sourceId] === outcome) return current;
        return { query, bySource: { ...bySource, [sourceId]: outcome } };
      }),
    [query],
  );
  const currentOutcomes = outcomes.query === query ? outcomes.bySource : {};
  const ordered = orderSearchSources(activeSources, currentOutcomes, {
    resultsFirst,
    hideEmpty,
    preserveRank: hasCustomSourceOrder,
  });
  const hiddenEmpty = activeSources.length - ordered.length;

  return (
    <div className={PAGE_FRAME}>
      <PageHeader
        title={`Results for “${query}”`}
        description={
          <span className="flex flex-wrap items-center gap-3">
            <span>
              {hasCustomSourceOrder
                ? `Searching ${activeSources.length} of ${visible.length} ${KIND_META[kind].label.toLowerCase()} sources`
                : `Searching ${activeSources.length} ${KIND_META[kind].label.toLowerCase()} sources`}
            </span>
            {visible.length > 0 && (
              <button
                type="button"
                onClick={() => setSourcesDialogOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-surface/50 px-2.5 py-0.5 text-xs font-medium text-foreground transition hover:border-primary/50 hover:text-primary"
              >
                <SlidersHorizontal className="h-3 w-3" aria-hidden />
                {hasCustomSourceOrder
                  ? `Sources (${activeSources.length}/${visible.length})`
                  : 'Choose & rank sources'}
              </button>
            )}
            <Link href={`/discover?kind=${encodeURIComponent(kind)}`} className="text-primary">
              Clear search
            </Link>
          </span>
        }
      />
      <GlobalSearchSourcesDialog
        open={sourcesDialogOpen}
        onOpenChange={setSourcesDialogOpen}
        kind={kind}
        sources={visible}
        value={selectedSourceIds}
        onChange={setSelectedSourceIds}
      />
      {ordered.map((source) => (
        <SourceSearchCarousel
          key={(user?.id ?? 'anonymous') + ':' + source.id}
          source={source}
          query={query}
          onSettled={onSettled}
        />
      ))}
      {hiddenEmpty > 0 && (
        <p role="status" className="mt-8 text-sm text-muted-foreground">
          {hiddenEmpty === 1 ? '1 source' : `${hiddenEmpty} sources`} found nothing for this search.{' '}
          <Link href="/settings#extensions" className="text-primary">
            Show empty sources
          </Link>
        </p>
      )}
      {sourcesFailed ? (
        <LoadError error={sourcesError} onRetry={refreshSources}>
          Your sources didn&apos;t load.
        </LoadError>
      ) : (
        !loading && !allSources.length && <NoSourcesEmptyState />
      )}
      {!loading && allSources.length > 0 && !visible.length && (
        <p className="mt-6 text-sm text-muted-foreground">
          No sources are visible. Adjust content visibility in Settings.
        </p>
      )}
    </div>
  );
}

export function DiscoverPageClient() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();

  const urlKind = params.get('kind');
  const [kind, setKind] = useState<ContentKind>(() => (isContentKind(urlKind) ? urlKind : 'manga'));
  const [view, setView] = useState<DiscoverView>(() => parseView(params));
  const [name, setName] = useState('');
  const [filters, setFilters] = useState<DiscoverFilters>(() => readDiscoverFilters(params));
  const [extensionFilters, setExtensionFilters] = useState<DiscoverFilters>(() =>
    readDiscoverFilters(params, EXTENSION_FILTER_PREFIX),
  );

  // Sync with URL changes and remember the last used kind when no `?kind=` is given.
  useEffect(() => {
    if (isContentKind(urlKind)) {
      setKind(urlKind);
      rememberDiscoverKind(urlKind);
    } else {
      const remembered = readRememberedDiscoverKind();
      setKind(remembered);
    }
  }, [urlKind]);

  const urlView = params.get('view');
  const urlTab = params.get('tab');
  const parsedUrlView: DiscoverView =
    urlView === 'extensions' || urlTab === 'extensions' ? 'extensions' : 'browse';
  const prevUrlViewRef = useRef(parsedUrlView);
  useEffect(() => {
    if (prevUrlViewRef.current !== parsedUrlView) {
      prevUrlViewRef.current = parsedUrlView;
      setView(parsedUrlView);
    }
  }, [parsedUrlView]);

  const { sources: activeSources } = useSources(kind);
  const { entries: catalogueEntries = EMPTY_CATALOG_ENTRIES, repositories = EMPTY_REPOSITORIES } =
    useSourceCatalog();
  const suwayomi = useSuwayomiExtensions();

  const changeKind = (next: ContentKind) => {
    setKind(next);
    rememberDiscoverKind(next);
    setName('');
    setFilters(EMPTY_DISCOVER_FILTERS);
    setExtensionFilters(EMPTY_DISCOVER_FILTERS);
    const search = new URLSearchParams(params.toString());
    search.set('kind', next);
    for (const key of KIND_SCOPED_PARAMS) search.delete(key);
    if (view === 'extensions') search.set('view', 'extensions');
    else search.delete('view');
    const qs = search.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  const changeView = (next: DiscoverView) => {
    setView(next);
    const search = new URLSearchParams(params.toString());
    search.set('kind', kind);
    search.delete('tab');
    if (next === 'extensions') search.set('view', 'extensions');
    else search.delete('view');
    const qs = search.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  const keepFilters = (next: DiscoverFilters, prefix = '') => {
    const search = new URLSearchParams(window.location.search);
    search.set('kind', kind);
    writeDiscoverFilters(search, next, prefix);
    const qs = search.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };
  const changeFilters = (next: DiscoverFilters) => {
    setFilters(next);
    keepFilters(next);
  };
  const changeExtensionFilters = (next: DiscoverFilters) => {
    setExtensionFilters(next);
    keepFilters(next, EXTENSION_FILTER_PREFIX);
  };

  const suwayomiExtensions = suwayomi.list.data;
  const extensionOrigins = useMemo(
    () =>
      [
        ...repositories
          .filter((repository) => !repository.format || repository.format === 'projekt')
          .map((repository) => ({
            value: repositoryOrigin(repository.id),
            label: repositoryAuthor(repository),
          })),
        ...[
          ...new Set(
            (suwayomi.enabled ? (suwayomiExtensions ?? []) : []).map(
              (extension) => extension.repo ?? '',
            ),
          ),
        ].map((repo) => ({
          value: engineOrigin(repo),
          label: engineAuthor(repo) ?? 'Extension engine',
        })),
      ].sort((a, b) => a.label.localeCompare(b.label)),
    [repositories, suwayomi.enabled, suwayomiExtensions],
  );

  const extensionLanguages = useMemo(
    () =>
      [
        ...new Set([
          ...catalogueEntries.map((item) => sourceLanguageGroup(item.entry.lang)),
          ...(suwayomiExtensions ?? []).map((extension) => sourceLanguageGroup(extension.lang)),
        ]),
      ].sort(compareLanguageGroups),
    [catalogueEntries, suwayomiExtensions],
  );

  const sharedExtensionControls: ExtensionFilterControlProps = {
    name,
    filters: extensionFilters,
    onFiltersChange: changeExtensionFilters,
  };

  const mangaExtensionsProps: MangaExtensionCatalogProps = {
    ...sharedExtensionControls,
    languages: extensionLanguages,
    origins: extensionOrigins,
    repositoryId: originRepositoryId(extensionFilters.origin),
    engineRepository: engineOriginRepo(extensionFilters.origin),
  };

  const query = params.get('q')?.trim() ?? '';
  const crossSourceQuery = query && !params.get('source');

  const headerSearch = (
    <div className="flex w-full min-w-0 items-center gap-2 rounded-full border border-border/60 bg-background px-3 py-1.5 transition focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-ring/40 sm:w-72">
      <Search size={16} className="shrink-0 text-muted-foreground" aria-hidden />
      <input
        type="search"
        aria-label="Filter sources by name"
        placeholder="Filter sources by name…"
        value={name}
        onChange={(event) => setName(event.target.value)}
        className="min-w-0 flex-1 bg-transparent text-sm outline-none pointer-coarse:min-h-6 [&::-webkit-search-cancel-button]:appearance-none"
      />
      {name && (
        <button
          type="button"
          aria-label="Clear source search"
          onClick={() => setName('')}
          className="inline-flex shrink-0 items-center justify-center text-muted-foreground hover:text-foreground pointer-coarse:min-h-6 pointer-coarse:min-w-6"
        >
          <X size={15} />
        </button>
      )}
    </div>
  );

  if (crossSourceQuery && view === 'browse') {
    return <CrossSourceSearch kind={kind} query={query} />;
  }

  return (
    <DiscoverKindShell
      kind={kind}
      onKindChange={changeKind}
      view={view}
      onViewChange={changeView}
      sourceCount={activeSources.length}
      headerAction={headerSearch}
      description="Browse your installed sources or install extensions, one media kind at a time."
    >
      {view === 'extensions' ? (
        <ExtensionCatalog
          kind={kind}
          manga={mangaExtensionsProps}
          shared={sharedExtensionControls}
        />
      ) : (
        <InstalledSourcesBrowse
          kind={kind}
          onOpenExtensions={() => changeView('extensions')}
          name={name}
          onNameChange={setName}
          filters={filters}
          onFiltersChange={changeFilters}
        />
      )}
    </DiscoverKindShell>
  );
}
