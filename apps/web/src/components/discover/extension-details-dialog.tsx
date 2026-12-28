'use client';

import Link from 'next/link';
import type {
  ContentKind,
  ExtensionLifecycleStatus,
  ExtensionSubSourceInfo,
} from '@projekt-manga/types';
import {
  ArrowRightLeft,
  ArrowUpCircle,
  Download,
  ExternalLink,
  Layers,
  Trash2,
} from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ExtensionAvatar, type ExtensionBadge } from '@/components/media';
import { sourceLanguageName } from '@/lib/source-language';
import { sourceBrowseHref } from '@/components/manga-detail/manga-info';
import { cn } from '@/lib/utils';

export interface ExtensionDetailsModel {
  kind: ContentKind;
  name: string;
  packageId: string;
  iconUrl?: string | null;
  iconCacheKey?: string;
  lang: string;
  nsfw: boolean;
  status: ExtensionLifecycleStatus;
  installed: boolean;
  hasUpdate: boolean;
  installedVersion?: string | null;
  availableVersion?: string | null;
  repoOffline?: boolean;
  repositoryLabel?: string | null;
  repositoryUrl?: string | null;
  installedRepoUrl?: string | null;
  duplicateRepos?: string[];
  description?: string | null;
  sources: ExtensionSubSourceInfo[];
  badges: ExtensionBadge[];
  affectedTitles: string[];
  busy?: boolean;
  disableInstall?: boolean;
  onInstall?: () => void;
  onUpdate?: () => void;
  onRemove?: () => void;
}

const BADGE_CLASSES: Record<NonNullable<ExtensionBadge['tone']>, string> = {
  primary: 'bg-primary/15 text-primary',
  destructive: 'bg-destructive/15 text-destructive',
  amber: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  muted: 'border border-border/60 text-muted-foreground',
};

