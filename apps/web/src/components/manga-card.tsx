'use client';

import { memo } from 'react';
import { useRouter } from 'next/navigation';
import { authorLine, type Manga } from '@/lib/manga-data';
import { Cover } from '@/components/cover';
import { PosterCard } from '@/components/media';
import { metaOf, titleHref } from '@/lib/content-kinds';
import { useSetting } from '@/lib/app-store';
import { Download } from 'lucide-react';
import { useHoldToSelect } from '@/hooks/use-hold-to-select';
import {
  COVER_BADGE_POSITION_SETTING,
  COVER_BADGE_STYLE_SETTING,
  DEFAULT_COVER_BADGE_POSITION,
  DEFAULT_COVER_BADGE_STYLE,
  DOWNLOAD_BADGE_SETTING,
  coverCorner,
  plural,
  resolveBadgePosition,
  resolveBadgeStyle,
  type CoverBadgePosition,
  type CoverBadgeStyle,
} from '@/lib/cover-badges';

type CoverCounts = {
  position: CoverBadgePosition;
  style: CoverBadgeStyle;
  /** 0 when hidden: none unread, turned off, or not in the library. */
  unread: number;
  /** 0 when hidden: none downloaded, or turned off (off by default). */
  downloads: number;
  /** Chapters the title has; null when that count is turned off. */
  total: number | null;
  /** "chapter" or "episode", and "unread" or "unwatched", for the words beside the counts. */
  unit: string;
  unreadWord: string;
};

/** The counts a cover shows, as Settings > Appearance has them. */
function useCoverCounts(manga: Manga, downloadCount: number, enabled = true): CoverCounts {
  const totalEnabled = useSetting('showChapterBadge', true) !== false;
  const unreadEnabled = useSetting('showUnreadBadge', true) !== false;
  const downloadsEnabled = useSetting(DOWNLOAD_BADGE_SETTING, false) === true;
  const position = resolveBadgePosition(
    useSetting(COVER_BADGE_POSITION_SETTING, DEFAULT_COVER_BADGE_POSITION),
  );
  const style = resolveBadgeStyle(useSetting(COVER_BADGE_STYLE_SETTING, DEFAULT_COVER_BADGE_STYLE));
  // progress is a read/total ratio, so the remainder is what's left unread.
  const unread = Math.max(0, manga.chapters - Math.round((manga.progress ?? 0) * manga.chapters));
  return {
    position,
    style,
    unread: enabled && unreadEnabled && manga.inLibrary ? unread : 0,
    downloads: enabled && downloadsEnabled ? downloadCount : 0,
    total: enabled && totalEnabled ? manga.chapters : null,
    unit: metaOf(manga).unit.toLowerCase(),
    unreadWord: metaOf(manga).unreadLabel.toLowerCase(),
  };
}

const hasCounts = (counts: CoverCounts) =>
  counts.unread > 0 || counts.downloads > 0 || counts.total !== null;

function countsLabel(counts: CoverCounts): string {
  return [
    counts.unread > 0 && `${plural(counts.unread, `${counts.unreadWord} ${counts.unit}`)}`,
    counts.downloads > 0 && `${plural(counts.downloads, `downloaded ${counts.unit}`)}`,
    counts.total !== null && `${plural(counts.total, counts.unit)} in all`,
  ]
    .filter(Boolean)
    .join(', ');
}

/**
 * The counts in a corner of the cover. Joined (the default): one block,
 * a coloured segment per count, numbers only: downloaded, then unread, then the
 * chapter count. Pills: a separate chip for each, with its words.
 */
