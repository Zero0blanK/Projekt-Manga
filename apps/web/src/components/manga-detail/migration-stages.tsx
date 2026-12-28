'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowRight,
  Bookmark,
  Folder,
  Layers,
  Loader2,
  RefreshCw,
  Check,
  AlertCircle,
  Search,
  GripVertical,
  Plus,
  ChevronLeft,
  ChevronRight,
  MoreVertical,
  X,
  EyeOff,
  ArrowRightLeft,
  type LucideIcon,
} from 'lucide-react';
import { buildImageProxyUrl } from '@projekt-manga/api-client';
import type { ContentKind, MangaDetails, Mangas } from '@projekt-manga/types';
import { KIND_META, kindOf, metaOf, titleHref } from '@/lib/content-kinds';
import type { Manga } from '@/lib/manga-data';
import { Cover } from '@/components/cover';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';

import { useHoldToSelect } from '@/hooks/use-hold-to-select';
import { mergeVisibleOrder, useDragReorder } from '@/hooks/use-drag-reorder';
import { sourceLanguageName } from '@/lib/source-language';
import type { MigrationOptions, MigrationSearchStatus } from '@/lib/migration-state';
export type { MigrationOptions, MigrationSearchStatus } from '@/lib/migration-state';
export type MigrationPreviewStatus = 'idle' | 'loading' | 'error' | 'ready';
export type MigrationTransferStatus =
  | { state: 'idle' }
  | { state: 'saving'; label: string }
  | { state: 'partial'; failed: string[]; message: string }
  | { state: 'success'; targetId: string };
type SourceLabel = { id: string; name: string; lang: string };
/** A source list longer than this scrolls in its own box instead of stretching the page. */
const SCROLL_AFTER = 15;
const listBox = (count: number) =>
  count > SCROLL_AFTER ? 'max-h-[70vh] overflow-x-hidden overflow-y-auto' : '';

const optionInfo = (kind: ContentKind) => {
  const meta = KIND_META[kind];
  return {
    read: {
      label: 'Completed progress',
      hint: `Match ${meta.units.toLowerCase()} you have finished ${meta.verbIng.toLowerCase()}.`,
      icon: meta.icon,
    },
    shelf: {
      label: `${meta.verbIng} shelf`,
      hint: `Keep your current ${meta.verbIng.toLowerCase()} status.`,
      icon: Layers,
    },
    bookmark: { label: 'Bookmark', hint: 'Carry over the title bookmark.', icon: Bookmark },
    categories: {
      label: 'Categories',
      hint: 'Keep the title in your existing categories.',
      icon: Folder,
    },
  };
};

function AmbientBackdrop({ src, className }: { src: string | null; className: string }) {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    setHidden(false);
  }, [src]);
  if (!src || hidden) return null;
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt=""
      aria-hidden="true"
      decoding="async"
      onError={() => setHidden(true)}
      className={className}
    />
  );
}

export function MigrationTitleSummary({ manga, sourceName }: { manga: Manga; sourceName: string }) {
  const meta = metaOf(manga);
  const unitLabel = (manga.chapters === 1 ? meta.unit : meta.units).toLowerCase();
  const backdropSrc = manga.thumbnailUrl
    ? buildImageProxyUrl(manga.thumbnailUrl, manga.source)
    : null;

  return (
    <div className="relative mb-5 overflow-hidden rounded-2xl border border-border/60 bg-surface/60 p-3.5 sm:p-4">
      <AmbientBackdrop
        src={backdropSrc}
        className="pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover opacity-[0.14] blur-2xl saturate-150"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-gradient-to-r from-surface/70 via-surface/85 to-surface/95"
      />
      <div className="relative flex items-center gap-4">
        <Cover
          sourceId={manga.source}
          src={manga.thumbnailUrl}
          alt=""
          className="aspect-[2/3] w-14 shrink-0 rounded-xl shadow-md ring-1 ring-inset ring-foreground/10 sm:w-16"
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-background/75 px-2.5 py-0.5 text-xs font-medium text-muted-foreground backdrop-blur-sm">
              <ArrowRightLeft size={12} aria-hidden="true" className="text-primary" />
              From {sourceName}
            </span>
            {manga.chapters > 0 && (
              <span className="rounded-full bg-secondary/80 px-2.5 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">
                {manga.chapters} {unitLabel}
              </span>
            )}
          </div>
          <h2
            title={manga.title}
            className="mt-2 truncate text-balance text-lg font-semibold tracking-tight text-foreground sm:text-xl"
          >
            {manga.title}
          </h2>
        </div>
      </div>
    </div>
  );
}

