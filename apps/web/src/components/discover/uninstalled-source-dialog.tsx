'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import {
  buildImageProxyUrl,
  changeSuwayomiExtension,
  getAnimeExtensions,
  getSuwayomiExtensions,
  installAnimeExtension,
  listExtensionRepositories,
  type AvailableAnimeExtension,
  type ExtensionRepositoryWithListing,
  type SuwayomiExtension,
} from '@projekt-manga/api-client';
import type { ContentKind } from '@projekt-manga/types';
import type { ExtensionListingEntry } from '@projekt-manga/schemas';
import { Download, ExternalLink, Loader2, PackageOpen, Settings } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useUnsignedInstallConfirm } from '@/hooks/use-unsigned-install-confirm';
import { toast } from '@/hooks/use-toast';
import { engineAuthor } from '@/lib/engine-extensions';
import { withUnsignedConsent } from '@/lib/extension-install-consent';
import { unsignedBatchAuthorKey } from '@/lib/extension-status';
import { extensionActions } from '@/lib/extensions-store';
import { invalidateSourceDependentQueries, queryClient, queryKeys } from '@/lib/query-client';
import { reportError } from '@/lib/report-error';
import { repositoryAuthor } from '@/lib/repository-url';
import { sourceLanguageName } from '@/lib/source-language';

const SUWAYOMI_EXTENSIONS_KEY = ['suwayomi', 'extensions'] as const;

export type ResolvedUninstalledExtension =
  | {
      provider: 'anime';
      sourceName: string;
      extensionName: string;
      pkg: string;
      version: string;
      lang: string;
      nsfw: boolean;
      iconUrl: string | null;
      repositoryId: string;
      repositoryLabel: string;
      item: AvailableAnimeExtension;
    }
  | {
      provider: 'suwayomi';
      sourceName: string;
      extensionName: string;
      pkg: string;
      version: string;
      lang: string;
      nsfw: boolean;
      iconUrl: string | null;
      repositoryLabel: string;
      item: SuwayomiExtension;
    }
  | {
      provider: 'js';
      sourceName: string;
      extensionName: string;
      pkg: string;
      version: string;
      lang: string;
      nsfw: boolean;
      iconUrl: string | null;
      repositoryId: string;
      repositoryLabel: string;
      entry: ExtensionListingEntry;
    };

function matchesSubSourceId(rawId: string | undefined, sourceId: string, prefix: string): boolean {
  if (!rawId) return false;
  if (rawId === sourceId) return true;
  return `${prefix}${rawId}` === sourceId;
}

function resolveAnimeExtension(
  available: readonly AvailableAnimeExtension[],
  sourceId: string,
): ResolvedUninstalledExtension | null {
  for (const item of available) {
    const matchedSub = (item.sources ?? []).find((s) =>
      matchesSubSourceId(s.id, sourceId, 'aniyomi-'),
    );
    if (!matchedSub) continue;
    const repoUrl = item.repository_url ?? item.installed_repo ?? '';
    const repositoryLabel =
      (repoUrl ? engineAuthor(repoUrl) : null) ??
      (item.repository_name ? repositoryAuthor({ url: '', name: item.repository_name }) : null) ??
      'Configured Aniyomi repository';
    return {
      provider: 'anime',
      sourceName: matchedSub.name || item.name,
      extensionName: item.name,
      pkg: item.pkg,
      version: item.available_version ?? item.version,
      lang: matchedSub.lang || item.lang,
      nsfw: item.nsfw,
      iconUrl: item.icon_url || null,
      repositoryId: item.repository_id,
      repositoryLabel,
      item,
    };
  }
  return null;
}

