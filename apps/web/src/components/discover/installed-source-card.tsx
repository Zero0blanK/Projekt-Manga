'use client';
import Link from 'next/link';
import type { InstalledExtension } from '@projekt-manga/api-client';
import type { ContentKind } from '@projekt-manga/types';
import { sourceKindOf } from '@/lib/content-kinds';
import type { DisplaySource } from '@/lib/manga-data';
import { Clock, TrendingUp, MoreVertical, Pin, PinOff, ExternalLink, EyeOff } from 'lucide-react';
import { useSourceFilters, useSourceCapabilities } from '@/lib/library-store';
import {
  parseDisplayLanguageList,
  sourceLanguageFilter,
  useSourceDisplayLanguage,
} from '@/lib/source-display-language';
import { sourceIconOf, sourceRatingOf, sourceWebsiteOf } from '@/lib/source-facts';
import { sourceLanguageName as languageName } from '@/lib/source-language';
import { useSourceHealthStatus } from '@/lib/source-health-status';
import { ExtensionCard, type ExtensionBadge } from '@/components/media';

export function InstalledSourceCard({
  source,
  kind,
  record,
  listingIconUrl,
  author,
  languageEditions,
  selectedEditions = [],
  pinned,
  privateReading,
  onTogglePin,
  onOpenOptions,
}: {
  source: DisplaySource;
  kind?: ContentKind;
  record?: InstalledExtension;
  /** The icon its repository lists now, for a source installed before it had one. */
  listingIconUrl?: string | null;
  /** Who published it (its repository's author), when known. */
  author?: string | null;
  /** Every language of this engine extension, when it has several: the card shows one. */
  languageEditions?: DisplaySource[];
  /** Explicitly chosen edition ids for a multilingual engine extension (empty = Multilingual). */
  selectedEditions?: string[];
  pinned: boolean;
  privateReading: boolean;
  onTogglePin: () => void;
  /** Opens its details and switches (SourceOptionsDialog). */
  onOpenOptions: () => void;
}) {
  const { capabilities, loading: capabilitiesLoading } = useSourceCapabilities(source.id);
  const health = useSourceHealthStatus(source.id);
  const [displayLanguage] = useSourceDisplayLanguage(source.id);
  const { filters } = useSourceFilters(capabilities?.languageFilter ? source.id : null);
  const nativeLanguage = sourceLanguageFilter(filters);
  const hasLanguageFilter = capabilities?.languageFilter && nativeLanguage;
  const languages =
    nativeLanguage?.options?.filter((option) => option.value !== 'all') ??
    (source.lang !== 'all' ? [{ value: source.lang, label: languageName(source.lang) }] : []);
  const rating = sourceRatingOf(source, record);
  const website = sourceWebsiteOf(source, record);
  const resolvedKind = kind ?? sourceKindOf(source);
  const providerFallback =
    source.provider === 'anime-engine'
      ? 'Anime repository'
      : source.provider === 'suwayomi'
        ? 'Manga repository'
        : source.provider === 'torrent'
          ? 'Torrent'
          : null;
  const attribution = author || providerFallback;
  const selectedFilterLanguages = parseDisplayLanguageList(displayLanguage);
  const formatMultiLangLabel = (labels: string[], fallback: string) => {
    if (labels.length === 0) return fallback;
    if (labels.length <= 2) return labels.join(', ');
    return `${labels.slice(0, 2).join(', ')} +${labels.length - 2}`;
  };
  const langLabel =
    languageEditions && languageEditions.length > 1
      ? formatMultiLangLabel(
          selectedEditions
            .map((id) => languageEditions.find((edition) => edition.id === id))
            .filter((edition): edition is DisplaySource => Boolean(edition))
            .map((edition) => languageName(edition.lang)),
          'Multilingual',
        )
      : hasLanguageFilter
        ? formatMultiLangLabel(
            selectedFilterLanguages.map(
              (code) =>
                languages.find((language) => language.value === code)?.label ?? languageName(code),
            ),
            languageName(source.lang),
          )
        : languageName(source.lang);
  const metaText = record
    ? [langLabel, `v${record.version}`, author || null].filter(Boolean).join(' · ')
    : [attribution, langLabel].filter(Boolean).join(' · ');
  const badges: ExtensionBadge[] = [];
  if (rating === 'mixed') badges.push({ label: 'Mixed', tone: 'primary' });
  if (health === 'failing') {
    badges.push({
      label: 'Failing',
      tone: 'destructive',
      dot: true,
      title: 'The last request to this source failed. Settings → About has details.',
    });
  }
  if (health === 'cooling-down') {
    badges.push({
      label: 'Cooling down',
      tone: 'amber',
      dot: true,
      title: 'This source asked for a pause; requests resume automatically.',
    });
  }
  if (privateReading) {
    badges.push({
      label: 'Incognito',
      tone: 'primary',
      icon: <EyeOff size={12} aria-hidden />,
    });
  }

  return (
    <ExtensionCard
      as="article"
      name={source.name}
      iconUrl={sourceIconOf(source, record, listingIconUrl)}
      iconCacheKey={source.id}
      accent={source.accent}
      nsfw={rating === 'nsfw'}
      badges={badges}
      metaLine={metaText}
      headerActions={
        <>
          <button
            type="button"
            aria-label={`${pinned ? 'Unpin' : 'Pin'} ${source.name}`}
            title={pinned ? 'Unpin source' : 'Pin source'}
            aria-pressed={pinned}
            className={`inline-flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-accent ${pinned ? 'text-primary' : 'text-muted-foreground'}`}
            onClick={onTogglePin}
          >
            {pinned ? <PinOff size={16} /> : <Pin size={16} />}
          </button>
          <button
            type="button"
            aria-haspopup="dialog"
            aria-label={`Options for ${source.name}`}
            title="Options"
            onClick={onOpenOptions}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <MoreVertical size={17} />
          </button>
        </>
      }
      footer={
        <>
          <Link
            href={`/discover/popular?source=${encodeURIComponent(source.id)}&kind=${encodeURIComponent(resolvedKind)}`}
            className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-primary/15 px-3 text-xs font-semibold text-primary transition-colors hover:bg-primary/25"
          >
            <TrendingUp size={14} aria-hidden />
            Popular
          </Link>
          {/* Hold Latest's place while the source's capabilities load, so Popular doesn't
                fill the row and then shrink when Latest turns up. */}
          {capabilitiesLoading && (
            <span
              aria-hidden
              className="h-8 flex-1 animate-pulse rounded-lg border border-border/60 bg-muted/40"
            />
          )}
          {capabilities?.latest && (
            <Link
              href={`/discover/latest?source=${encodeURIComponent(source.id)}&kind=${encodeURIComponent(resolvedKind)}`}
              className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg border border-border/60 bg-background/70 px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent"
            >
              <Clock size={14} aria-hidden />
              Latest
            </Link>
          )}
          {website && (
            <a
              href={website}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Open ${source.name} website`}
              title="Open original website"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <ExternalLink size={15} aria-hidden />
            </a>
          )}
        </>
      }
    />
  );
}