function MigrationToggle({
  label,
  hint,
  checked,
  disabled,
  onToggle,
  icon: Icon,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
  icon?: LucideIcon;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
      className={`flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors duration-150 hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary disabled:opacity-50 ${
        checked ? 'bg-primary/[0.035]' : ''
      }`}
    >
      {Icon && (
        <span
          aria-hidden="true"
          className={`grid size-8 shrink-0 place-items-center rounded-lg border transition-colors duration-150 ${
            checked
              ? 'border-primary/25 bg-primary/10 text-primary'
              : 'border-border/60 bg-background/70 text-muted-foreground'
          }`}
        >
          <Icon size={15} />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-foreground">{label}</span>
        <span className="mt-0.5 block text-pretty text-xs leading-relaxed text-muted-foreground">
          {hint}
        </span>
      </span>
      <span
        aria-hidden="true"
        className={`relative h-6 w-11 shrink-0 rounded-full transition-colors duration-150 ${checked ? 'bg-primary' : 'bg-muted'}`}
      >
        <span
          className={`absolute top-0.5 h-5 w-5 rounded-full bg-background shadow-sm transition-transform duration-150 ${
            checked ? 'translate-x-[22px]' : 'translate-x-0.5'
          }`}
        />
      </span>
    </button>
  );
}

export function MigrationOptionsStage({
  kind = 'manga',
  sources,
  selectedIds,
  options,
  hideUnmatched,
  disabled,
  onSources,
  onOptions,
  onHideUnmatched,
  onApply,
}: {
  kind?: ContentKind;
  sources: SourceLabel[];
  selectedIds: string[];
  options: MigrationOptions;
  hideUnmatched: boolean;
  disabled: boolean;
  onSources: (ids: string[]) => void;
  onOptions: (value: MigrationOptions) => void;
  onHideUnmatched: (value: boolean) => void;
  onApply: () => void;
}) {
  const info = optionInfo(kind);
  const [filter, setFilter] = useState('');
  const selected = selectedIds.flatMap((id) => {
    const source = sources.find((source) => source.id === id);
    return source ? [source] : [];
  });
  const available = sources.filter((source) => !selectedIds.includes(source.id));
  const matches = (source: SourceLabel) =>
    `${source.name} ${source.lang}`.toLowerCase().includes(filter.trim().toLowerCase());
  const reorder = (id: string, target: string) => {
    const ids = selected.map((source) => source.id);
    const from = ids.indexOf(id);
    const to = ids.indexOf(target);
    if (from < 0 || to < 0 || from === to || disabled) return;
    ids.splice(from, 1);
    ids.splice(to, 0, id);
    onSources(ids);
  };
  const visibleIds = selected.filter(matches).map((source) => source.id);
  const order = useDragReorder<HTMLUListElement>({
    ids: visibleIds,
    onReorder: (ids) =>
      onSources(
        mergeVisibleOrder(
          selected.map((source) => source.id),
          ids,
        ),
      ),
    disabled,
  });

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled && selected.length) onApply();
      }}
    >
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20.5rem] lg:items-start">
        <div className="min-w-0 space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 data-migration-stage-heading className="text-lg font-semibold tracking-tight">
                Where to look
              </h2>
              <p className="mt-1 text-pretty text-sm text-muted-foreground">
                Pick sources in priority order. Drag selected rows or use arrow keys to rank them.
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 px-2.5 text-xs"
                disabled={disabled || selected.length === sources.length}
                onClick={() =>
                  onSources([
                    ...selected.map((source) => source.id),
                    ...available.map((source) => source.id),
                  ])
                }
              >
                Select all
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-8 px-2.5 text-xs"
                disabled={disabled || !selected.length}
                onClick={() => onSources([])}
              >
                Clear
              </Button>
            </div>
          </div>

          <label className="relative block">
            <span className="sr-only">Filter sources</span>
            <Search
              size={16}
              className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <input
              type="search"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              disabled={disabled}
              placeholder="Filter sources by name or language…"
              className="h-10 w-full rounded-xl border border-border/70 bg-surface/50 pl-10 pr-4 text-sm outline-none transition-colors duration-150 placeholder:text-muted-foreground/70 focus-visible:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary/25"
            />
          </label>

          <div className="grid items-start gap-4 md:grid-cols-2">
            <section
              className="min-w-0 overflow-hidden rounded-2xl border border-border/60 bg-surface/50 shadow-sm"
              aria-labelledby="migration-selected-sources"
            >
              <h3
                id="migration-selected-sources"
                className="flex items-center justify-between border-b border-border/50 bg-surface/80 px-4 py-3 text-sm font-semibold"
              >
                Selected{' '}
                <span className="rounded-full bg-primary/15 px-2 py-0.5 text-xs font-semibold tabular-nums text-primary">
                  {selected.length}
                </span>
              </h3>
              {/* The box scrolls, not the list: a drag measures the list against it. */}
              <div className={listBox(visibleIds.length)}>
                <ul
                  ref={order.listRef}
                  onClickCapture={(event) => {
                    if (order.takeSuppressedClick() && event.detail > 0) {
                      event.preventDefault();
                      event.stopPropagation();
                    }
                  }}
                  className="space-y-1.5 p-2.5"
                >
                  {selected.filter(matches).map((source) => {
                    const index = selected.findIndex((entry) => entry.id === source.id);
                    const rank = order.dragging ? order.position(source.id) + 1 : index + 1;
                    return (
                      <li
                        key={source.id}
                        data-drag-id={source.id}
                        style={order.itemStyle(source.id)}
                        className={`rounded-xl border bg-background transition-colors duration-150 ${
                          order.dragging === source.id
                            ? 'border-primary/70 ring-1 ring-primary/35'
                            : 'border-border/60 hover:border-border'
                        }`}
                      >
                        <button
                          type="button"
                          disabled={disabled}
                          aria-pressed="true"
                          aria-label={`Remove ${source.name} from selected sources`}
                          onClick={() =>
                            onSources(
                              selected
                                .filter((entry) => entry.id !== source.id)
                                .map((entry) => entry.id),
                            )
                          }
                          aria-description="Hold and drag to reorder, or use arrow up and down. Click to remove."
                          className="group flex w-full cursor-grab touch-pan-y select-none items-center gap-2.5 rounded-xl px-3 py-2.5 text-left transition-colors duration-150 hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary active:cursor-grabbing"
                          onKeyDown={(event) => {
                            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                            event.preventDefault();
                            const target = selected[index + (event.key === 'ArrowUp' ? -1 : 1)];
                            if (target) reorder(source.id, target.id);
                          }}
                          onPointerDown={(event) => {
                            if (event.button !== 0 || disabled) return;
                            event.preventDefault();
                            event.currentTarget.focus();
                            order.start(source.id, event);
                          }}
                        >
                          <span
                            className={`grid size-7 shrink-0 place-items-center rounded-lg text-xs font-semibold tabular-nums ${
                              rank === 1
                                ? 'bg-primary/15 text-primary'
                                : 'bg-secondary text-muted-foreground'
                            }`}
                          >
                            {rank}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium text-foreground">
                              {source.name}
                            </span>
                            <span className="block text-xs text-muted-foreground">
                              {sourceLanguageName(source.lang)}
                            </span>
                          </span>
                          <X
                            size={14}
                            aria-hidden="true"
                            className="shrink-0 text-muted-foreground/50 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
                          />
                          <GripVertical
                            data-drag-grip
                            size={16}
                            aria-hidden="true"
                            className="-my-2.5 -mr-3 box-content shrink-0 touch-none px-3 py-2.5 text-muted-foreground/70 group-hover:text-muted-foreground"
                          />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
              {!selected.length && (
                <div className="flex min-h-40 flex-col items-center justify-center gap-2 px-6 py-8 text-center">
                  <span className="grid size-10 place-items-center rounded-xl border border-dashed border-border bg-background/60 text-muted-foreground/60">
                    <Layers size={18} />
                  </span>
                  <p className="text-sm font-medium text-foreground">Build your search queue</p>
                  <p className="max-w-56 text-pretty text-xs leading-relaxed text-muted-foreground">
                    Pick sources from Available. Drag rows to set which source is checked first.
                  </p>
                </div>
              )}
              {selected.length > 0 && !selected.some(matches) && (
                <p className="px-4 py-6 text-center text-xs text-muted-foreground">
                  No selected sources match your filter.
                </p>
              )}
              <p className="sr-only" role="status">
                {order.dragging
                  ? 'Reordering selected sources.'
                  : selected.map((source, index) => `${index + 1}. ${source.name}`).join(', ')}
              </p>
            </section>

            <section
              className="min-w-0 overflow-hidden rounded-2xl border border-border/60 bg-surface/50 shadow-sm"
              aria-labelledby="migration-available-sources"
            >
              <h3
                id="migration-available-sources"
                className="flex items-center justify-between border-b border-border/50 bg-surface/80 px-4 py-3 text-sm font-semibold"
              >
                Available{' '}
                <span className="rounded-full bg-secondary px-2 py-0.5 text-xs font-semibold tabular-nums text-muted-foreground">
                  {available.length}
                </span>
              </h3>
              <ul
                className={`divide-y divide-border/40 ${listBox(available.filter(matches).length)}`}
              >
                {available.filter(matches).map((source) => (
                  <li key={source.id}>
                    <button
                      type="button"
                      disabled={disabled}
                      aria-pressed="false"
                      aria-label={`Select ${source.name}`}
                      onClick={() => onSources([...selected.map((source) => source.id), source.id])}
                      className="group flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors duration-150 hover:bg-accent/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-foreground">
                          {source.name}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {sourceLanguageName(source.lang)}
                        </span>
                      </span>
                      <span
                        aria-hidden="true"
                        className="grid size-7 shrink-0 place-items-center rounded-lg border border-border/60 bg-background/80 text-muted-foreground transition-colors duration-150 group-hover:border-primary/40 group-hover:bg-primary/10 group-hover:text-primary"
                      >
                        <Plus size={14} />
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {!sources.length ? (
                <p role="status" className="px-4 py-6 text-sm text-muted-foreground">
                  Install another source to continue.{' '}
                  <Link href="/discover?tab=extensions" className="text-primary hover:underline">
                    Browse extensions
                  </Link>
                </p>
              ) : !available.length ? (
                <div className="flex min-h-40 flex-col items-center justify-center gap-2 px-4 py-8 text-center">
                  <span className="grid size-10 place-items-center rounded-xl bg-primary/10 text-primary">
                    <Check size={18} />
                  </span>
                  <p className="text-sm font-medium text-foreground">All sources queued</p>
                  <p className="text-xs text-muted-foreground">
                    Every installed source is in your search list.
                  </p>
                </div>
              ) : (
                !available.some(matches) && (
                  <p className="px-4 py-6 text-center text-xs text-muted-foreground">
                    No available sources match your filter.
                  </p>
                )
              )}
            </section>
          </div>
        </div>

        <aside className="space-y-4 lg:sticky lg:top-6">
          <div className="overflow-hidden rounded-2xl border border-border/60 bg-surface/50 shadow-sm">
            <div className="border-b border-border/50 bg-surface/80 px-4 py-3">
              <h3 className="text-sm font-semibold text-foreground">What to carry over</h3>
              <p className="mt-0.5 text-pretty text-xs text-muted-foreground">
                Your history and progress on the original are always kept.
              </p>
            </div>
            <fieldset className="divide-y divide-border/40">
              <legend className="sr-only">Data to carry over</legend>
              {(Object.keys(info) as Array<keyof MigrationOptions>).map((key) => {
                const { label, hint, icon: Icon } = info[key];
                return (
                  <MigrationToggle
                    key={key}
                    label={label}
                    hint={hint}
                    icon={Icon}
                    checked={options[key]}
                    disabled={disabled}
                    onToggle={() => onOptions({ ...options, [key]: !options[key] })}
                  />
                );
              })}
            </fieldset>
          </div>

          <div className="overflow-hidden rounded-2xl border border-border/60 bg-surface/50 shadow-sm">
            <MigrationToggle
              label="Hide sources without a match"
              hint="Leave out source sections that finish searching with no results."
              icon={EyeOff}
              checked={hideUnmatched}
              disabled={disabled}
              onToggle={() => onHideUnmatched(!hideUnmatched)}
            />
          </div>
        </aside>
      </div>

      <div
        data-action-bar
        className="sticky bottom-3 z-20 mt-8 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/70 bg-background/90 px-4 py-3 shadow-lg shadow-black/10 backdrop-blur-md"
      >
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium tabular-nums text-foreground">
            {selected.length
              ? `${selected.length} source${selected.length === 1 ? '' : 's'} selected`
              : 'No sources selected'}
          </p>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {selected.length
              ? selected
                  .slice(0, 4)
                  .map((source) => source.name)
                  .join(' → ') + (selected.length > 4 ? ` +${selected.length - 4} more` : '')
              : 'Select at least one source to search.'}
          </p>
        </div>
        <Button
          type="submit"
          disabled={disabled || !selected.length}
          className="h-10 gap-2 px-5 sm:min-w-36"
        >
          Apply
          <ArrowRight size={16} />
        </Button>
      </div>
    </form>
  );
}

function MigrationSearchCard({
  item,
  source,
  onChoose,
  onInspect,
}: {
  item: Mangas;
  source: SourceLabel;
  onChoose: (item: Mangas) => void;
  onInspect: (item: Mangas) => void;
}) {
  const hold = useHoldToSelect({ onSelect: () => onInspect(item) });
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`Select ${item.title} from ${source.name}`}
      aria-description="Hold or press Space to view details. Click or press Enter to choose for migration."
      {...hold}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          onChoose(item);
        } else hold.onKeyDown(event);
      }}
      onClick={() => onChoose(item)}
      onDragStart={(event) => event.preventDefault()}
      className="group block w-full cursor-pointer select-none rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      <div className="relative overflow-hidden rounded-xl bg-secondary/50 shadow-sm ring-1 ring-inset ring-foreground/10">
        <Cover
          sourceId={item.source}
          src={item.thumbnail_url ? buildImageProxyUrl(item.thumbnail_url, item.source) : null}
          alt=""
          className="aspect-[2/3] w-full transition-transform duration-200 ease-out group-hover:scale-[1.04]"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between bg-gradient-to-t from-black/80 via-black/35 to-transparent px-2.5 pb-2 pt-8 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
        >
          <span className="rounded-md bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground shadow-sm">
            Select
          </span>
        </div>
      </div>
      <span
        title={item.title}
        className="mt-2 line-clamp-2 text-pretty text-xs font-medium leading-snug text-foreground transition-colors duration-150 group-hover:text-primary sm:text-sm"
      >
        {item.title}
      </span>
    </div>
  );
}