function resolveSuwayomiExtension(
  available: readonly SuwayomiExtension[],
  sourceId: string,
): ResolvedUninstalledExtension | null {
  for (const item of available) {
    const matchedSub = (item.sources ?? []).find((s) =>
      matchesSubSourceId(s.id, sourceId, 'suwayomi-'),
    );
    if (!matchedSub) continue;
    const repositoryLabel =
      engineAuthor(item.repo ?? item.installed_repo) ?? 'Configured extension repository';
    return {
      provider: 'suwayomi',
      sourceName: matchedSub.name || item.name,
      extensionName: item.name,
      pkg: item.pkg_name,
      version: item.available_version ?? item.version,
      lang: matchedSub.lang || item.lang,
      nsfw: item.is_nsfw,
      iconUrl: item.icon_url ?? null,
      repositoryLabel,
      item,
    };
  }
  return null;
}

function resolveJsExtension(
  repositories: readonly ExtensionRepositoryWithListing[],
  sourceId: string,
): ResolvedUninstalledExtension | null {
  for (const repo of repositories) {
    const entry = repo.sources.find(
      (s) => s.source_key === sourceId || `${repo.id}:${s.source_key}` === sourceId,
    );
    if (!entry) continue;
    return {
      provider: 'js',
      sourceName: entry.name,
      extensionName: entry.name,
      pkg: entry.source_key,
      version: entry.version,
      lang: entry.lang,
      nsfw: entry.content_rating === 'nsfw',
      iconUrl: entry.icon_url ?? null,
      repositoryId: repo.id,
      repositoryLabel: repositoryAuthor(repo),
      entry,
    };
  }
  return null;
}

function isAniyomiSourceId(sourceId: string): boolean {
  return /^aniyomi-/i.test(sourceId);
}

function isSuwayomiSourceId(sourceId: string): boolean {
  return /^suwayomi-/i.test(sourceId);
}

export function useUninstalledSourceLookup(
  sourceId: string | null | undefined,
  kind: ContentKind,
  enabled: boolean,
) {
  const id = sourceId?.trim() ?? '';
  const checkAnime = enabled && Boolean(id) && (isAniyomiSourceId(id) || kind === 'anime');
  const checkSuwayomi =
    enabled &&
    Boolean(id) &&
    !isAniyomiSourceId(id) &&
    (isSuwayomiSourceId(id) || kind === 'manga');
  const checkJs = enabled && Boolean(id) && !isAniyomiSourceId(id) && !isSuwayomiSourceId(id);

  const animeQuery = useQuery(
    {
      queryKey: queryKeys.animeExtensions,
      queryFn: ({ signal }) => getAnimeExtensions(signal),
      enabled: checkAnime,
      staleTime: 5 * 60_000,
      retry: false,
    },
    queryClient,
  );

  const suwayomiQuery = useQuery(
    {
      queryKey: SUWAYOMI_EXTENSIONS_KEY,
      queryFn: ({ signal }) => getSuwayomiExtensions(false, signal),
      enabled: checkSuwayomi,
      staleTime: 5 * 60_000,
      retry: false,
    },
    queryClient,
  );

  const jsCatalogQuery = useQuery(
    {
      queryKey: queryKeys.extensionRepositories,
      queryFn: ({ signal }) => listExtensionRepositories(signal),
      enabled: checkJs,
      staleTime: 5 * 60_000,
      retry: false,
    },
    queryClient,
  );

  const match = useMemo<ResolvedUninstalledExtension | null>(() => {
    if (!id || !enabled) return null;
    if (checkAnime && animeQuery.data?.available) {
      const found = resolveAnimeExtension(animeQuery.data.available, id);
      if (found) return found;
    }
    if (checkSuwayomi && suwayomiQuery.data) {
      const found = resolveSuwayomiExtension(suwayomiQuery.data, id);
      if (found) return found;
    }
    if (checkJs && jsCatalogQuery.data?.length) {
      const found = resolveJsExtension(jsCatalogQuery.data, id);
      if (found) return found;
    }
    return null;
  }, [
    id,
    enabled,
    checkAnime,
    animeQuery.data,
    checkSuwayomi,
    suwayomiQuery.data,
    checkJs,
    jsCatalogQuery.data,
  ]);

  const loading =
    (checkAnime && animeQuery.isPending) ||
    (checkSuwayomi && suwayomiQuery.isPending) ||
    (checkJs && jsCatalogQuery.isPending);

  return { match, loading };
}