/** Inspects an extension's package metadata, trust state, bundled sources, and library impact. */
export function ExtensionDetailsDialog({
  details,
  onClose,
}: {
  details: ExtensionDetailsModel | null;
  onClose: () => void;
}) {
  if (!details) return null;

  const migrateHref = details.kind === 'manga' ? '/migrate' : `/migrate?kind=${details.kind}`;
  const libraryCount = details.affectedTitles.length;
  const statusSummary =
    details.status === 'orphaned'
      ? "No active repository currently lists this extension. It won't receive updates until its repository is restored or you migrate its titles."
      : details.status === 'obsolete'
        ? 'This extension has been marked obsolete by its repository and should be replaced or removed.'
        : details.status === 'incompatible'
          ? 'This extension requires a different runtime API version than the currently installed engine.'
          : details.repoOffline
            ? 'At least one repository failed to refresh. Availability will update automatically once it is reachable.'
            : null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <div className="flex items-start gap-3">
            <ExtensionAvatar
              name={details.name}
              iconUrl={details.iconUrl}
              cacheKey={details.iconCacheKey}
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <DialogTitle className="truncate text-base">{details.name}</DialogTitle>
                {details.nsfw && (
                  <span className="rounded-md bg-destructive/15 px-1.5 py-0.5 text-[10px] font-semibold text-destructive">
                    18+
                  </span>
                )}
              </div>
              <DialogDescription className="mt-0.5 truncate font-mono text-xs">
                {details.packageId}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {details.badges.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {details.badges.map((badge, index) => (
              <span
                key={`${badge.label}-${index}`}
                title={badge.title}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium',
                  BADGE_CLASSES[badge.tone ?? 'muted'],
                )}
              >
                {badge.label}
              </span>
            ))}
          </div>
        )}

        {statusSummary && (
          <div
            role="status"
            className={cn(
              'rounded-lg border px-3 py-2 text-xs',
              details.status === 'orphaned' ||
                details.status === 'obsolete' ||
                details.status === 'incompatible'
                ? 'border-destructive/35 bg-destructive/10 text-destructive'
                : 'border-border/60 bg-muted/40 text-muted-foreground',
            )}
          >
            {statusSummary}
          </div>
        )}

        {details.description && (
          <p className="text-xs leading-relaxed text-muted-foreground">{details.description}</p>
        )}

        <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 rounded-xl border border-border/55 bg-muted/30 p-3 text-xs">
          <div>
            <dt className="text-muted-foreground">Language</dt>
            <dd className="mt-0.5 font-medium text-foreground">
              {sourceLanguageName(details.lang)}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Version</dt>
            <dd className="mt-0.5 font-mono font-medium text-foreground tabular-nums">
              {details.installedVersion ? `v${details.installedVersion.replace(/^v/i, '')}` : '—'}
              {details.hasUpdate &&
                details.availableVersion &&
                details.availableVersion !== details.installedVersion && (
                  <span className="text-amber-600 dark:text-amber-400">
                    {' '}
                    → v{details.availableVersion.replace(/^v/i, '')}
                  </span>
                )}
              {!details.installedVersion && details.availableVersion && (
                <span>v{details.availableVersion.replace(/^v/i, '')}</span>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Library titles</dt>
            <dd className="mt-0.5 font-medium text-foreground">
              {libraryCount === 0
                ? 'None'
                : `${libraryCount} ${libraryCount === 1 ? 'title' : 'titles'}`}
            </dd>
          </div>
          {(details.repositoryLabel || details.repositoryUrl || details.installedRepoUrl) && (
            <div className="col-span-2">
              <dt className="text-muted-foreground">Repository</dt>
              <dd className="mt-0.5 break-all font-medium text-foreground">
                {details.repositoryLabel || details.repositoryUrl || details.installedRepoUrl}
              </dd>
              {details.installedRepoUrl &&
                details.repositoryUrl &&
                details.installedRepoUrl !== details.repositoryUrl && (
                  <p className="mt-0.5 break-all text-[11px] text-muted-foreground">
                    Originally installed from {details.installedRepoUrl}
                  </p>
                )}
            </div>
          )}
          {details.duplicateRepos && details.duplicateRepos.length > 0 && (
            <div className="col-span-2">
              <dt className="text-muted-foreground">Also published by</dt>
              <dd className="mt-0.5 space-y-0.5 break-all text-[11px] text-muted-foreground">
                {details.duplicateRepos.map((repo) => (
                  <div key={repo}>{repo}</div>
                ))}
              </dd>
            </div>
          )}
        </dl>

        {details.sources.length > 0 && (
          <div className="space-y-2">
            <h4 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <Layers className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
              Included sources ({details.sources.length})
            </h4>
            <ul className="max-h-40 space-y-1.5 overflow-y-auto rounded-xl border border-border/55 bg-background/60 p-2">
              {details.sources.map((src) => (
                <li
                  key={src.id}
                  className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-accent/50"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">{src.name}</span>
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {sourceLanguageName(src.lang)}
                      </span>
                      {src.is_nsfw && (
                        <span className="shrink-0 rounded bg-destructive/15 px-1 py-0.5 text-[10px] font-semibold text-destructive">
                          18+
                        </span>
                      )}
                    </div>
                    {src.base_url && (
                      <p className="truncate text-[11px] text-muted-foreground">{src.base_url}</p>
                    )}
                  </div>
                  {details.installed && (
                    <Link
                      href={sourceBrowseHref(src.id, details.kind)}
                      onClick={onClose}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border/60 px-2 py-1 text-[11px] font-medium text-foreground transition hover:border-primary/50 hover:text-primary"
                    >
                      Browse
                      <ExternalLink className="h-3 w-3" aria-hidden />
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        <DialogFooter className="flex-wrap gap-2 sm:justify-between">
          <div>
            {libraryCount > 0 && (
              <Link
                href={migrateHref}
                onClick={onClose}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/10 px-3 text-xs font-medium text-primary transition hover:bg-primary/20"
              >
                <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden />
                Migrate {libraryCount} {libraryCount === 1 ? 'title' : 'titles'}
              </Link>
            )}
          </div>
          <div className="flex items-center gap-2">
            {!details.installed && details.onInstall && (
              <button
                type="button"
                disabled={details.busy || details.disableInstall}
                onClick={() => {
                  const run = details.onInstall!;
                  onClose();
                  run();
                }}
                className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-3.5 text-xs font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" aria-hidden />
                Install
              </button>
            )}
            {details.installed && details.hasUpdate && details.onUpdate && (
              <button
                type="button"
                disabled={details.busy}
                onClick={() => {
                  const run = details.onUpdate!;
                  onClose();
                  run();
                }}
                className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-amber-500/15 px-3.5 text-xs font-medium text-amber-700 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-50 dark:text-amber-400"
              >
                <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden />
                Update
              </button>
            )}
            {details.installed && details.onRemove && (
              <button
                type="button"
                disabled={details.busy}
                onClick={() => {
                  const run = details.onRemove!;
                  onClose();
                  run();
                }}
                className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 text-xs font-medium text-destructive transition hover:bg-destructive/20 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden />
                Remove
              </button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
