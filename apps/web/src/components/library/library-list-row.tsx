'use client';

import { useMemo } from 'react';
import Link from 'next/link';
import { toast } from '@/hooks/use-toast';
import { actions, useAppState } from '@/lib/app-store';
import { categoriesForKind, categoryMembersForKind } from '@/lib/category-names';
import {
  SHELF_LABEL_OVERRIDES_SETTING,
  parseShelfLabelOverrides,
  shelfDisplayLabel,
  visibleShelvesForKind,
} from '@/lib/category-preferences';
import { kindOf, metaOf, titleHref } from '@/lib/content-kinds';
import { applyLibraryAction, libraryActions, useLibraryState } from '@/lib/library-store';
import { authorLine, formatRelative, type Manga } from '@/lib/manga-data';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { shelfOf as resolveShelf } from '@/components/library/constants';
import { Cover } from '@/components/cover';
import { Play, ChevronDown, Tag, Check } from 'lucide-react';
import { useHoldToSelect } from '@/hooks/use-hold-to-select';

/** The list's columns on a wide screen, shared by the rows and the header above them. */
const LIST_COLUMNS =
  'xl:grid xl:grid-cols-[minmax(0,1fr)_minmax(11rem,15rem)_7rem_9rem_8.5rem] xl:gap-6';

/** Column names over the list, on screens wide enough for columns. */
export function LibraryListHeader() {
  return (
    <div aria-hidden className={`hidden px-4 pb-2 text-xs text-muted-foreground ${LIST_COLUMNS}`}>
      <span className="pl-16">Title</span>
      <span>Progress</span>
      <span>Updated</span>
      <span>Shelf</span>
      <span />
    </div>
  );
}

