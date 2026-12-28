'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Check, Loader2, Trash2 } from 'lucide-react';
import { CachedSourceIcon } from '@/components/discover/cached-source-icon';
import { isProxyPlaceholder } from '@/lib/source-url';
import { cn } from '@/lib/utils';

export type ExtensionBadge = {
  label: string;
  tone?: 'primary' | 'destructive' | 'amber' | 'muted';
  icon?: ReactNode;
  title?: string;
  dot?: boolean;
};

export type ExtensionPrimaryAction = {
  label: string;
  ariaLabel?: string;
  onClick?: () => void;
  href?: string;
  disabled?: boolean;
  busy?: boolean;
  tone?: 'primary' | 'amber' | 'secondary';
  icon?: ReactNode;
};

export type ExtensionSecondaryAction = {
  label?: string;
  ariaLabel: string;
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
  tone?: 'destructive' | 'muted';
  icon?: ReactNode;
};

const BADGE_CLASSES: Record<NonNullable<ExtensionBadge['tone']>, string> = {
  primary: 'bg-primary/15 text-primary',
  destructive: 'bg-destructive/15 text-destructive',
  amber: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  muted: 'border border-border/60 text-muted-foreground',
};

const PRIMARY_ACTION_CLASSES: Record<NonNullable<ExtensionPrimaryAction['tone']>, string> = {
  primary: 'bg-primary text-primary-foreground hover:opacity-90',
  amber: 'bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 dark:text-amber-400',
  secondary: 'border border-border/60 bg-background text-foreground hover:bg-accent',
};

