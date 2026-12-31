'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { InstalledExtension } from '@projekt-manga/api-client';
import { ArrowDown, ArrowUp, Download, EyeOff, ExternalLink, Loader2, Pin } from 'lucide-react';
import { CachedSourceIcon } from '@/components/discover/cached-source-icon';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/checkbox';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/hooks/use-toast';
import { useUnsignedInstallConfirm } from '@/hooks/use-unsigned-install-confirm';
import { unsignedBatchAuthorKey } from '@/lib/extension-status';
import { extensionActions, type CatalogEntry } from '@/lib/extensions-store';
import { useSourceCapabilities, useSourceFilters } from '@/lib/library-store';
import type { DisplaySource } from '@/lib/manga-data';
import { reportError } from '@/lib/report-error';
import {
  parseDisplayLanguageList,
  sourceLanguageFilter,
  toggleDisplayLanguage,
  useSourceDisplayLanguage,
} from '@/lib/source-display-language';
import { sourceIconOf, sourceRatingOf, sourceWebsiteOf } from '@/lib/source-facts';
import { repairSourceName, sourceLanguageName as languageName } from '@/lib/source-language';

/** One setting: what it is on the left, its switch on the right. The whole row is the target. */
function SwitchRow({
  icon,
  label,
  hint,
  checked,
  onChange,
}: {
  icon?: ReactNode;
  label: string;
  hint?: string;
  checked: boolean;
  onChange: () => void;
}) {
  return (
    <label
      className={`flex min-h-11 items-center gap-3 rounded-md px-3 py-2 cursor-pointer hover:bg-accent/50`}
    >
      {icon && <span className="shrink-0 text-muted-foreground">{icon}</span>}
      <span className="min-w-0 flex-1">
        <span className="block text-sm text-foreground">{label}</span>
        {hint && <span className="mt-0.5 block text-xs text-muted-foreground">{hint}</span>}
      </span>
      <Switch aria-label={label} checked={checked} onCheckedChange={onChange} />
    </label>
  );
}

function Fact({ children, warn }: { children: ReactNode; warn?: boolean }) {
  return (
    <span
      className={`rounded-md border px-2 py-0.5 text-xs ${warn ? 'border-destructive/40 text-destructive' : 'border-border/60 text-muted-foreground'}`}
    >
      {children}
    </span>
  );
}

function Heading({ children }: { children: ReactNode }) {
  return <h3 className="px-3 pb-2 text-sm font-semibold text-foreground">{children}</h3>;
}