export function LibraryListRow({
  manga,
  selected = false,
  selectionMode = false,
  onSelect,
  onOpenActions,
}: {
  manga: Manga;
  selected?: boolean;
  selectionMode?: boolean;
  onSelect?: () => void;
  onOpenActions?: () => void;
}) {
  const kind = kindOf(manga);
  const meta = metaOf(manga);
  const hold = useHoldToSelect({ onSelect: () => onSelect?.(), disabled: !onSelect });
  const { shelf: shelfMap } = useLibraryState();
  const shelf = resolveShelf(manga, shelfMap);
  const settings = useAppState((s) => s.settings);
  const customCategories = useAppState((s) => categoriesForKind(s, kind));
  const categoryMembers = useAppState((s) => categoryMembersForKind(s, kind));
  const visibleShelves = useMemo(() => visibleShelvesForKind(kind, settings), [kind, settings]);
  const shelfOverrides = useMemo(
    () => parseShelfLabelOverrides(settings[SHELF_LABEL_OVERRIDES_SETTING]),
    [settings],
  );
  const inCategories = customCategories.filter((c) =>
    (categoryMembers[c] ?? []).includes(manga.id),
  );
  const progress = manga.progress ?? 0;
  const chapter = manga.currentChapter ?? 1;
  const read = Math.round(progress * manga.chapters);
  const unread = Math.max(0, manga.chapters - read);
  const started = progress > 0;
  const unitName = meta.unit.toLowerCase();
  const progressLine =
    manga.chapters === 0
      ? `No ${unitName}s yet`
      : started
        ? `${read} of ${manga.chapters} ${meta.unit === 'Chapter' ? 'read' : 'watched'}`
        : `${manga.chapters} ${unitName}${manga.chapters === 1 ? '' : 's'}`;
  const updated = formatRelative(manga.updatedAt);
  const bar = (
    <div
      className="h-full rounded-full bg-gradient-primary"
      style={{ width: `${progress * 100}%` }}
    />
  );

  return (
    <li
      {...hold}
      onPointerDown={(event) => {
        hold.onPointerDown(event);
        if (onSelect && event.pointerType !== 'mouse') event.stopPropagation();
      }}
      data-library-selection={manga.id}
      tabIndex={onSelect ? 0 : undefined}
      aria-label={
        onSelect
          ? `${manga.title}${selected ? ', selected' : ', hold or press Space to select'}`
          : undefined
      }
      onClickCapture={(event) => {
        hold.onClickCapture(event);
        if (event.defaultPrevented) return;
        if (
          selectionMode &&
          !(event.target instanceof Element && event.target.closest('button, [role="menuitem"]'))
        ) {
          event.preventDefault();
          event.stopPropagation();
          onSelect?.();
        }
      }}
      onContextMenu={(event) => {
        if (onOpenActions) {
          event.preventDefault();
          onOpenActions();
        }
      }}
      onDragStart={(event) => {
        if (onSelect) event.preventDefault();
      }}
      className={`flex items-center gap-4 px-4 py-3 transition ${LIST_COLUMNS} ${selectionMode ? '' : 'group'} ${selected ? 'bg-primary/15 ring-1 ring-inset ring-primary' : 'hover:bg-accent/40'} ${onSelect ? 'select-none touch-pan-y' : ''}`}
    >
      {/* Title: cover, name, author and status. */}
      <div className="flex min-w-0 flex-1 items-center gap-4">
        <Cover
          sourceId={manga.source}
          mangaId={manga.id}
          src={manga.thumbnailUrl}
          alt={manga.title}
          className="h-16 w-11 shrink-0"
        />
        <div className="min-w-0 flex-1">
          <Link
            href={titleHref(manga)}
            className="block truncate text-sm font-semibold text-foreground group-hover:text-primary"
          >
            {manga.title}
          </Link>
          <div className="mt-0.5 truncate text-xs text-muted-foreground">
            {[
              meta.showMangaCredits ? authorLine(manga) : null,
              manga.status !== 'Unknown' ? manga.status : null,
            ]
              .filter(Boolean)
              .join(' · ')}
            {/* Without columns, progress and the date ride along here. */}
            <span className="xl:hidden">
              {' '}
              · {progressLine} · {updated}
            </span>
          </div>
          <div className="mt-2 h-1 w-full max-w-48 overflow-hidden rounded-full bg-muted xl:hidden">
            {bar}
          </div>
        </div>
      </div>

      {/* Progress */}
      <div className="hidden min-w-0 xl:block">
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <span className="truncate text-foreground/90">{progressLine}</span>
          {started && unread > 0 && (
            <span className="shrink-0 tabular-nums text-primary">{unread} unread</span>
          )}
        </div>
        <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted">{bar}</div>
      </div>

      {/* Updated */}
      <div className="hidden truncate text-xs text-muted-foreground xl:block">{updated}</div>

      {/* Shelf and categories */}
      <div className="hidden min-w-0 shrink-0 items-center gap-1.5 sm:flex">
        {visibleShelves.length > 0 && (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger
              aria-label="Shelf"
              className="flex h-7 min-w-28 items-center justify-between gap-1.5 rounded-lg border border-border/60 bg-background px-2 py-1 text-[11px] text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-primary xl:min-w-0 xl:flex-1"
            >
              <span className="truncate">
                {shelf
                  ? shelfDisplayLabel(kind, shelf, shelfOverrides)
                  : (inCategories[0] ?? 'In Library')}
              </span>
              <ChevronDown className="h-3 w-3 shrink-0 opacity-50" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {visibleShelves.map((f) => (
                <DropdownMenuItem
                  key={f.value}
                  onSelect={() => {
                    void applyLibraryAction(
                      libraryActions.setShelf(manga.id, f.value),
                      "Couldn't move this title — it's been restored.",
                    ).then((ok) => {
                      if (ok) toast({ description: `${manga.title} moved to ${f.label}` });
                    });
                  }}
                  className={`text-xs ${f.value === shelf ? 'text-primary' : ''}`}
                >
                  {f.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {customCategories.length > 0 && (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger
              aria-label="Categories"
              aria-pressed={inCategories.length > 0}
              className={`grid h-7 w-7 pointer-coarse:size-11 shrink-0 place-items-center rounded-lg border outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                inCategories.length > 0
                  ? 'border-primary/50 bg-primary/10 text-primary'
                  : 'border-border/60 bg-background text-muted-foreground'
              }`}
            >
              <Tag className="h-3.5 w-3.5" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {customCategories.map((c) => {
                const active = inCategories.includes(c);
                return (
                  <DropdownMenuItem
                    key={c}
                    onSelect={(e) => {
                      e.preventDefault();
                      actions.toggleCategoryMember(c, manga.id, kind);
                    }}
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    {c}
                    {active && <Check className="h-3.5 w-3.5 text-primary" />}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {/* Resume */}
      <Link
        href={meta.resumeHref(manga.id, { unit: chapter, page: manga.currentPage })}
        className="flex shrink-0 items-center gap-1.5 rounded-full bg-foreground px-3 py-1.5 text-[11px] font-semibold text-background transition hover:opacity-90 xl:justify-self-end"
      >
        <Play aria-hidden className="h-3 w-3 fill-current" /> {meta.verb}
        {/* Library rows don't always know the chapter; no guess when they don't. */}
        {started && manga.currentChapter !== undefined && (
          <span className="hidden font-normal opacity-70 xl:inline">
            {meta.unit === 'Chapter' ? 'Ch.' : 'Ep.'} {chapter}
          </span>
        )}
      </Link>
    </li>
  );
}
