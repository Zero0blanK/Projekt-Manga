'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import type { MangaChapterRecord } from '@projekt-manga/api-client';
import {
  ArrowDownNarrowWide,
  ArrowUpWideNarrow,
  Check,
  Film,
  Grid3x3,
  Images,
  List,
  ListVideo,
  Play,
  Search,
} from 'lucide-react';
import { Cover } from '@/components/cover';
import { EmptyState } from '@/components/media';
import { SelectMenu } from '@/components/ui/select-menu';
import type { Manga } from '@/lib/manga-data';
import { useProfilePreference } from '@/lib/profile-preferences';
import { cn } from '@/lib/utils';
import { formatPlaybackTime } from '@/lib/watch';
import {
  EPISODE_CHUNK_SIZE,
  buildWatchHref,
  chunkEpisodes,
  episodeLabel,
  episodeProgress,
  extraEpisodeName,
  findChunkIndexForEpisode,
  findEpisodeByNumber,
  parseEpisodeViewMode,
  type EpisodeSortOrder,
  type EpisodeViewMode,
} from './watch-helpers';

export interface WatchEpisodeRailProps {
  manga: Manga;
  episodes: MangaChapterRecord[] | null;
  currentEpisodeId: string | undefined;
  onJumpToEpisode: (episode: MangaChapterRecord) => void;
  /** Preserves origin query param (e.g. `from=preview`) when switching episodes. */
  from?: string | null;
  /** Theater mode: the rail sits under the player instead of beside it. */
  below?: boolean;
  /** Scrolls away with the page instead of sticking beside the player. */
  unpinned?: boolean;
  /** Pinned under the list, e.g. when the next episode airs. */
  footer?: ReactNode;
}

const VIEW_MODES: ReadonlyArray<{
  mode: EpisodeViewMode;
  label: string;
  short: string;
  icon: typeof List;
}> = [
  { mode: 'list', label: 'List view', short: 'List', icon: List },
  { mode: 'compact', label: 'Compact view', short: 'Compact', icon: Grid3x3 },
  { mode: 'grid', label: 'Grid view', short: 'Grid', icon: Images },
];

