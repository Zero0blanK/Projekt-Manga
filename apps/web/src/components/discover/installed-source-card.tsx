'use client';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { buildInstalledExtensionIconUrl, type InstalledExtension } from '@projekt-manga/api-client';
import type { ContentKind } from '@projekt-manga/types';
import { sourceKindOf } from '@/lib/content-kinds';
import type { DisplaySource } from '@/lib/manga-data';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from '@/components/ui/dropdown-menu';
import {
  Clock,
  TrendingUp,
  MoreVertical,
  Pin,
  PinOff,
  ExternalLink,
  EyeOff,
  ArrowUp,
  ArrowDown,
  Download,
  Loader2,
} from 'lucide-react';
import { useSourceFilters, useSourceCapabilities } from '@/lib/library-store';
import { sourceLanguageFilter, useSourceDisplayLanguage } from '@/lib/source-display-language';

const parseSelectedLanguages = (value: string): string[] =>
  !value || value === 'all'
    ? []
    : value
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0 && part !== 'all');

const toggleSelectedLanguage = (current: string, code: string): string => {
  if (code === 'all') return 'all';
  const list = parseSelectedLanguages(current);
  const next = list.includes(code) ? list.filter((item) => item !== code) : [...list, code];
  return next.length === 0 ? 'all' : next.join(',');
};
import {
  isMangaDexSource,
  sourceLanguageName as languageName,
  repairSourceName,
} from '@/lib/source-language';
import { extensionActions, type CatalogEntry } from '@/lib/extensions-store';
import { toast } from '@/hooks/use-toast';
import { useSourceHealthStatus } from '@/lib/source-health-status';
import { sourceIconUrl, websiteUrl } from '@/lib/source-url';
import { useUnsignedInstallConfirm } from '@/hooks/use-unsigned-install-confirm';
import { ExtensionCard, type ExtensionBadge } from '@/components/media';