/** An installed source's details and switches, opened from the three dots on its card. */
export function SourceOptionsDialog({
  source,
  record,
  listingIconUrl,
  author,
  editionEntries = [],
  languageEditions = [],
  selectedEditions = [],
  onToggleEdition,
  onResetEditions,
  pinned,
  privateReading,
  onTogglePin,
  onToggleIncognito,
  canMoveUp,
  canMoveDown,
  onMovePin,
  onClose,
}: {
  source: DisplaySource;
  record?: InstalledExtension;
  listingIconUrl?: string | null;
  author?: string | null;
  /** The same source in other languages, each installed on its own. */
  editionEntries?: CatalogEntry[];
  /** Every language of an engine extension that brings several. */
  languageEditions?: DisplaySource[];
  /** The ones picked among them; none means all. */
  selectedEditions?: string[];
  onToggleEdition: (sourceId: string) => void;
  onResetEditions: () => void;
  pinned: boolean;
  privateReading: boolean;
  onTogglePin: () => void;
  onToggleIncognito: () => void;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMovePin: (direction: number) => void;
  onClose: () => void;
}) {
  const [installing, setInstalling] = useState<string | null>(null);
  const { confirmUnsigned, dialog } = useUnsignedInstallConfirm();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const { capabilities } = useSourceCapabilities(source.id);
  const { filters } = useSourceFilters(capabilities?.languageFilter ? source.id : null);
  const [displayLanguage, setDisplayLanguage] = useSourceDisplayLanguage(source.id);
  const filterOptions = capabilities?.languageFilter
    ? (sourceLanguageFilter(filters)?.options ?? []).filter((option) => option.value !== 'all')
    : [];

  // Two ways a source carries several languages, shown the same: an engine extension with one
  // source each, or one source that takes the language as a filter.
  const byEdition = languageEditions.length > 1;
  const languages = byEdition
    ? languageEditions
        .map((edition) => ({ id: edition.id, label: languageName(edition.lang) }))
        .sort((a, b) => a.label.localeCompare(b.label))
    : filterOptions.map((option) => ({ id: option.value, label: option.label }));
  const picked = byEdition ? selectedEditions : parseDisplayLanguageList(displayLanguage);
  const toggleLanguage = (id: string) =>
    byEdition
      ? onToggleEdition(id)
      : setDisplayLanguage(toggleDisplayLanguage(displayLanguage, id));
  const showEvery = () => (byEdition ? onResetEditions() : setDisplayLanguage('all'));
  const otherEditions =
    languages.length > 0
      ? []
      : editionEntries.filter((edition) => edition.entry.source_key !== source.id);

  const install = async (edition: CatalogEntry) => {
    if (installing) return;
    const key = edition.entry.source_key;
    const displayName = repairSourceName(edition.entry.name);
    const authorLabel = author ?? (edition.repositoryName || undefined);
    const authorKey = unsignedBatchAuthorKey(authorLabel, edition.repositoryId);
    let declinedUnsigned = false;
    setInstalling(key);
    try {
      await extensionActions.install(edition.repositoryId, key, async () => {
        const ok = await confirmUnsigned({
          name: displayName,
          kind: 'extension',
          author: authorLabel,
          authorKey,
        });
        if (!ok) declinedUnsigned = true;
        return ok;
      });
      toast({ description: `${displayName} installed.` });
    } catch (error) {
      if (declinedUnsigned) return;
      reportError(error, `Couldn't install ${languageName(edition.entry.lang)}.`);
    } finally {
      if (mounted.current) setInstalling(null);
    }
  };

  const rating = sourceRatingOf(source, record);
  const website = sourceWebsiteOf(source, record);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-2xl flex-col gap-0 overflow-hidden rounded-xl p-0 sm:rounded-xl">
        {dialog}
        <div className="flex items-center gap-4 border-b border-border/60 py-4 pl-5 pr-12">
          <CachedSourceIcon
            cacheKey={source.id}
            url={sourceIconOf(source, record, listingIconUrl)}
            size={48}
            className="h-12 w-12 shrink-0 object-contain"
            fallback={
              <span
                aria-hidden
                className="grid h-12 w-12 shrink-0 place-items-center rounded-lg text-sm font-semibold text-white"
                style={{
                  background: `color-mix(in oklch, ${source.accent ?? 'gray'} 60%, black)`,
                }}
              >
                {source.name.slice(0, 2).toUpperCase()}
              </span>
            }
          />
          <div className="min-w-0 flex-1">
            <DialogTitle className="truncate text-base">{source.name}</DialogTitle>
            <DialogDescription className="mt-1 flex flex-wrap items-center gap-1.5">
              <span className="mr-1">{author ? `From ${author}` : 'Installed source'}</span>
              {record && <Fact>v{record.version}</Fact>}
              <Fact>
                {languages.length > 1 ? `${languages.length} languages` : languageName(source.lang)}
              </Fact>
              {rating === 'nsfw' && <Fact warn>18+</Fact>}
              {rating === 'mixed' && <Fact>Mixed content</Fact>}
            </DialogDescription>
          </div>
          {website && (
            <Button asChild variant="outline" size="sm" className="shrink-0">
              <a href={website} target="_blank" rel="noopener noreferrer">
                <ExternalLink className="h-3.5 w-3.5" aria-hidden /> Website
              </a>
            </Button>
          )}
        </div>

        <div className="grid min-h-0 overflow-y-auto overscroll-contain sm:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] sm:divide-x sm:divide-border/60">
          <div className="p-3 pt-4">
            <Heading>Browsing</Heading>
            <SwitchRow
              icon={<EyeOff className="h-4 w-4" aria-hidden />}
              label="Incognito mode"
              hint="Saves no history or progress from this source"
              checked={privateReading}
              onChange={onToggleIncognito}
            />
            <SwitchRow
              icon={<Pin className="h-4 w-4" aria-hidden />}
              label="Pinned"
              hint="Shows it above your other sources"
              checked={pinned}
              onChange={onTogglePin}
            />
            {pinned && (canMoveUp || canMoveDown) && (
              <div className="flex items-center gap-1 px-3 py-1 pl-11">
                <span className="mr-auto text-xs text-muted-foreground">Order among pins</span>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  aria-label="Move pin up"
                  title="Move pin up"
                  disabled={!canMoveUp}
                  onClick={() => onMovePin(-1)}
                >
                  <ArrowUp className="h-4 w-4" aria-hidden />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  aria-label="Move pin down"
                  title="Move pin down"
                  disabled={!canMoveDown}
                  onClick={() => onMovePin(1)}
                >
                  <ArrowDown className="h-4 w-4" aria-hidden />
                </Button>
              </div>
            )}
          </div>

          <div className="border-t border-border/60 p-3 pt-4 sm:border-t-0">
            {languages.length > 0 ? (
              <div role="group" aria-label="Languages">
                <div className="flex items-baseline justify-between gap-3 pr-3">
                  <Heading>Languages</Heading>
                  {picked.length > 0 ? (
                    <button
                      type="button"
                      onClick={showEvery}
                      className="text-xs text-primary hover:underline"
                    >
                      Show all languages
                    </button>
                  ) : (
                    <span className="text-xs text-muted-foreground">Showing all</span>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-x-2">
                  {languages.map((language) => (
                    <label
                      key={language.id}
                      className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-3 text-sm hover:bg-accent/50"
                    >
                      <Checkbox
                        checked={picked.includes(language.id)}
                        onCheckedChange={() => toggleLanguage(language.id)}
                      />
                      <span className="truncate">{language.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            ) : otherEditions.length > 0 ? (
              <>
                <Heading>Other languages</Heading>
                <ul>
                  {otherEditions.map((edition) => {
                    const language = languageName(edition.entry.lang);
                    const busy = installing === edition.entry.source_key;
                    return (
                      <li
                        key={edition.entry.source_key}
                        className="flex min-h-10 items-center gap-4 px-3"
                      >
                        <span className="min-w-0 flex-1 text-sm">{language}</span>
                        {edition.installedId || edition.conflictsWithInstalled ? (
                          <span className="text-xs text-muted-foreground">
                            {edition.installedId ? 'Installed' : 'From another repository'}
                          </span>
                        ) : (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={!!installing}
                            aria-label={busy ? `Installing ${language}` : `Install ${language}`}
                            onClick={() => void install(edition)}
                          >
                            {busy ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                            ) : (
                              <Download className="h-3.5 w-3.5" aria-hidden />
                            )}
                            {busy ? 'Installing…' : 'Install'}
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : (
              <>
                <Heading>Language</Heading>
                <p className="px-3 text-sm text-muted-foreground">
                  {languageName(source.lang)} only. This source has no other languages.
                </p>
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