export function WatchEpisodeRail({
  manga,
  episodes,
  currentEpisodeId,
  onJumpToEpisode,
  from,
  below,
  unpinned,
  footer,
}: WatchEpisodeRailProps) {
  const [viewMode, setViewMode] = useProfilePreference<EpisodeViewMode>(
    'watch-episode-view',
    parseEpisodeViewMode,
    'list',
  );
  const viewIndex = Math.max(
    0,
    VIEW_MODES.findIndex((view) => view.mode === viewMode),
  );
  const currentView = VIEW_MODES[viewIndex]!;
  const nextView = VIEW_MODES[(viewIndex + 1) % VIEW_MODES.length]!;
  const [sortOrder, setSortOrder] = useState<EpisodeSortOrder>('asc');
  const [jumpValue, setJumpValue] = useState('');
  const [jumpNotice, setJumpNotice] = useState<string | null>(null);

  const chunks = useMemo(
    () => (episodes ? chunkEpisodes(episodes, EPISODE_CHUNK_SIZE) : []),
    [episodes],
  );
  const activeChunkForCurrent = useMemo(
    () => findChunkIndexForEpisode(chunks, currentEpisodeId),
    [chunks, currentEpisodeId],
  );
  const [selectedChunk, setSelectedChunk] = useState<number>(activeChunkForCurrent);

  useEffect(() => {
    setSelectedChunk(activeChunkForCurrent);
  }, [activeChunkForCurrent, currentEpisodeId]);

  const safeChunkIndex = chunks.length > 0 ? Math.min(selectedChunk, chunks.length - 1) : 0;

  const visibleEpisodes = useMemo(() => {
    const base = chunks[safeChunkIndex]?.episodes ?? [];
    return sortOrder === 'asc' ? base : [...base].reverse();
  }, [chunks, safeChunkIndex, sortOrder]);

  const listContainerRef = useRef<HTMLDivElement>(null);
  const currentRef = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    const container = listContainerRef.current;
    const item = currentRef.current;
    if (!container || !item || container.scrollHeight <= container.clientHeight) return;
    // Scroll only the rail's own list — never the outer window (in theater mode and on
    // narrow screens the rail sits below the player, so scrollIntoView yanks the page down).
    const containerRect = container.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    const itemTop = itemRect.top - containerRect.top + container.scrollTop;
    const itemBottom = itemTop + itemRect.height;
    if (itemTop < container.scrollTop) {
      container.scrollTop = itemTop;
    } else if (itemBottom > container.scrollTop + container.clientHeight) {
      container.scrollTop = itemBottom - container.clientHeight;
    }
  }, [currentEpisodeId, viewMode, safeChunkIndex]);

  const handleJumpSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!episodes || !jumpValue.trim()) return;
    const match = findEpisodeByNumber(episodes, jumpValue);
    if (match) {
      setJumpValue('');
      setJumpNotice(null);
      onJumpToEpisode(match);
    } else {
      setJumpNotice(`Episode "${jumpValue.trim()}" not found.`);
    }
  };

  const showRangePicker = (episodes?.length ?? 0) > EPISODE_CHUNK_SIZE;

  return (
    <nav
      aria-label="Episodes"
      className={cn(
        'flex flex-col overflow-hidden rounded-2xl border border-border/50 bg-card/60 backdrop-blur',
        below
          ? 'max-h-[32rem]'
          : unpinned
            ? 'lg:max-h-[38rem]'
            : 'lg:sticky lg:top-20 lg:max-h-[calc(100vh-6rem)] lg:self-start',
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/50 px-3.5 py-2.5">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <ListVideo className="h-4 w-4 text-muted-foreground" aria-hidden />
          <span>Episodes</span>
          {episodes && (
            <span className="font-normal tabular-nums text-muted-foreground">
              {episodes.length}
            </span>
          )}
        </h2>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'))}
            aria-label={sortOrder === 'asc' ? 'Sort newest first' : 'Sort oldest first'}
            title={sortOrder === 'asc' ? 'Oldest first' : 'Newest first'}
            className="inline-flex min-h-10 items-center gap-1 rounded-xl border border-border/60 bg-background/60 px-2.5 text-xs font-medium text-foreground transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            {sortOrder === 'asc' ? (
              <ArrowDownNarrowWide className="h-4 w-4" aria-hidden />
            ) : (
              <ArrowUpWideNarrow className="h-4 w-4" aria-hidden />
            )}
            <span className="hidden sm:inline">{sortOrder === 'asc' ? 'Oldest' : 'Newest'}</span>
          </button>

          <button
            type="button"
            onClick={() => setViewMode(nextView.mode)}
            aria-label={`Episode view: ${currentView.label}. Switch to ${nextView.label}`}
            title={`${currentView.label} (switch to ${nextView.label.toLowerCase()})`}
            className="inline-flex min-h-10 items-center gap-1 rounded-xl border border-border/60 bg-background/60 px-2.5 text-xs font-medium text-foreground transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <currentView.icon className="h-4 w-4" aria-hidden />
            <span className="hidden sm:inline">{currentView.short}</span>
          </button>
        </div>
      </div>

      {episodes && episodes.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-b border-border/50 px-3 py-2.5">
          {showRangePicker && (
            <SelectMenu
              label="Episode range"
              value={String(safeChunkIndex)}
              onChange={(value) => setSelectedChunk(Number(value))}
              options={chunks.map((chunk) => ({
                value: String(chunk.index),
                label: chunk.label,
              }))}
              className="h-10 min-h-10 min-w-28 flex-1 rounded-xl"
            />
          )}

          <form onSubmit={handleJumpSubmit} className="relative flex-1 min-w-32">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <input
              type="text"
              inputMode="decimal"
              value={jumpValue}
              onChange={(event) => {
                setJumpValue(event.target.value);
                if (jumpNotice) setJumpNotice(null);
              }}
              placeholder="Jump to ep…"
              aria-label="Jump to episode number"
              className="h-10 min-h-10 w-full rounded-xl border border-border/60 bg-background/80 pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground outline-none transition focus:border-primary/60 focus:ring-2 focus:ring-primary/20"
            />
          </form>

          {jumpNotice && (
            <p role="status" className="w-full text-xs text-destructive">
              {jumpNotice}
            </p>
          )}
        </div>
      )}

      <div
        ref={listContainerRef}
        className="min-h-0 flex-1 max-h-[60vh] overflow-y-auto p-2 lg:max-h-none"
      >
        {!episodes ? (
          <ol className="space-y-1">
            {Array.from({ length: 8 }, (_, item) => (
              <li key={item} aria-hidden className="h-12 animate-pulse rounded-xl bg-muted" />
            ))}
          </ol>
        ) : episodes.length === 0 ? (
          <EmptyState
            icon={Film}
            description="No episodes available yet."
            className="border-0 py-8"
          />
        ) : viewMode === 'compact' ? (
          <ol className="grid grid-cols-5 gap-1.5 sm:grid-cols-6 lg:grid-cols-5 xl:grid-cols-6">
            {visibleEpisodes.map((item) => {
              const playing = item.id === currentEpisodeId;
              const progress = episodeProgress(item);
              const titleText = extraEpisodeName(item)
                ? `${episodeLabel(item)} · ${extraEpisodeName(item)}`
                : episodeLabel(item);
              return (
                <li key={item.id}>
                  <Link
                    ref={playing ? currentRef : undefined}
                    href={buildWatchHref(manga.id, item.id, from)}
                    replace
                    title={titleText}
                    aria-current={playing ? 'true' : undefined}
                    className={cn(
                      'relative flex min-h-10 flex-col items-center justify-center overflow-hidden rounded-xl border text-xs font-semibold tabular-nums transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                      playing
                        ? 'border-primary bg-primary text-primary-foreground shadow-sm'
                        : item.is_read
                          ? 'border-border/40 bg-muted/60 text-muted-foreground hover:bg-accent hover:text-foreground'
                          : 'border-border/60 bg-background/60 text-foreground hover:bg-accent',
                    )}
                  >
                    <span className="flex items-center gap-0.5">
                      {playing && <Play className="h-3 w-3 fill-current" aria-hidden />}
                      <span>{item.chapter_number}</span>
                    </span>
                    {playing && <span className="sr-only">Playing</span>}
                    {item.is_read && !playing && (
                      <Check
                        className="absolute right-1 top-1 h-2.5 w-2.5 text-muted-foreground"
                        aria-label="Watched"
                      />
                    )}
                    {progress > 0 && progress < 1 && (
                      <span
                        aria-hidden
                        className="absolute inset-x-1 bottom-1 h-0.5 overflow-hidden rounded-full bg-muted"
                      >
                        <span
                          className={cn(
                            'block h-full',
                            playing ? 'bg-primary-foreground' : 'bg-primary',
                          )}
                          style={{ width: `${Math.round(progress * 100)}%` }}
                        />
                      </span>
                    )}
                  </Link>
                </li>
              );
            })}
          </ol>
        ) : viewMode === 'grid' ? (
          <ol className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-2">
            {visibleEpisodes.map((item) => {
              const playing = item.id === currentEpisodeId;
              const progress = episodeProgress(item);
              const extra = extraEpisodeName(item);
              return (
                <li key={item.id}>
                  <Link
                    ref={playing ? currentRef : undefined}
                    href={buildWatchHref(manga.id, item.id, from)}
                    replace
                    aria-current={playing ? 'true' : undefined}
                    className={cn(
                      'group flex flex-col overflow-hidden rounded-xl border p-1.5 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                      playing
                        ? 'border-primary bg-primary/10'
                        : 'border-border/50 bg-background/40 hover:bg-accent',
                    )}
                  >
                    <div className="relative overflow-hidden rounded-lg">
                      <Cover
                        src={manga.thumbnailUrl}
                        alt={extra ?? episodeLabel(item)}
                        sourceId={manga.source}
                        mangaId={manga.id}
                        className="aspect-video w-full"
                        rounded="rounded-lg"
                      />
                      <span className="absolute left-1.5 top-1.5 inline-flex items-center gap-1 rounded-md bg-black/75 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-white backdrop-blur-sm">
                        EP {item.chapter_number}
                      </span>
                      {playing ? (
                        <span className="absolute right-1.5 top-1.5 inline-flex items-center gap-0.5 rounded-md bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground">
                          <Play className="h-2.5 w-2.5 fill-current" aria-hidden />
                          Playing
                        </span>
                      ) : item.is_read ? (
                        <span className="absolute right-1.5 top-1.5 grid h-5 w-5 place-items-center rounded-full bg-black/75 text-white backdrop-blur-sm">
                          <Check className="h-3 w-3" aria-label="Watched" />
                        </span>
                      ) : null}
                      {progress > 0 && progress < 1 && (
                        <span aria-hidden className="absolute inset-x-0 bottom-0 h-1 bg-black/50">
                          <span
                            className="block h-full bg-primary"
                            style={{ width: `${Math.round(progress * 100)}%` }}
                          />
                        </span>
                      )}
                    </div>
                    <span
                      className={cn(
                        'mt-1.5 line-clamp-2 text-xs leading-snug',
                        playing
                          ? 'font-semibold text-foreground'
                          : item.is_read
                            ? 'text-muted-foreground'
                            : 'text-foreground',
                      )}
                    >
                      {extra ?? episodeLabel(item)}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ol>
        ) : (
          <ol className="space-y-0.5">
            {visibleEpisodes.map((item) => {
              const playing = item.id === currentEpisodeId;
              const progress = episodeProgress(item);
              const extra = extraEpisodeName(item);
              return (
                <li key={item.id}>
                  <Link
                    ref={playing ? currentRef : undefined}
                    href={buildWatchHref(manga.id, item.id, from)}
                    replace
                    aria-current={playing ? 'true' : undefined}
                    className={cn(
                      'group relative flex min-h-12 items-center gap-3 overflow-hidden rounded-xl px-3 py-2.5 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                      playing ? 'bg-primary/10' : 'hover:bg-accent',
                    )}
                  >
                    <span
                      className={cn(
                        'grid h-8 w-8 shrink-0 place-items-center rounded-lg text-xs font-semibold tabular-nums',
                        playing
                          ? 'bg-primary text-primary-foreground'
                          : item.is_read
                            ? 'bg-muted text-muted-foreground'
                            : 'bg-muted text-foreground',
                      )}
                    >
                      {playing ? (
                        <Play className="h-3.5 w-3.5 fill-current" aria-hidden />
                      ) : (
                        item.chapter_number
                      )}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span
                        className={cn(
                          'block truncate text-sm',
                          playing ? 'font-semibold' : item.is_read && 'text-muted-foreground',
                        )}
                      >
                        {extra ?? episodeLabel(item)}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {playing
                          ? 'Now playing'
                          : item.is_read
                            ? 'Watched'
                            : item.last_position_sec
                              ? `${formatPlaybackTime(item.last_position_sec)} watched`
                              : extra && episodeLabel(item)}
                      </span>
                    </span>
                    {playing ? (
                      <span className="shrink-0 rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-primary">
                        Playing
                      </span>
                    ) : item.is_read ? (
                      <Check
                        className="h-4 w-4 shrink-0 text-muted-foreground"
                        aria-label="Watched"
                      />
                    ) : null}
                    {progress > 0 && progress < 1 && (
                      <span
                        aria-hidden
                        className="absolute inset-x-3 bottom-1 h-0.5 overflow-hidden rounded-full bg-muted"
                      >
                        <span
                          className="block h-full bg-primary"
                          style={{ width: `${Math.round(progress * 100)}%` }}
                        />
                      </span>
                    )}
                  </Link>
                </li>
              );
            })}
          </ol>
        )}
      </div>
      {footer && (
        <div className="border-t border-border/50 px-3.5 py-2.5 text-center text-xs text-muted-foreground">
          {footer}
        </div>
      )}
    </nav>
  );
}