export function InstalledSourceCard({
  source,
  kind,
  record,
  listingIconUrl,
  author,
  editionEntries = [],
  languageEditions,
  selectedEditions = [],
  onChooseEdition,
  onToggleEdition,
  onResetEditions,
  pinned,
  privateReading,
  onTogglePin,
  onToggleIncognito,
  canMoveUp,
  canMoveDown,
  onMovePin,
}: {
  source: DisplaySource;
  kind?: ContentKind;
  record?: InstalledExtension;
  /** The icon its repository lists now, for a source installed before it had one. */
  listingIconUrl?: string | null;
  /** Who published it (its repository's author), when known. */
  author?: string | null;
  editionEntries?: CatalogEntry[];
  /** Every language of this engine extension, when it has several: the card shows one. */
  languageEditions?: DisplaySource[];
  /** Explicitly chosen edition ids for a multilingual engine extension (empty = Multilingual). */
  selectedEditions?: string[];
  /** Shows the extension in another of its languages (legacy single-select callback). */
  onChooseEdition?: (sourceId: string) => void;
  /** Toggles one language edition in/out of a multilingual engine extension's selection. */
  onToggleEdition?: (sourceId: string) => void;
  /** Resets a multilingual engine extension back to default Multilingual (all languages). */
  onResetEditions?: () => void;
  pinned: boolean;
  privateReading: boolean;
  onTogglePin: () => void;
  onToggleIncognito: () => void;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMovePin: (direction: number) => void;
  /** Whether it's ticked for a bulk action; left out when the list isn't selecting. */
}) {
  const [installing, setInstalling] = useState<string | null>(null);
  const pendingInstall = useRef(false);
  const { confirmUnsigned, dialog } = useUnsignedInstallConfirm();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const { capabilities, loading: capabilitiesLoading } = useSourceCapabilities(source.id);
  const health = useSourceHealthStatus(source.id);
  const [displayLanguage, setDisplayLanguage] = useSourceDisplayLanguage(source.id);
  const { filters } = useSourceFilters(capabilities?.languageFilter ? source.id : null);
  const nativeLanguage = sourceLanguageFilter(filters);
  const hasLanguageFilter = capabilities?.languageFilter && nativeLanguage;
  const languages =
    nativeLanguage?.options?.filter((option) => option.value !== 'all') ??
    (source.lang !== 'all' ? [{ value: source.lang, label: languageName(source.lang) }] : []);
  const rating = record?.content_rating ?? (source.isNSFW ? 'nsfw' : null);
  const selectEdition = async (key: string) => {
    const edition = editionEntries.find((item) => item.entry.source_key === key);
    if (!edition || key === source.id || pendingInstall.current) return;
    if (edition.installedId) {
      toast({ description: `${languageName(edition.entry.lang)} is already installed.` });
      return;
    }
    if (edition.conflictsWithInstalled) return;
    pendingInstall.current = true;
    setInstalling(key);
    try {
      await extensionActions.install(edition.repositoryId, key, confirmUnsigned);
      toast({ description: `${repairSourceName(edition.entry.name)} installed.` });
    } catch (error) {
      toast({
        variant: 'destructive',
        description:
          error instanceof Error
            ? error.message
            : `Couldn't install ${languageName(edition.entry.lang)}.`,
      });
    } finally {
      pendingInstall.current = false;
      if (mounted.current) setInstalling(null);
    }
  };
  const website =
    websiteUrl(record?.homepage) ??
    (isMangaDexSource(source.id) ? 'https://mangadex.org/' : websiteUrl(source.base_url));
  // The copy stored with the installed source shows offline; the listing's icon covers a
  // source installed before its repository published one. A Suwayomi source has no record
  // and brings its own icon from that server.
  const iconSrc = record?.icon_url
    ? buildInstalledExtensionIconUrl(record.id)
    : sourceIconUrl(listingIconUrl ?? source.icon_url);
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
  const selectedFilterLanguages = parseSelectedLanguages(displayLanguage);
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
    <>
      <ExtensionCard
        as="article"
        name={source.name}
        iconUrl={iconSrc}
        iconCacheKey={source.id}
        accent={source.accent}
        nsfw={rating === 'nsfw'}
        badges={badges}
        metaLine={metaText}
        note={
          installing ? (
            <span role="status" className="text-xs text-muted-foreground">
              Installing language edition…
            </span>
          ) : undefined
        }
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
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger
                aria-label={`Options for ${source.name}`}
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <MoreVertical size={17} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>Display languages</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="max-h-72 overflow-y-auto">
                    {languageEditions && languageEditions.length > 1 ? (
                      <>
                        <DropdownMenuCheckboxItem
                          checked={selectedEditions.length === 0}
                          onSelect={(event) => event.preventDefault()}
                          onCheckedChange={() => {
                            if (onResetEditions) onResetEditions();
                          }}
                        >
                          Multilingual
                        </DropdownMenuCheckboxItem>
                        <DropdownMenuSeparator />
                        {[...languageEditions]
                          .sort((x, y) => languageName(x.lang).localeCompare(languageName(y.lang)))
                          .map((edition) => (
                            <DropdownMenuCheckboxItem
                              key={edition.id}
                              checked={selectedEditions.includes(edition.id)}
                              onSelect={(event) => event.preventDefault()}
                              onCheckedChange={() => {
                                if (onToggleEdition) onToggleEdition(edition.id);
                                else onChooseEdition?.(edition.id);
                              }}
                            >
                              {languageName(edition.lang)}
                            </DropdownMenuCheckboxItem>
                          ))}
                      </>
                    ) : hasLanguageFilter ? (
                      <>
                        <DropdownMenuCheckboxItem
                          checked={selectedFilterLanguages.length === 0}
                          onSelect={(event) => event.preventDefault()}
                          onCheckedChange={() => setDisplayLanguage('all')}
                        >
                          Multilingual
                        </DropdownMenuCheckboxItem>
                        <DropdownMenuSeparator />
                        {languages.map((language) => (
                          <DropdownMenuCheckboxItem
                            key={language.value}
                            checked={selectedFilterLanguages.includes(language.value)}
                            onSelect={(event) => event.preventDefault()}
                            onCheckedChange={() =>
                              setDisplayLanguage(
                                toggleSelectedLanguage(displayLanguage, language.value),
                              )
                            }
                          >
                            {language.label}
                          </DropdownMenuCheckboxItem>
                        ))}
                      </>
                    ) : (
                      <DropdownMenuRadioGroup
                        value={source.id}
                        onValueChange={(key) => void selectEdition(key)}
                      >
                        {!editionEntries.some((item) => item.entry.source_key === source.id) && (
                          <DropdownMenuRadioItem value={source.id}>
                            {languageName(source.lang)}
                            <span className="ml-4 text-xs text-muted-foreground">Installed</span>
                          </DropdownMenuRadioItem>
                        )}
                        {editionEntries.map((edition) => (
                          <DropdownMenuRadioItem
                            key={edition.entry.source_key}
                            value={edition.entry.source_key}
                            disabled={!!installing || edition.conflictsWithInstalled}
                            className="gap-4"
                          >
                            <span className="flex-1">{languageName(edition.entry.lang)}</span>
                            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                              {installing === edition.entry.source_key ? (
                                <>
                                  <Loader2 size={12} className="animate-spin" />
                                  Installing…
                                </>
                              ) : edition.conflictsWithInstalled ? (
                                'Other repository'
                              ) : edition.installedId || edition.entry.source_key === source.id ? (
                                'Installed'
                              ) : (
                                <>
                                  <Download size={12} />
                                  Install
                                </>
                              )}
                            </span>
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    )}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuItem
                  role="menuitemcheckbox"
                  aria-checked={privateReading}
                  onSelect={onToggleIncognito}
                  className="justify-between gap-4"
                >
                  Incognito mode
                  <span className="text-xs text-muted-foreground">
                    {privateReading ? 'On' : 'Off'}
                  </span>
                </DropdownMenuItem>
                {pinned && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem disabled={!canMoveUp} onSelect={() => onMovePin(-1)}>
                      <ArrowUp size={14} className="mr-2" />
                      Move pin up
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled={!canMoveDown} onSelect={() => onMovePin(1)}>
                      <ArrowDown size={14} className="mr-2" />
                      Move pin down
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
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
      {dialog}
    </>
  );
}