function MigrationResultRail({
  kind,
  source,
  rows,
  onChoose,
  onInspect,
  initialScroll,
}: {
  kind: ContentKind;
  source: SourceLabel;
  rows: Mangas[];
  onChoose: (item: Mangas) => void;
  onInspect: (item: Mangas) => void;
  initialScroll: number;
}) {
  const rail = useRef<HTMLUListElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const updateEdges = () => {
    const element = rail.current;
    if (element)
      setEdges({
        left: element.scrollLeft > 1,
        right: element.scrollLeft + element.clientWidth < element.scrollWidth - 1,
      });
  };
  useEffect(() => {
    if (rail.current) rail.current.scrollLeft = initialScroll;
  }, [initialScroll]);
  useEffect(() => {
    updateEdges();
    window.addEventListener('resize', updateEdges);
    return () => window.removeEventListener('resize', updateEdges);
  }, [rows.length]);
  const move = (direction: number) =>
    rail.current?.scrollBy({
      left: direction * rail.current.clientWidth * 0.8,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
  return (
    <>
      <div className="mb-3.5 flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="truncate text-base font-semibold text-foreground">{source.name}</h3>
          <span className="rounded-full bg-secondary/80 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
            {sourceLanguageName(source.lang)}
          </span>
          <span className="text-xs tabular-nums text-muted-foreground">
            {rows.length} result{rows.length === 1 ? '' : 's'}
          </span>
        </div>
        <div className="flex shrink-0 gap-1">
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-8 rounded-full"
            disabled={!edges.left}
            aria-label={`Previous results from ${source.name}`}
            onClick={() => move(-1)}
          >
            <ChevronLeft size={16} />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-8 rounded-full"
            disabled={!edges.right}
            aria-label={`Next results from ${source.name}`}
            onClick={() => move(1)}
          >
            <ChevronRight size={16} />
          </Button>
        </div>
      </div>
      <ul
        ref={rail}
        data-migration-result-source={source.id}
        tabIndex={0}
        aria-label={`${KIND_META[kind].label} results from ${source.name}`}
        onScroll={updateEdges}
        className="flex snap-x snap-proximity gap-3.5 overflow-x-auto pb-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:gap-4"
      >
        {rows.map((item) => (
          <li key={`${item.source}:${item.id}`} className="w-32 shrink-0 snap-start sm:w-36">
            <MigrationSearchCard
              item={item}
              source={source}
              onChoose={onChoose}
              onInspect={onInspect}
            />
          </li>
        ))}
      </ul>
    </>
  );
}

export function MigrationMatchesStage({
  kind,
  results,
  sources,
  status,
  query,
  hideUnmatched,
  disabled,
  onQuery,
  onSearch,
  onChoose,
  onInspect,
  railScrolls,
  onEdit,
  onRetry,
  onResume,
}: {
  kind: ContentKind;
  results: Mangas[];
  sources: SourceLabel[];
  status: MigrationSearchStatus;
  query: string;
  hideUnmatched: boolean;
  disabled: boolean;
  onQuery: (value: string) => void;
  onSearch: () => void;
  onChoose: (item: Mangas) => void;
  onInspect: (item: Mangas) => void;
  railScrolls: Record<string, number>;
  onEdit: () => void;
  onRetry: () => void;
  onResume: () => void;
}) {
  const label = KIND_META[kind].label.toLowerCase();
  const visible = results.filter((item) => sources.some((source) => source.id === item.source));
  const searchPercent = status.sourceIds.length
    ? Math.round((status.settled.length / status.sourceIds.length) * 100)
    : 0;

  return (
    <>
      <div className="rounded-2xl border border-border/60 bg-surface/50 p-4 shadow-sm sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 data-migration-stage-heading className="text-lg font-semibold tracking-tight">
              Find the replacement
            </h2>
            <p className="mt-1 text-pretty text-sm text-muted-foreground">
              Click a cover to review it for migration. Hold a cover, or press Space, to inspect
              details first.
            </p>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={onEdit}>
            Edit sources &amp; data
          </Button>
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (query.trim() && !disabled) onSearch();
          }}
          className="relative mt-4 flex items-center gap-2 rounded-xl border border-border/80 bg-background p-1.5 pl-3.5 transition-shadow duration-150 focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/25"
        >
          <Search size={17} className="shrink-0 text-muted-foreground" />
          <input
            type="search"
            aria-label={`Search ${label} for migration`}
            placeholder={`Search ${label}…`}
            value={query}
            disabled={disabled}
            onChange={(event) => onQuery(event.target.value)}
            className="h-9 min-w-0 flex-1 bg-transparent px-1 text-sm outline-none"
          />
          <Button
            type="submit"
            size="sm"
            disabled={disabled || !query.trim()}
            className="h-9 rounded-lg px-4"
          >
            Search
          </Button>
        </form>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <div role="status" className="flex flex-wrap items-center gap-2 tabular-nums">
            {status.state === 'searching' && (
              <Loader2 size={14} className="animate-spin text-primary motion-reduce:animate-none" />
            )}
            <span>
              {status.settled.length} of {status.sourceIds.length} sources searched
            </span>
            {visible.length > 0 && (
              <span className="rounded-full bg-primary/10 px-2 py-0.5 font-medium text-primary">
                {visible.length} match{visible.length === 1 ? '' : 'es'}
              </span>
            )}
            {status.failed.length > 0 && (
              <span className="rounded-full bg-destructive/10 px-2 py-0.5 font-medium text-destructive">
                {status.failed.length} unavailable
              </span>
            )}
            {status.state === 'paused' && status.settled.length < status.sourceIds.length && (
              <span>· Search paused</span>
            )}
          </div>
          {status.state === 'searching' && (
            <span className="tabular-nums text-muted-foreground">{searchPercent}%</span>
          )}
        </div>
        {status.state === 'searching' && (
          <div
            aria-hidden="true"
            className="mt-2 h-1 w-full overflow-hidden rounded-full bg-secondary"
          >
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-200 ease-out"
              style={{ width: `${Math.max(8, searchPercent)}%` }}
            />
          </div>
        )}
      </div>

      <div className="mt-5 space-y-4">
        {sources.map((source) => {
          const rows = visible.filter((item) => item.source === source.id);
          const settled = status.settled.includes(source.id);
          const failed = status.failed.includes(source.id);
          if (hideUnmatched && settled && !failed && !rows.length) return null;
          return (
            <section
              key={source.id}
              className="min-w-0 rounded-2xl border border-border/60 bg-surface/40 p-4 shadow-sm sm:p-5"
            >
              {rows.length ? (
                <>
                  <MigrationResultRail
                    kind={kind}
                    source={source}
                    rows={rows}
                    onChoose={onChoose}
                    onInspect={onInspect}
                    initialScroll={railScrolls[source.id] ?? 0}
                  />
                  {failed && (
                    <p className="mt-2 text-xs text-destructive">
                      This source could not be refreshed. Earlier matches are retained; retry
                      unavailable sources below.
                    </p>
                  )}
                </>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <h3 className="truncate text-base font-semibold text-foreground">
                        {source.name}
                      </h3>
                      <span className="rounded-full bg-secondary/80 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                        {sourceLanguageName(source.lang)}
                      </span>
                    </div>
                  </div>
                  {!settled && !failed && status.state === 'searching' ? (
                    <div
                      role="status"
                      aria-label={`Searching ${source.name}`}
                      className="mt-3.5 flex gap-3.5 overflow-hidden"
                    >
                      {[0, 1, 2, 3].map((slot) => (
                        <div key={slot} aria-hidden="true" className="w-32 shrink-0 sm:w-36">
                          <div className="aspect-[2/3] w-full animate-pulse rounded-xl bg-secondary/70" />
                          <div className="mt-2 h-3 w-4/5 animate-pulse rounded bg-secondary/60" />
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div
                      className={`mt-3 flex items-center gap-2 rounded-xl border border-dashed px-4 py-3.5 text-sm ${
                        failed
                          ? 'border-destructive/35 bg-destructive/[0.04] text-destructive'
                          : 'border-border/70 bg-background/40 text-muted-foreground'
                      }`}
                    >
                      {failed ? (
                        <>
                          <AlertCircle size={16} className="shrink-0" />
                          This source could not be searched.
                        </>
                      ) : settled ? (
                        `No matching ${label} found.`
                      ) : (
                        'Search paused. Resume to search this source.'
                      )}
                    </div>
                  )}
                </>
              )}
            </section>
          );
        })}
      </div>

      {!visible.length && status.state !== 'searching' && (
        <p className="mt-6 text-sm text-muted-foreground">
          {status.failed.length === status.sourceIds.length && status.failed.length
            ? 'Sources are unavailable. Retry or choose other sources.'
            : `No matching ${label} found. Try another title or change the selected sources.`}
        </p>
      )}
      {status.state !== 'searching' && (
        <div className="mt-5 flex flex-wrap gap-2.5">
          {status.state === 'paused' && status.settled.length < status.sourceIds.length && (
            <Button type="button" variant="outline" onClick={onResume}>
              Search remaining sources
            </Button>
          )}
          {(status.failed.length > 0 || !visible.length) && (
            <Button
              type="button"
              variant="outline"
              disabled={disabled || !status.sourceIds.length}
              onClick={onRetry}
            >
              <RefreshCw size={14} className="mr-2" />
              {status.failed.length ? 'Retry unavailable sources' : 'Retry search'}
            </Button>
          )}
        </div>
      )}
    </>
  );
}

export function MigrationReviewStage({
  manga,
  originalSource,
  replacementSource,
  selected,
  details,
  originalCount,
  preview,
  matchedCount,
  originalReadCount,
  options,
  transfer,
  error,
  onBack,
  onEdit,
  onRetryPreview,
  onMigrate,
  onLink,
  linking = false,
}: {
  manga: Manga;
  originalSource: string;
  replacementSource: string;
  selected: Mangas;
  details: MangaDetails | null;
  originalCount: number | null;
  preview: MigrationPreviewStatus;
  matchedCount: number;
  originalReadCount: number;
  options: MigrationOptions;
  transfer: MigrationTransferStatus;
  error: string;
  onBack: () => void;
  onEdit: () => void;
  onRetryPreview: () => void;
  onMigrate: () => void;
  /** Keeps this title and reads the match as another source of it, instead of moving. */
  onLink?: () => void;
  linking?: boolean;
}) {
  const saving = transfer.state === 'saving' || linking;
  const meta = metaOf(manga);
  const info = optionInfo(kindOf(manga));
  const units = (count: number) => (count === 1 ? meta.unit : meta.units).toLowerCase();
  const thumbnail = details?.thumbnail_url || selected.thumbnail_url;
  const replacementCover = thumbnail ? buildImageProxyUrl(thumbnail, selected.source) : null;
  const originalCover = manga.thumbnailUrl
    ? buildImageProxyUrl(manga.thumbnailUrl, manga.source)
    : null;
  const fromTotal = originalCount ?? manga.chapters;
  const toTotal = details?.chapters.length ?? null;
  const delta = toTotal !== null ? toTotal - fromTotal : null;

  if (transfer.state === 'success')
    return (
      <section className="relative overflow-hidden rounded-2xl border border-border/60 bg-surface/60 px-6 py-12 text-center shadow-sm">
        <AmbientBackdrop
          src={replacementCover}
          className="pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover opacity-[0.12] blur-3xl saturate-150"
        />
        <div className="relative mx-auto flex max-w-md flex-col items-center">
          <div className="relative">
            <Cover
              sourceId={selected.source}
              src={replacementCover}
              alt=""
              className="aspect-[2/3] w-24 rounded-xl shadow-lg ring-1 ring-inset ring-foreground/15"
            />
            <span className="absolute -bottom-2 -right-2 grid size-9 place-items-center rounded-full border-2 border-background bg-emerald-500 text-white shadow-md">
              <Check size={18} strokeWidth={2.5} />
            </span>
          </div>
          <h2
            tabIndex={-1}
            data-migration-outcome
            className="mt-6 text-balance text-2xl font-semibold tracking-tight"
          >
            Migration complete
          </h2>
          <p role="status" className="mt-2 text-pretty text-sm text-muted-foreground">
            Your selected data is now available on {replacementSource}. The original was removed
            from your library and its downloads were deleted. Its history and progress are retained.
          </p>
          <Button asChild className="mt-6 h-11 px-6">
            <Link href={titleHref({ id: transfer.targetId, kind: manga.kind })}>
              Open migrated title
              <ArrowRight size={16} className="ml-2" />
            </Link>
          </Button>
        </div>
      </section>
    );

  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 data-migration-stage-heading className="text-xl font-semibold tracking-tight">
            Review and migrate
          </h2>
          <p className="mt-1 text-pretty text-sm text-muted-foreground">
            Compare the two editions and confirm what transfers to {replacementSource}.
          </p>
        </div>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="icon" disabled={saving} aria-label="Migration options">
              <MoreVertical size={18} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-52">
            <DropdownMenuItem disabled={saving || preview !== 'ready'} onSelect={onMigrate}>
              <ArrowRight />
              {transfer.state === 'partial' ? 'Retry remaining transfers' : 'Migrate'}
            </DropdownMenuItem>
            {onLink && (
              <DropdownMenuItem disabled={saving || preview !== 'ready'} onSelect={onLink}>
                <Layers />
                Link as another source
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={saving} onSelect={onBack}>
              <Search />
              Change match
            </DropdownMenuItem>
            <DropdownMenuItem disabled={saving} onSelect={onEdit}>
              <Layers />
              Edit sources &amp; data
            </DropdownMenuItem>
            {preview === 'error' && (
              <DropdownMenuItem onSelect={onRetryPreview}>
                <RefreshCw />
                Retry comparison
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild>
              <Link href={titleHref(manga)}>View original {meta.label.toLowerCase()}</Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link href={meta.previewHref(selected.source, selected.id)}>
                View replacement {meta.label.toLowerCase()}
              </Link>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="relative mt-5 overflow-hidden rounded-2xl border border-border/60 bg-surface/60 p-4 shadow-sm sm:p-6">
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 grid grid-cols-2">
          <div className="relative overflow-hidden">
            <AmbientBackdrop
              src={originalCover}
              className="h-full w-full scale-110 object-cover opacity-[0.11] blur-3xl saturate-150"
            />
          </div>
          <div className="relative overflow-hidden">
            <AmbientBackdrop
              src={replacementCover}
              className="h-full w-full scale-110 object-cover opacity-[0.13] blur-3xl saturate-150"
            />
          </div>
        </div>
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-background/55 backdrop-blur-[2px]"
        />

        <div className="relative grid grid-cols-1 items-center gap-4 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] sm:gap-6">
          <div className="flex min-w-0 items-start gap-3.5 rounded-xl border border-border/60 bg-background/75 p-3.5 backdrop-blur-sm">
            <Cover
              sourceId={manga.source}
              src={manga.thumbnailUrl}
              alt=""
              className="aspect-[2/3] w-20 shrink-0 rounded-lg shadow-md ring-1 ring-inset ring-foreground/10 sm:w-24"
            />
            <div className="min-w-0 flex-1">
              <span className="inline-flex rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                From
              </span>
              <h3
                title={manga.title}
                className="mt-2 line-clamp-2 text-balance text-sm font-semibold leading-snug text-foreground sm:text-base"
              >
                {manga.title}
              </h3>
              <p className="mt-1.5 truncate text-xs font-medium text-muted-foreground">
                {originalSource}
              </p>
              <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                {fromTotal} {units(fromTotal)}
              </p>
            </div>
          </div>

          <div className="flex flex-row items-center justify-center gap-2 sm:flex-col">
            <span className="grid size-10 place-items-center rounded-full border border-primary/30 bg-background shadow-sm">
              <ArrowRight
                size={18}
                className="rotate-90 text-primary sm:rotate-0"
                aria-label="Migrates to"
              />
            </span>
            {delta !== null && (
              <span
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold tabular-nums ${
                  delta > 0
                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                    : delta < 0
                      ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                      : 'bg-secondary text-muted-foreground'
                }`}
              >
                {delta > 0 ? `+${delta}` : delta === 0 ? 'Same' : `${delta}`}
              </span>
            )}
          </div>

          <div className="flex min-w-0 items-start gap-3.5 rounded-xl border border-primary/35 bg-background/85 p-3.5 shadow-sm backdrop-blur-sm">
            <Cover
              sourceId={selected.source}
              src={replacementCover}
              alt=""
              className="aspect-[2/3] w-20 shrink-0 rounded-lg shadow-md ring-1 ring-inset ring-primary/25 sm:w-24"
            />
            <div className="min-w-0 flex-1">
              <span className="inline-flex rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-semibold text-primary">
                To
              </span>
              <h3
                title={details?.title ?? selected.title}
                className="mt-2 line-clamp-2 text-balance text-sm font-semibold leading-snug text-foreground sm:text-base"
              >
                {details?.title ?? selected.title}
              </h3>
              <p className="mt-1.5 truncate text-xs font-medium text-foreground/80">
                {replacementSource}
              </p>
              {details && (
                <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                  {details.chapters.length} {units(details.chapters.length)}
                </p>
              )}
            </div>
          </div>
        </div>
      </div>

      {preview === 'loading' && (
        <div
          role="status"
          className="mt-5 flex items-center gap-2.5 rounded-2xl border border-border/60 bg-surface/50 p-5 text-sm text-muted-foreground"
        >
          <Loader2 size={18} className="animate-spin text-primary motion-reduce:animate-none" />
          Loading {units(1)} comparison…
        </div>
      )}
      {preview === 'error' && (
        <div
          role="alert"
          className="mt-5 rounded-2xl border border-destructive/35 bg-destructive/[0.04] p-5 text-sm"
        >
          <p className="text-foreground">{error}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-3"
            onClick={onRetryPreview}
          >
            Retry comparison
          </Button>
        </div>
      )}
      {details && preview === 'ready' && (
        <>
          <section className="mt-5 rounded-2xl border border-border/60 bg-surface/50 p-4 shadow-sm sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-foreground">Transfer summary</h3>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs"
                onClick={onEdit}
              >
                Edit choices
              </Button>
            </div>
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {(Object.keys(info) as Array<keyof MigrationOptions>).map((key) => {
                const enabled = options[key];
                const { label, icon: Icon } = info[key];
                return (
                  <div
                    key={key}
                    className={`flex items-center gap-2.5 rounded-xl border px-3 py-2 text-xs ${
                      enabled
                        ? 'border-primary/25 bg-primary/[0.05] text-foreground'
                        : 'border-border/50 bg-background/40 text-muted-foreground/75'
                    }`}
                  >
                    <Icon
                      size={14}
                      aria-hidden="true"
                      className={
                        enabled ? 'shrink-0 text-primary' : 'shrink-0 text-muted-foreground/60'
                      }
                    />
                    <span className={enabled ? 'font-medium' : 'line-through'}>{label}</span>
                    {enabled && (
                      <Check
                        size={13}
                        aria-hidden="true"
                        className="ml-auto shrink-0 text-primary"
                      />
                    )}
                  </div>
                );
              })}
            </div>
            {!Object.values(options).some(Boolean) && (
              <p className="mt-3 text-xs text-muted-foreground">
                Add the replacement title without copying extra data.
              </p>
            )}
            {options.read && (
              <p className="mt-3 rounded-xl bg-background/70 px-3.5 py-2.5 text-pretty text-xs leading-relaxed text-muted-foreground tabular-nums">
                {originalReadCount === 0
                  ? `You haven't finished any ${units(0)} of the original yet, so there is no completed progress to carry over.`
                  : `${matchedCount} replacement ${units(matchedCount)} will keep completed progress from ${originalReadCount} ${meta.pastVerb.toLowerCase()} ${units(originalReadCount)}. ${meta.units} absent from the replacement are skipped.`}
              </p>
            )}
            {fromTotal > details.chapters.length && (
              <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-3.5 py-2.5 text-xs text-amber-700 dark:text-amber-300">
                <AlertCircle size={15} className="mt-0.5 shrink-0" aria-hidden="true" />
                <p className="text-pretty leading-relaxed tabular-nums">
                  The replacement lists {fromTotal - details.chapters.length} fewer{' '}
                  {units(fromTotal - details.chapters.length)} than the original.
                  {meta.showMangaCredits &&
                    ' Different scanlation groups and split chapters often account for this.'}
                </p>
              </div>
            )}
          </section>

          {transfer.state === 'partial' && (
            <div
              role="alert"
              className="mt-4 flex gap-3 rounded-2xl border border-destructive/35 bg-destructive/5 p-4"
            >
              <AlertCircle size={18} className="mt-0.5 shrink-0 text-destructive" />
              <div>
                <p className="text-sm font-semibold">Some data still needs to transfer</p>
                <p className="mt-1 text-pretty text-xs text-muted-foreground">{transfer.message}</p>
              </div>
            </div>
          )}

          <div
            data-action-bar
            className="sticky bottom-3 z-20 mt-8 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/70 bg-background/90 px-4 py-3 shadow-lg shadow-black/10 backdrop-blur-md"
          >
            <p role="status" className="min-w-0 flex-1 text-pretty text-xs text-muted-foreground">
              {transfer.state === 'saving'
                ? transfer.label
                : linking
                  ? 'Linking this source…'
                  : 'Migrating moves this title to the new source and removes the original. Linking keeps both.'}
            </p>
            <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
              {onLink && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={saving || preview !== 'ready'}
                  onClick={onLink}
                  title={`Keep this title, and ${meta.verb.toLowerCase()} ${units(0)} it lacks from this source`}
                  className="h-10 flex-1 gap-2 sm:flex-none"
                >
                  {linking ? (
                    <Loader2 size={15} className="animate-spin motion-reduce:animate-none" />
                  ) : (
                    <Layers size={15} />
                  )}
                  Link as another source
                </Button>
              )}
              <Button
                type="button"
                disabled={saving}
                onClick={onMigrate}
                className="h-10 flex-1 gap-2 px-5 sm:min-w-36 sm:flex-none"
              >
                {saving ? (
                  <>
                    <Loader2 size={15} className="animate-spin motion-reduce:animate-none" />
                    Migrating…
                  </>
                ) : transfer.state === 'partial' ? (
                  'Retry remaining transfers'
                ) : (
                  <>
                    Migrate
                    <ArrowRight size={15} />
                  </>
                )}
              </Button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