function CoverBadges({ counts }: { counts: CoverCounts }) {
  const label = countsLabel(counts);
  const others = counts.unread > 0 || counts.downloads > 0;
  if (counts.style === 'pills') {
    return (
      <div
        role="img"
        aria-label={label}
        title={label}
        className="flex shrink-0 flex-wrap items-center gap-1.5"
      >
        {counts.downloads > 0 && (
          <span
            aria-hidden
            className={`items-center gap-1 whitespace-nowrap rounded-full bg-foreground px-2 py-0.5 text-[10px] font-semibold text-background ${counts.unread > 0 ? 'hidden @[12rem]:flex' : 'flex'}`}
          >
            <Download size={10} /> {counts.downloads}
          </span>
        )}
        {counts.unread > 0 && (
          <span
            aria-hidden
            className="whitespace-nowrap rounded-full bg-black/75 px-2 py-0.5 text-[10px] font-semibold text-white"
          >
            {counts.unread} unread
          </span>
        )}
        {counts.total !== null && (
          <span
            aria-hidden
            className={`whitespace-nowrap rounded-full bg-primary px-2 py-0.5 text-[10px] font-semibold text-primary-foreground shadow-glow ${others ? 'hidden @[14rem]:block' : ''}`}
          >
            {counts.total} {counts.unit === 'episode' ? 'ep' : 'ch'}
          </span>
        )}
      </div>
    );
  }
  const segment = 'px-1.5 py-1 tabular-nums';
  return (
    <div
      role="img"
      aria-label={label}
      title={label}
      className="flex shrink-0 overflow-hidden rounded-md text-[10px] font-bold leading-none shadow-md"
    >
      {counts.downloads > 0 && (
        <span aria-hidden className={`${segment} bg-foreground text-background`}>
          {counts.downloads}
        </span>
      )}
      {counts.unread > 0 && (
        <span aria-hidden className={`${segment} bg-primary text-primary-foreground`}>
          {counts.unread}
        </span>
      )}
      {counts.total !== null && (
        <span
          aria-hidden
          className={`${segment} bg-black/75 font-semibold text-white ${others ? 'hidden @[10rem]:block' : ''}`}
        >
          {counts.total} {counts.unit === 'episode' ? 'ep' : 'ch'}
        </span>
      )}
    </div>
  );
}

/** The counts as a line of text, for "Under the title". */
function CoverCountsLine({ counts, onCover }: { counts: CoverCounts; onCover: boolean }) {
  if (!hasCounts(counts)) return null;
  const parts = [
    counts.unread > 0 && (
      <span key="unread" className={onCover ? 'text-white' : 'text-primary'}>
        {counts.unread} unread
      </span>
    ),
    counts.downloads > 0 && (
      <span key="downloads" className="inline-flex items-center gap-0.5">
        <Download size={10} aria-hidden /> {counts.downloads}
      </span>
    ),
    counts.total !== null && (
      <span key="total">
        {counts.total} {counts.unit === 'episode' ? 'ep' : 'ch'}
      </span>
    ),
  ].filter(Boolean);
  const label = countsLabel(counts);
  return (
    <p
      aria-label={label}
      title={label}
      className={`mt-0.5 flex items-center gap-1.5 truncate text-[11px] font-medium ${onCover ? 'text-white/75' : 'text-muted-foreground'}`}
    >
      {parts.map((part, index) => (
        <span key={index} aria-hidden className="inline-flex items-center gap-1.5">
          {index > 0 && <span className="opacity-50">·</span>}
          {part}
        </span>
      ))}
    </p>
  );
}

