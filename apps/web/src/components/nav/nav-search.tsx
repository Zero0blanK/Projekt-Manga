import type { RefObject } from 'react';
import { Search, X } from 'lucide-react';
import type { Manga } from '@/lib/manga-data';
import { authorLine } from '@/lib/manga-data';
import { metaOf } from '@/lib/content-kinds';
import { Cover } from '@/components/cover';
import dynamic from 'next/dynamic';

// The settings index is only needed once someone searches settings from here.
const SettingsSearch = dynamic(
  () => import('@/components/settings/settings-search').then((m) => m.SettingsSearch),
  { ssr: false },
);
import type { SectionId } from '@/components/settings/settings-nav';

export type SearchScope = 'library' | 'sources' | 'settings';

export function NavSearch({
  inputRef,
  search,
  onSearchChange,
  open,
  onOpenChange,
  results,
  onSelect,
  scope,
  shortcutLabel,
  sourceSearchLabel = 'Search sources',
  showKindBadges = false,
  onSubmitSourceSearch,
  onSelectSetting,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  search: string;
  onSearchChange: (value: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  results: Manga[];
  onSelect: (id: string) => void;
  scope: SearchScope;
  onScopeChange?: (scope: SearchScope) => void;
  shortcutLabel: string;
  /** Accessible label & placeholder prefix when searching sources (e.g. "Search anime across 2 sources"). */
  sourceSearchLabel?: string;
  showKindBadges?: boolean;
  onSubmitSourceSearch?: (value: string) => void;
  onSelectSetting?: (section: SectionId, label: string) => void;
}) {
  return (
    <div className="group relative mx-1 flex h-11 min-w-0 flex-1 items-center gap-2 rounded-full border border-border/60 bg-secondary/70 px-3 focus-within:border-primary/60 focus-within:bg-secondary nav-sidebar:mx-0 nav-sidebar:h-10 nav-sidebar:rounded-xl">
      <Search
        size={16}
        className="shrink-0 text-muted-foreground group-focus-within:text-primary"
      />
      <input
        ref={inputRef}
        type="text"
        aria-label={
          scope === 'settings'
            ? 'Search settings'
            : scope === 'sources'
              ? sourceSearchLabel
              : 'Search library'
        }
        placeholder={
          scope === 'settings'
            ? `Search settings…  ${shortcutLabel}`
            : scope === 'sources'
              ? `${sourceSearchLabel}…  ${shortcutLabel}`
              : `Search library…  ${shortcutLabel}`
        }
        className="h-full min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground/80 outline-none"
        value={search}
        onFocus={() => onOpenChange(scope !== 'sources')}
        onChange={(e) => {
          onSearchChange(e.target.value);
          // Source search is a deliberate submit — scraping every extension on each
          // keystroke would be far too costly.
          onOpenChange(scope !== 'sources');
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          if (scope === 'settings') {
            e.currentTarget.parentElement
              ?.querySelector<HTMLButtonElement>('[data-setting-result]:not(:disabled)')
              ?.click();
            return;
          }
          if (scope === 'sources') {
            onSubmitSourceSearch?.(search);
            return;
          }
          if (results[0]) onSelect(results[0].id);
        }}
      />
      {search && (
        <button
          type="button"
          onClick={() => onSearchChange('')}
          aria-label="Clear search"
          className="grid h-6 w-6 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X size={14} />
        </button>
      )}

      {open && scope === 'library' && search.trim() && (
        <div className="absolute left-0 right-0 top-[52px] nav-labels:top-[68px] nav-bottom-phone:top-auto nav-bottom-phone:bottom-[52px] nav-labels:nav-bottom-phone:bottom-[68px] nav-sidebar:top-[52px] nav-sidebar:nav-labels:left-[calc(100%+0.75rem)] nav-sidebar:nav-labels:right-auto nav-sidebar:nav-labels:top-0 nav-sidebar:nav-labels:w-80 overflow-hidden rounded-2xl border border-border/70 bg-popover/95 shadow-lg shadow-black/40 backdrop-blur-xl">
          {results.length === 0 ? (
            <div className="px-4 py-5 text-center text-xs text-muted-foreground">
              No titles match “{search}”.
            </div>
          ) : (
            <ul className="max-h-80 overflow-auto py-1.5">
              {results.map((m) => {
                const meta = metaOf(m);
                const KindIcon = meta.icon;
                const latestLabel =
                  m.latestChapterNum > 0
                    ? `${meta.unitShort} ${m.latestChapterNum}`
                    : m.latestChapter;
                return (
                  <li key={m.id}>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => onSelect(m.id)}
                      className="flex w-full items-center gap-3 px-3 py-2 text-left transition hover:bg-accent"
                    >
                      <Cover
                        sourceId={m.source}
                        src={m.thumbnailUrl}
                        alt=""
                        className="h-10 w-7 shrink-0"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate text-sm text-foreground">{m.title}</span>
                          {showKindBadges && (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                              <KindIcon className="h-2.5 w-2.5" aria-hidden />
                              {meta.label}
                            </span>
                          )}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {[meta.showMangaCredits ? authorLine(m) : null, latestLabel]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      {open && scope === 'settings' && search.trim() && onSelectSetting && (
        <div className="absolute left-0 right-0 top-[52px] nav-labels:top-[68px] nav-bottom-phone:top-auto nav-bottom-phone:bottom-[52px] nav-labels:nav-bottom-phone:bottom-[68px] nav-sidebar:top-[52px] nav-sidebar:nav-labels:left-[calc(100%+0.75rem)] nav-sidebar:nav-labels:right-auto nav-sidebar:nav-labels:top-0 nav-sidebar:nav-labels:w-80 overflow-hidden rounded-2xl border border-border/70 bg-popover shadow-lg">
          <SettingsSearch query={search} onSelect={onSelectSetting} />
        </div>
      )}
    </div>
  );
}