function providerTypeLabel(
  sourceId: string,
  match: ResolvedUninstalledExtension | null,
  kind: ContentKind,
): string {
  if (match?.provider === 'anime' || isAniyomiSourceId(sourceId)) return 'Aniyomi extension';
  if (match?.provider === 'suwayomi' || isSuwayomiSourceId(sourceId)) return 'APK extension';
  return kind === 'anime' ? 'Anime extension' : 'Extension source';
}

export function UninstalledSourceDialog({
  open,
  onOpenChange,
  sourceId,
  kind,
  onInstalled,
  onBrowseOther,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sourceId: string;
  kind: ContentKind;
  onInstalled?: () => void;
  /** Shown on browse pages so the user can explicitly choose to browse installed sources instead. */
  onBrowseOther?: () => void;
}) {
  const { match, loading } = useUninstalledSourceLookup(sourceId, kind, open);
  const { confirmUnsigned, dialog: unsignedDialog } = useUnsignedInstallConfirm();
  const [installing, setInstalling] = useState(false);

  const extensionsTabHref = `/discover?kind=${encodeURIComponent(kind)}&tab=extensions`;

  const handleInstall = async () => {
    if (!match || installing) return;
    setInstalling(true);
    let declinedUnsigned = false;
    const repoIdentifier =
      match.provider === 'suwayomi'
        ? (match.item.repo ?? match.item.installed_repo)
        : match.repositoryId;
    const authorKey = unsignedBatchAuthorKey(match.repositoryLabel, repoIdentifier);
    const askUnsigned = async (kind: 'apk' | 'extension') => {
      const ok = await confirmUnsigned({
        name: match.extensionName,
        kind,
        author: match.repositoryLabel,
        authorKey,
      });
      if (!ok) declinedUnsigned = true;
      return ok;
    };
    try {
      if (match.provider === 'anime') {
        await withUnsignedConsent(
          (ack) =>
            ack
              ? installAnimeExtension(match.repositoryId, match.pkg, true)
              : installAnimeExtension(match.repositoryId, match.pkg),
          () => askUnsigned('apk'),
        );
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: queryKeys.animeExtensions }),
          invalidateSourceDependentQueries(),
        ]);
      } else if (match.provider === 'suwayomi') {
        await withUnsignedConsent(
          (ack) => changeSuwayomiExtension(match.pkg, 'install', ack),
          () => askUnsigned('apk'),
        );
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: SUWAYOMI_EXTENSIONS_KEY }),
          invalidateSourceDependentQueries(),
        ]);
      } else {
        await extensionActions.install(match.repositoryId, match.pkg, () =>
          askUnsigned('extension'),
        );
      }

      toast({ title: `${match.extensionName} installed` });
      onOpenChange(false);
      onInstalled?.();
    } catch (error) {
      if (declinedUnsigned) return;
      reportError(error, `Couldn't install ${match.extensionName}.`);
    } finally {
      setInstalling(false);
    }
  };

  const iconSrc = match?.iconUrl ? buildImageProxyUrl(match.iconUrl) : null;
  const typeLabel = providerTypeLabel(sourceId, match, kind);

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => (!installing ? onOpenChange(next) : undefined)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {match ? `Install ${match.extensionName}?` : 'Source not installed'}
            </DialogTitle>
            <DialogDescription>
              {loading
                ? 'Checking your configured extension repositories…'
                : match
                  ? `This title belongs to ${match.sourceName}, provided by ${match.extensionName} in ${match.repositoryLabel}.`
                  : `This ${typeLabel.toLowerCase()} is not currently installed.`}
            </DialogDescription>
          </DialogHeader>

          {loading ? (
            <div className="flex items-center gap-2.5 rounded-xl border border-border/60 bg-background/50 p-4 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin text-primary" aria-hidden="true" />
              Looking up source details and repository origin…
            </div>
          ) : match ? (
            <div className="space-y-3 rounded-xl border border-border/60 bg-background/50 p-4">
              <div className="flex items-center gap-3">
                <div className="grid h-11 w-11 shrink-0 place-items-center overflow-hidden rounded-xl border border-border/60 bg-muted/60">
                  {iconSrc ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={iconSrc} alt="" className="h-full w-full object-cover" />
                  ) : (
                    <PackageOpen className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold text-foreground">
                    {match.extensionName}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                    <span>{sourceLanguageName(match.lang)}</span>
                    {match.version && <span>· v{match.version}</span>}
                    {match.nsfw && <span className="text-destructive">· 18+</span>}
                  </div>
                </div>
              </div>

              <dl className="space-y-1.5 border-t border-border/45 pt-3 text-xs">
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-muted-foreground">Repository</dt>
                  <dd className="truncate font-medium text-foreground">{match.repositoryLabel}</dd>
                </div>
                {match.sourceName !== match.extensionName && (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-muted-foreground">Source</dt>
                    <dd className="truncate font-medium text-foreground">{match.sourceName}</dd>
                  </div>
                )}
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-muted-foreground">Type</dt>
                  <dd className="truncate text-foreground">{typeLabel}</dd>
                </div>
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-muted-foreground">Package</dt>
                  <dd className="truncate font-mono text-[11px] text-muted-foreground">
                    {match.pkg}
                  </dd>
                </div>
              </dl>
            </div>
          ) : (
            <div className="space-y-2.5 rounded-xl border border-border/60 bg-background/50 p-4 text-xs text-muted-foreground">
              <p className="leading-relaxed">
                Couldn&apos;t find a matching extension for{' '}
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {sourceId}
                </code>{' '}
                in your currently configured repositories.
              </p>
              <p className="leading-relaxed">
                Add the repository that provides this {typeLabel.toLowerCase()} in{' '}
                <strong className="font-medium text-foreground">Settings › Extensions</strong>, or
                open the Extensions tab to install it.
              </p>
            </div>
          )}

          <DialogFooter className="gap-2 sm:gap-2">
            {onBrowseOther && (
              <button
                type="button"
                disabled={installing}
                onClick={() => {
                  onOpenChange(false);
                  onBrowseOther();
                }}
                className="rounded-lg border border-border/60 px-3.5 py-2 text-xs font-medium text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                Browse installed sources
              </button>
            )}
            <button
              type="button"
              disabled={installing}
              onClick={() => onOpenChange(false)}
              className="rounded-lg border border-border/60 px-3.5 py-2 text-xs font-medium text-foreground transition hover:bg-accent disabled:opacity-50"
            >
              {match ? 'Not now' : 'Close'}
            </button>
            {match ? (
              <button
                type="button"
                disabled={installing}
                onClick={() => void handleInstall()}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground transition hover:bg-primary/90 disabled:opacity-60"
              >
                {installing ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    Installing…
                  </>
                ) : (
                  <>
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Install extension
                  </>
                )}
              </button>
            ) : (
              !loading && (
                <>
                  <Link
                    href={extensionsTabHref}
                    onClick={() => onOpenChange(false)}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-border/60 px-3.5 py-2 text-xs font-medium text-foreground transition hover:bg-accent"
                  >
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                    Extensions
                  </Link>
                  <Link
                    href="/settings#extensions"
                    onClick={() => onOpenChange(false)}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-xs font-semibold text-primary-foreground transition hover:bg-primary/90"
                  >
                    <Settings className="h-3.5 w-3.5" aria-hidden="true" />
                    Manage repos
                  </Link>
                </>
              )
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {unsignedDialog}
    </>
  );
}