export const MangaCover = memo(function MangaCover({
  manga,
  chapterBadge = true,
  statusBadge = true,
  downloaded = false,
  downloadCount = 0,
  titleOnCover = false,
  countsBelowTitle = false,
}: {
  manga: Manga;
  /** Has downloaded chapters, so it can still be read without a connection. */
  downloaded?: boolean;
  /** Downloaded chapters, for the count (Settings > Appearance, off by default). */
  downloadCount?: number;
  /** Pass false where the status already sits beside the title, so a screen reader
   * doesn't announce it twice. */
  statusBadge?: boolean;
  /** Callers that never want the counts (hero, cover dialog) pass false; when true they
   * still follow Settings > Appearance > Cover badges. */
  chapterBadge?: boolean;
  /** The compact grid's title sits over the bottom of the cover. */
  titleOnCover?: boolean;
  /** The card shows the counts under its title instead. */
  countsBelowTitle?: boolean;
}) {
  const counts = useCoverCounts(manga, downloadCount, chapterBadge);
  const corner =
    countsBelowTitle || !hasCounts(counts) ? null : coverCorner(counts.position, { titleOnCover });
  const top = corner === 'top-left' || corner === 'top-right';
  const right = corner === 'top-right' || corner === 'bottom-right';
  const badges = corner ? <CoverBadges counts={counts} /> : null;
  // The offline icon says the same as a download count, so it gives way to one.
  const showOffline = downloaded && counts.downloads === 0;
  return (
    // A size container: the chips follow the cover's own width, not the window's. A cover
    // is narrow on a wide window too, e.g. with the Recently Updated rail open.
    <div className="@container relative aspect-[2/3] w-full overflow-hidden rounded-xl shadow-cover">
      <Cover
        sourceId={manga.source}
        mangaId={manga.id}
        src={manga.thumbnailUrl}
        alt={manga.title}
        rounded="rounded-xl"
        className="absolute inset-0 h-full w-full"
      />
      {/* Scrim only when top badges are shown, so bare covers stay full brightness. */}
      {(statusBadge || (corner && top)) && (
        <div className="pointer-events-none absolute inset-0 bg-linear-to-b from-black/50 via-transparent to-transparent" />
      )}
      {showOffline && (
        <div
          role="img"
          className={`absolute bottom-2 grid size-6 place-items-center rounded-full bg-black/75 text-white ${corner === 'bottom-right' ? 'left-2' : 'right-2'}`}
          title={`Has downloaded ${metaOf(manga).units.toLowerCase()}`}
          aria-label={`Has downloaded ${metaOf(manga).units.toLowerCase()}`}
        >
          <Download size={13} aria-hidden="true" />
        </div>
      )}

      <div className="absolute inset-x-0 top-0 flex items-start gap-1.5 p-2 @[11rem]:p-3">
        {top && !right && badges}
        {/* On a narrow cover the status gives way to counts on the same row. */}
        {statusBadge && (
          <div
            // Shown only where it fits whole: cut to "ONGOI…" it says nothing. A small cover
            // (the Continue card's) has no room for it; beside the count chips it needs more.
            className={`min-w-0 truncate rounded-md bg-black/65 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-white/95 ${top && !right ? 'ml-auto' : ''} ${top ? 'hidden @[12rem]:block' : 'hidden @[7rem]:block'}`}
          >
            {manga.status}
          </div>
        )}
        {top && right && <div className="ml-auto flex shrink-0">{badges}</div>}
      </div>
      {corner && !top && (
        <div className={`absolute bottom-0 p-2 @[11rem]:p-3 ${right ? 'right-0' : 'left-0'}`}>
          {badges}
        </div>
      )}
    </div>
  );
});