/** Extension / source icon with proxied image and clean letter fallback. */
export function ExtensionAvatar({
  name,
  iconUrl,
  cacheKey,
  accent,
}: {
  name: string;
  iconUrl?: string | null;
  /** When set, persists a local cached copy via `CachedSourceIcon`. */
  cacheKey?: string;
  /** Optional accent colour for the letter fallback tile. */
  accent?: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const failed = Boolean(iconUrl && failedUrl === iconUrl);
  const initials = (accent ? name.slice(0, 2).toUpperCase() : name.charAt(0).toUpperCase()) || '?';

  const fallback = (
    <span
      aria-hidden
      className={cn(
        'grid h-11 w-11 shrink-0 place-items-center rounded-lg text-sm font-semibold ring-1 ring-border/45',
        accent ? 'text-white' : 'bg-muted/75 text-muted-foreground',
      )}
      style={accent ? { background: `color-mix(in oklch, ${accent} 62%, black)` } : undefined}
    >
      {initials}
    </span>
  );

  if (cacheKey) {
    return (
      <CachedSourceIcon
        cacheKey={cacheKey}
        url={iconUrl ?? null}
        size={44}
        className="h-11 w-11 shrink-0 rounded-lg bg-muted/45 object-contain p-0.5 ring-1 ring-border/40"
        fallback={fallback}
      />
    );
  }

  if (!iconUrl || failed) return fallback;

  return (
    // eslint-disable-next-line @next/next/no-img-element -- proxied third-party extension icon
    <img
      src={iconUrl}
      alt=""
      aria-hidden
      loading="lazy"
      onError={() => setFailedUrl(iconUrl)}
      onLoad={(event) => {
        if (isProxyPlaceholder(event.currentTarget)) setFailedUrl(iconUrl);
      }}
      className="h-11 w-11 shrink-0 rounded-lg bg-muted/45 object-contain p-0.5 ring-1 ring-border/40"
    />
  );
}

/**
 * Shared extension / source card used across native sandbox and engine extensions as well
 * as installed sources.
 *
 * Uses a 3-zone vertical hierarchy so the author/publisher always has its own dedicated,
 * unobstructed line right beneath the title instead of getting truncated behind language,
 * version, and action buttons.
 */
export function ExtensionCard({
  name,
  iconUrl,
  iconCacheKey,
  accent,
  lang,
  version,
  repository,
  metaLine,
  nsfw = false,
  badges = [],
  note,
  primaryAction,
  secondaryAction,
  headerActions,
  footer,
  onInspect,
  as = 'li',
  headingLevel = 'h3',
  className,
}: {
  name: string;
  iconUrl?: string | null;
  iconCacheKey?: string;
  accent?: string;
  /** Formatted language display name (e.g. "English"). */
  lang?: string | null;
  /** Version string without leading "v" (e.g. "1.4.0" or "1.4.0 → 1.4.2"), or null if unavailable. */
  version?: string | null;
  /** Repository / author display name. */
  repository?: string | null;
  /** Optional custom metadata line replacing the structured author / language / version chips. */
  metaLine?: ReactNode;
  nsfw?: boolean;
  badges?: ExtensionBadge[];
  note?: ReactNode;
  primaryAction?: ExtensionPrimaryAction;
  secondaryAction?: ExtensionSecondaryAction;
  headerActions?: ReactNode;
  footer?: ReactNode;
  /** Optional click handler on the identity header to open the Extension Details dialog. */
  onInspect?: () => void;
  as?: 'li' | 'article' | 'div';
  headingLevel?: 'h3' | 'h4' | 'h5';
  className?: string;
}) {
  const Container = as;
  const Heading = headingLevel;
  const hasMetadataChips = Boolean(lang || version || badges.length > 0);
  const hasCatalogFooter = !footer && Boolean(primaryAction || secondaryAction);

  return (
    <Container
      className={cn(
        'group flex flex-col rounded-xl border border-border/55 bg-card/55 p-3.5 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors hover:border-border hover:bg-card/85',
        className,
      )}
    >
      {/* Zone 1: Identity — Icon, Title, dedicated Author/Repository line, and compact header actions */}
      <div className="flex items-start gap-3">
        {onInspect ? (
          <button
            type="button"
            onClick={onInspect}
            aria-label={`Inspect ${name}`}
            className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 rounded-lg text-left transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ExtensionAvatar
              name={name}
              iconUrl={iconUrl}
              cacheKey={iconCacheKey}
              accent={accent}
            />
            <div className="min-w-0 flex-1 pt-0.5">
              <div className="flex items-center gap-1.5">
                <Heading
                  title={name}
                  className="truncate text-[15px] font-semibold leading-snug tracking-tight text-foreground group-hover:text-primary"
                >
                  {name}
                </Heading>
                {nsfw && (
                  <span className="shrink-0 rounded-md bg-destructive/15 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-destructive">
                    18+
                  </span>
                )}
              </div>
              {repository ? (
                <p
                  title={repository}
                  className="mt-0.5 truncate text-xs font-medium text-muted-foreground"
                >
                  {repository}
                </p>
              ) : metaLine ? (
                <p className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">
                  {metaLine}
                </p>
              ) : null}
            </div>
          </button>
        ) : (
          <>
            <ExtensionAvatar
              name={name}
              iconUrl={iconUrl}
              cacheKey={iconCacheKey}
              accent={accent}
            />
            <div className="min-w-0 flex-1 pt-0.5">
              <div className="flex items-center gap-1.5">
                <Heading
                  title={name}
                  className="truncate text-[15px] font-semibold leading-snug tracking-tight text-foreground"
                >
                  {name}
                </Heading>
                {nsfw && (
                  <span className="shrink-0 rounded-md bg-destructive/15 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-destructive">
                    18+
                  </span>
                )}
              </div>
              {repository ? (
                <p
                  title={repository}
                  className="mt-0.5 truncate text-xs font-medium text-muted-foreground"
                >
                  {repository}
                </p>
              ) : metaLine ? (
                <p className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">
                  {metaLine}
                </p>
              ) : null}
            </div>
          </>
        )}
        {headerActions && <div className="flex shrink-0 items-center gap-0.5">{headerActions}</div>}
      </div>

      {/* Zone 2: Full-width metadata & status strip (language, version, status badges, notes) */}
      {(hasMetadataChips || note) && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {lang && (
            <span className="inline-flex items-center rounded-md bg-muted/75 px-2 py-0.5 text-[11px] font-medium leading-tight text-muted-foreground">
              {lang}
            </span>
          )}
          {version && (
            <span className="inline-flex items-center rounded-md border border-border/55 bg-background/60 px-1.5 py-0.5 font-mono text-[11px] leading-tight tabular-nums text-muted-foreground">
              {version.startsWith('v') || version.startsWith('V') ? version : `v${version}`}
            </span>
          )}
          {badges.map((badge, index) => (
            <span
              key={`${badge.label}-${index}`}
              title={badge.title}
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium leading-tight',
                BADGE_CLASSES[badge.tone ?? 'muted'],
              )}
            >
              {badge.dot && (
                <span
                  aria-hidden
                  className={cn(
                    'size-1.5 rounded-full',
                    badge.tone === 'destructive'
                      ? 'bg-destructive'
                      : badge.tone === 'amber'
                        ? 'bg-amber-500'
                        : 'bg-primary',
                  )}
                />
              )}
              {badge.icon}
              {badge.label}
            </span>
          ))}
          {note && <div className="mt-1 w-full text-xs text-muted-foreground">{note}</div>}
        </div>
      )}

      {/* Zone 3: Full-width action footer */}
      {footer && (
        <div className="mt-auto pt-3">
          <div className="flex items-center gap-2 border-t border-border/40 pt-2.5">{footer}</div>
        </div>
      )}
      {hasCatalogFooter && (
        <div className="mt-auto pt-3">
          <div className="flex items-center justify-between gap-2 border-t border-border/40 pt-2.5">
            {primaryAction ? (
              primaryAction.href ? (
                <Link
                  href={primaryAction.href}
                  aria-label={primaryAction.ariaLabel ?? primaryAction.label}
                  className={cn(
                    'inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-medium transition',
                    PRIMARY_ACTION_CLASSES[primaryAction.tone ?? 'primary'],
                  )}
                >
                  {primaryAction.icon}
                  {primaryAction.label}
                </Link>
              ) : (
                <button
                  type="button"
                  disabled={primaryAction.disabled || primaryAction.busy}
                  onClick={primaryAction.onClick}
                  aria-label={primaryAction.ariaLabel ?? primaryAction.label}
                  className={cn(
                    'inline-flex h-8 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50',
                    PRIMARY_ACTION_CLASSES[primaryAction.tone ?? 'primary'],
                  )}
                >
                  {primaryAction.busy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                  ) : (
                    primaryAction.icon
                  )}
                  {primaryAction.label}
                </button>
              )
            ) : (
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                <Check className="h-3.5 w-3.5" aria-hidden />
                Installed
              </span>
            )}
            {secondaryAction && (
              <button
                type="button"
                disabled={secondaryAction.disabled || secondaryAction.busy}
                onClick={secondaryAction.onClick}
                aria-label={secondaryAction.ariaLabel}
                className={cn(
                  'inline-flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-border/55 px-2.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50',
                  secondaryAction.tone === 'destructive'
                    ? 'text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                {secondaryAction.busy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                ) : (
                  (secondaryAction.icon ?? <Trash2 className="h-3.5 w-3.5" aria-hidden />)
                )}
                {secondaryAction.label ??
                  (secondaryAction.tone === 'destructive' && !primaryAction ? 'Remove' : null)}
              </button>
            )}
          </div>
        </div>
      )}
    </Container>
  );
}