export const MangaCard = memo(function MangaCard({
  manga,
  selected = false,
  selectionMode = false,
  onSelect,
  onOpenActions,
  compact = false,
  downloaded = false,
  downloadCount = 0,
  priority = false,
}: {
  manga: Manga;
  downloaded?: boolean;
  /** Downloaded chapters, for the count (Settings > Appearance, off by default). */
  downloadCount?: number;
  selected?: boolean;
  selectionMode?: boolean;
  onSelect?: () => void;
  onOpenActions?: () => void;
  /** The compact grid: the title sits on the cover instead of below it. */
  compact?: boolean;
  /** Above-the-fold cards decode eagerly on launch instead of waiting for lazy loading. */
  priority?: boolean;
}) {
  const hold = useHoldToSelect({ onSelect: () => onSelect?.(), disabled: !onSelect });
  const router = useRouter();
  const counts = useCoverCounts(manga, downloadCount);
  const countsBelow = counts.position === 'below-title';
  const meta = metaOf(manga);
  const KindIcon = meta.icon;
  const corner =
    countsBelow || !hasCounts(counts)
      ? null
      : coverCorner(counts.position, { titleOnCover: compact });
  const top = corner === 'top-left' || corner === 'top-right';
  const right = corner === 'top-right' || corner === 'bottom-right';
  const badges = corner ? <CoverBadges counts={counts} /> : null;
  const showOffline = downloaded && counts.downloads === 0;
  // A title with progress under way offers to continue it straight from the cover.
  const resumeHref =
    manga.currentChapter !== undefined
      ? meta.resumeHref(manga.id, { unit: manga.currentChapter, page: manga.currentPage })
      : null;

  return (
    <PosterCard
      href={titleHref(manga)}
      title={manga.title}
      coverSrc={manga.thumbnailUrl}
      sourceId={manga.source}
      mangaId={manga.id}
      priority={priority}
      compact={compact}
      subtitle={!compact && meta.showMangaCredits && manga.authors ? authorLine(manga) : undefined}
      belowTitle={countsBelow ? <CoverCountsLine counts={counts} onCover={compact} /> : undefined}
      className={onSelect ? 'select-none touch-pan-y' : undefined}
      onClick={(event) => {
        if (selectionMode) {
          event.preventDefault();
          onSelect?.();
        }
      }}
      onContextMenu={(event) => {
        if (onOpenActions) {
          event.preventDefault();
          onOpenActions();
        }
      }}
      linkProps={{
        ...hold,
        onPointerDown: (event) => {
          hold.onPointerDown(event);
          if (onSelect && event.pointerType !== 'mouse') event.stopPropagation();
        },
        onDragStart: (event) => {
          if (onSelect) event.preventDefault();
        },
        'data-library-selection': manga.id,
        'aria-label': onSelect
          ? `${manga.title}${selected ? ', selected' : ', hold or press Space to select'}`
          : undefined,
      }}
      overlay={
        <>
          <div className="pointer-events-none absolute inset-0 bg-linear-to-b from-black/50 via-transparent to-transparent" />
          {showOffline && (
            <div
              role="img"
              className={`absolute bottom-2 grid size-6 place-items-center rounded-full bg-black/75 text-white ${corner === 'bottom-right' ? 'left-2' : 'right-2'}`}
              title={`Has downloaded ${meta.units.toLowerCase()}`}
              aria-label={`Has downloaded ${meta.units.toLowerCase()}`}
            >
              <Download size={13} aria-hidden="true" />
            </div>
          )}
          <div className="absolute inset-x-0 top-0 flex items-start gap-1.5 p-2 @[11rem]:p-3">
            {top && !right && badges}
            <div
              className={`min-w-0 truncate rounded-md bg-black/65 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-white/95 ${top && !right ? 'ml-auto' : ''} ${top ? 'hidden @[12rem]:block' : 'hidden @[7rem]:block'}`}
            >
              {manga.status}
            </div>
            {top && right && <div className="ml-auto flex shrink-0">{badges}</div>}
          </div>
          {corner && !top && (
            <div className={`absolute bottom-0 p-2 @[11rem]:p-3 ${right ? 'right-0' : 'left-0'}`}>
              {badges}
            </div>
          )}
          {selected && (
            <div className="pointer-events-none absolute inset-0 rounded-xl bg-primary/25 ring-2 ring-primary" />
          )}
          <div className="pointer-events-none absolute inset-0 rounded-xl ring-1 ring-white/5 transition group-hover:ring-primary/50" />
          <div className="absolute inset-0 flex items-center justify-center opacity-0 transition group-hover:opacity-100 group-focus-visible:opacity-100">
            {resumeHref && !selectionMode ? (
              <span
                data-continue-reading
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  router.push(resumeHref);
                }}
                className="flex cursor-pointer items-center gap-2 rounded-full bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground shadow"
              >
                <KindIcon className="h-3.5 w-3.5" />{' '}
                {meta.resumeLabel({ unit: manga.currentChapter })}
              </span>
            ) : (
              <div className="flex items-center gap-2 rounded-full bg-background/95 px-3 py-1.5 text-xs font-medium text-foreground shadow-sm">
                <KindIcon className="h-3.5 w-3.5" /> {meta.verb}
              </div>
            )}
          </div>
        </>
      }
    />
  );
});
