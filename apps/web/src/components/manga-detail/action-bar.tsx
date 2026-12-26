'use client';

import { useEffect, useState, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { kindOf, metaOf } from '@/lib/content-kinds';
import { toast } from '@/hooks/use-toast';
import { toastWithUndo } from '@/lib/undo-toast';
import { actions, useAppState, type ShelfStatus } from '@/lib/app-store';
import { categoriesForKind, categoryMembersForKind } from '@/lib/category-names';
import {
  SHELF_LABEL_OVERRIDES_SETTING,
  parseShelfLabelOverrides,
  shelfDisplayLabel,
  visibleShelvesForKind,
} from '@/lib/category-preferences';
import { fileAddedTitle } from '@/lib/discover-actions';
import {
  applyLibraryAction,
  libraryActions,
  setTitleInLibrary,
  useLibraryState,
} from '@/lib/library-store';
import { fromMangaDetails, resumePosition, type Manga } from '@/lib/manga-data';
import {
  getMangaChapters,
  pendingProgressWrites,
  getMangaDetailsById,
  usesLocalFirstDataSync,
  initiateDownload,
  cancelDownload,
  type MangaChapterRecord,
} from '@projekt-manga/api-client';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Play, Bookmark, BookPlus, Share2, Download, ChevronDown, Check } from 'lucide-react';
import { refreshDownloads as refreshDownloadStore } from '@/components/downloads/row-data';
import { TrackerLinkButton } from '@/components/manga-detail/tracker-link-button';
import { shareSourceMangaLink } from '@/lib/source-url';
import { reportError } from '@/lib/report-error';
import { SourceSwitch } from './source-switch';
import { invalidateDownloads, useDownloads } from '@/lib/shared-queries';

function ContinueReadingLink({ manga }: { manga: Manga }) {
  const [localPosition, setLocalPosition] = useState<Manga | null>(null);
  useEffect(() => {
    if (!usesLocalFirstDataSync()) {
      // In a browser, the page came with the server's position. Progress read here while
      // offline and not yet sent moves it on: the chapter list has it applied
      // (packages/api-client/src/progressOutbox.ts), so resume from that.
      const waiting = pendingProgressWrites().some(
        (write) => write.chapter?.mangaSlug === manga.slug && write.chapter.source === manga.source,
      );
      if (!waiting) return;
      const controller = new AbortController();
      getMangaChapters(manga.id, manga.slug, manga.source, controller.signal)
        .then((rows) => {
          if (!controller.signal.aborted) setLocalPosition({ ...manga, ...resumePosition(rows) });
        })
        .catch(() => {
          // The page's own position stands.
        });
      return () => controller.abort();
    }
    let active = true;
    getMangaDetailsById(manga.id)
      .then((details) => {
        if (active && details) setLocalPosition(fromMangaDetails(details));
      })
      .catch((error) => {
        if (active) reportError(error, "Couldn't load your local reading position.");
      });
    return () => {
      active = false;
    };
  }, [manga]);

  // Keyed off the resume target, not `progress`: progress counts finished chapters, so a
  // reader who stopped part-way through their first chapter had nothing marked read and
  // would be sent back to chapter 1 despite having somewhere to resume.
  //
  // The local copy wins only when it has a place to resume. A title added to the library a
  // moment ago may not have its reading position in the local cache yet, and an empty
  // answer from there must not hide the one the page was given.
  const local = localPosition?.id === manga.id ? localPosition : null;
  const position = local?.currentChapter !== undefined ? local : manga;
  const at = { unit: position.currentChapter, page: position.currentPage };
  const meta = metaOf(manga);

  return (
    <Link
      href={meta.resumeHref(manga.id, at)}
      className="flex items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground shadow-glow transition hover:opacity-90"
    >
      <Play className="h-4 w-4 fill-current" />
      {meta.resumeLabel(at)}
    </Link>
  );
}

/**
 * Category picker for a title that's already in the library. Relies on the user's
 * visible built-in shelves and custom categories for this title's kind.
 */
function ShelfMenu({ manga, onRemoved }: { manga: Manga; onRemoved?: () => void }) {
  const router = useRouter();
  const { shelf } = useLibraryState();
  const kind = kindOf(manga);
  const settings = useAppState((s) => s.settings);
  const customCategories = useAppState((s) => categoriesForKind(s, kind));
  const categoryMembers = useAppState((s) => categoryMembersForKind(s, kind));
  const visibleShelves = useMemo(() => visibleShelvesForKind(kind, settings), [kind, settings]);
  const shelfOverrides = useMemo(
    () => parseShelfLabelOverrides(settings[SHELF_LABEL_OVERRIDES_SETTING]),
    [settings],
  );
  const shelfStatus = shelf[manga.id];
  const inCategories = customCategories.filter((c) =>
    (categoryMembers[c] ?? []).includes(manga.id),
  );
  const currentLabel = shelfStatus
    ? shelfDisplayLabel(kind, shelfStatus, shelfOverrides)
    : (inCategories[0] ?? 'In Library');
  const hasCategory = Boolean(shelfStatus) || inCategories.length > 0;
  const [removing, setRemoving] = useState(false);

  /** Counterpart to "Add to Library": the row itself survives (in_library=false) so
   * downloads and reading progress attached to it aren't destroyed. */
  const removeFromLibrary = () => {
    if (removing) return;
    setRemoving(true);
    setTitleInLibrary(manga.id, false)
      .then(() => {
        toastWithUndo(`Removed ${manga.title} from your library`, async () => {
          await setTitleInLibrary(manga.id, true);
          router.refresh();
        });
        if (onRemoved) onRemoved();
        else router.refresh();
      })
      .catch(() => toast({ description: "Couldn't remove from library — try again" }))
      .finally(() => setRemoving(false));
  };

  const setShelf = (status: ShelfStatus, label: string) => {
    applyLibraryAction(
      libraryActions.setShelf(manga.id, status),
      "Couldn't move this title — it's been restored.",
    );
    toast({ description: `${manga.title} moved to ${label}` });
  };

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        aria-label="Library category"
        className={`flex h-10 items-center gap-2 rounded-full border px-4 text-sm transition ${
          hasCategory
            ? 'border-primary/50 bg-primary/10 text-primary'
            : 'border-border/60 bg-surface/60 text-foreground hover:bg-surface'
        }`}
      >
        <BookPlus className="h-4 w-4" />
        {currentLabel}
        <ChevronDown className="h-3.5 w-3.5 opacity-50" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {visibleShelves.map((o) => (
          <DropdownMenuItem
            key={o.value}
            onSelect={() => setShelf(o.value, o.label)}
            className={`flex items-center justify-between gap-2 ${
              o.value === shelfStatus ? 'text-primary' : ''
            }`}
          >
            {o.label}
            {o.value === shelfStatus && <Check className="h-3.5 w-3.5 text-primary" />}
          </DropdownMenuItem>
        ))}
        {visibleShelves.length > 0 && customCategories.length > 0 && <DropdownMenuSeparator />}
        {customCategories.map((category) => {
          const active = inCategories.includes(category);
          return (
            <DropdownMenuItem
              key={category}
              onSelect={(e) => {
                e.preventDefault();
                actions.toggleCategoryMember(category, manga.id, kind);
              }}
              className="flex items-center justify-between gap-2"
            >
              {category}
              {active && <Check className="h-3.5 w-3.5 text-primary" />}
            </DropdownMenuItem>
          );
        })}
        {(visibleShelves.length > 0 || customCategories.length > 0) && <DropdownMenuSeparator />}
        <DropdownMenuItem
          onSelect={removeFromLibrary}
          disabled={removing}
          className="text-destructive"
        >
          {removing ? 'Removing…' : 'Remove from library'}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function BookmarkButton({ manga }: { manga: Manga }) {
  const { bookmarks } = useLibraryState();
  const isBookmarked = bookmarks.includes(manga.id);

  const toggleBookmark = () => {
    applyLibraryAction(
      libraryActions.toggleBookmark(manga.id),
      "Couldn't update bookmark — it's been restored.",
    );
    toast({
      description: isBookmarked
        ? `Removed ${manga.title} from bookmarks`
        : `Bookmarked ${manga.title}`,
    });
  };

  return (
    <button
      type="button"
      onClick={toggleBookmark}
      aria-pressed={isBookmarked}
      aria-label={isBookmarked ? 'Remove bookmark' : 'Bookmark'}
      title={isBookmarked ? 'Remove bookmark' : 'Bookmark'}
      className={`grid h-10 w-10 place-items-center rounded-full border transition ${
        isBookmarked
          ? 'border-primary/50 bg-primary/10 text-primary'
          : 'border-border/60 bg-surface/60 text-foreground hover:bg-surface'
      }`}
    >
      <Bookmark aria-hidden="true" className={`h-4 w-4 ${isBookmarked ? 'fill-current' : ''}`} />
    </button>
  );
}

export function DownloadMenu({
  manga,
  knownChapters,
}: {
  manga: Manga;
  /** Chapters the caller already holds. Supplied by the source preview, which was opened
   * with the full chapter list — re-fetching it there would be a round trip for data
   * already on screen. */
  knownChapters?: MangaChapterRecord[];
}) {
  const meta = metaOf(manga);
  const unitLower = meta.unit.toLowerCase();
  const unitsLower = meta.units.toLowerCase();
  const unreadLower = meta.unreadLabel.toLowerCase();
  const [chapters, setChapters] = useState<MangaChapterRecord[]>(knownChapters ?? []);
  const { data: allDownloads, error: downloadsError } = useDownloads();
  const downloads = useMemo(
    () => (allDownloads ?? []).filter((d) => d.manga_id === manga.id),
    [allDownloads, manga.id],
  );

  useEffect(() => {
    if (knownChapters) {
      setChapters(knownChapters);
      return;
    }
    const controller = new AbortController();
    getMangaChapters(manga.id, manga.slug, manga.source, controller.signal)
      .then((rows) => {
        if (!controller.signal.aborted) setChapters(rows);
      })
      .catch((error) => {
        if (!controller.signal.aborted) reportError(error, "Couldn't load download options.");
      });
    return () => controller.abort();
  }, [manga.id, manga.slug, manga.source, knownChapters]);

  const refreshDownloads = () => void invalidateDownloads();
  useEffect(() => {
    if (downloadsError) reportError(downloadsError, "Couldn't refresh download status.");
  }, [downloadsError]);

  // Already downloaded or on the way: offering them again only queues duplicates.
  const heldKeys = new Set(
    downloads.filter((d) => d.status !== 'FAILED').map((d) => d.source_chapter_key),
  );
  const missingChapters = chapters.filter((c) => !heldKeys.has(c.source_chapter_key));
  const unreadChapters = missingChapters.filter((c) => !c.is_read);
  // A single downloaded unit doesn't mean the title is available offline — the button
  // only reads as "done" once every unit is, and shows a count while partway there.
  // Matched by the source's key: on a source preview these units have no row ids.
  const completedKeys = new Set(
    downloads.filter((d) => d.status === 'COMPLETED').map((d) => d.source_chapter_key),
  );
  const completedCount = chapters.filter((c) => completedKeys.has(c.source_chapter_key)).length;
  const fullyDownloaded = chapters.length > 0 && completedCount === chapters.length;
  const partiallyDownloaded = completedCount > 0 && !fullyDownloaded;

  const queueDownload = (mode: 'all' | 'unread' | 'remove') => {
    if (mode === 'remove') {
      Promise.all(downloads.map((d) => cancelDownload(d.id)))
        .then(() => {
          toast({ description: `Removed downloads for ${manga.title}` });
          refreshDownloads();
          refreshDownloadStore();
        })
        .catch(() => toast({ description: "Couldn't remove downloads — try again" }));
      return;
    }
    const targets = mode === 'all' ? missingChapters : unreadChapters;
    if (targets.length === 0) {
      toast({ description: 'Nothing to download' });
      return;
    }
    Promise.all(
      targets.map((c) =>
        initiateDownload({
          sourceId: manga.source,
          mangaSlug: manga.slug,
          mangaTitle: manga.title,
          chapter: {
            id: c.source_chapter_key,
            name: c.name ?? undefined,
            chapter_number: c.chapter_number,
          },
        }),
      ),
    )
      .then(() => {
        toast({
          description:
            mode === 'all'
              ? `Queued ${missingChapters.length} ${missingChapters.length === 1 ? unitLower : unitsLower} for download`
              : `Queued ${unreadChapters.length} ${unreadLower} ${unreadChapters.length === 1 ? unitLower : unitsLower} for download`,
        });
        refreshDownloads();
        refreshDownloadStore();
      })
      .catch(() => toast({ description: `Some ${unitsLower} couldn't be queued — try again` }));
  };

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        aria-pressed={fullyDownloaded}
        aria-label={
          fullyDownloaded
            ? `All ${unitsLower} downloaded — download options`
            : partiallyDownloaded
              ? `${completedCount} of ${chapters.length} ${unitsLower} downloaded — download options`
              : 'Download'
        }
        title={
          fullyDownloaded
            ? `All ${unitsLower} downloaded`
            : partiallyDownloaded
              ? `${completedCount} of ${chapters.length} ${unitsLower} downloaded`
              : 'Download'
        }
        className={`relative grid h-10 w-10 place-items-center rounded-full border transition ${
          fullyDownloaded || partiallyDownloaded
            ? 'border-primary/50 bg-primary/10 text-primary'
            : 'border-border/60 bg-surface/60 text-foreground hover:bg-surface'
        }`}
      >
        {fullyDownloaded ? (
          <Check aria-hidden="true" className="h-4 w-4" />
        ) : (
          <Download aria-hidden="true" className="h-4 w-4" />
        )}
        {partiallyDownloaded && (
          <span className="absolute -right-1 -top-1 grid h-4 min-w-4 place-items-center rounded-full bg-primary px-1 text-[9px] font-semibold tabular-nums text-primary-foreground">
            {completedCount}
          </span>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem onSelect={() => queueDownload('all')}>
          Download all {unitsLower} ({missingChapters.length})
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => queueDownload('unread')}>
          Download {unreadLower} ({unreadChapters.length})
        </DropdownMenuItem>
        {downloads.length > 0 && (
          <DropdownMenuItem onSelect={() => queueDownload('remove')} className="text-destructive">
            Remove downloads
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ShareButton({ manga }: { manga: Manga }) {
  const share = () => {
    void shareSourceMangaLink({
      title: manga.title,
      sourceId: manga.source,
      slug: manga.slug,
    });
  };

  return (
    <button
      type="button"
      onClick={share}
      aria-label="Share"
      title="Share"
      className="grid h-10 w-10 place-items-center rounded-full border border-border/60 bg-surface/60 text-foreground hover:bg-surface"
    >
      <Share2 aria-hidden="true" className="h-4 w-4" />
    </button>
  );
}

/** Adds a source-backed row to the library in place. Shown instead of the category picker
 * for titles reached from Discover, which exist as rows but aren't library members. */
function AddToLibraryButton({ manga, onAdded }: { manga: Manga; onAdded?: () => void }) {
  const router = useRouter();
  const { shelf } = useLibraryState();
  const kind = kindOf(manga);
  const categoryMembers = useAppState((s) => categoryMembersForKind(s, kind));
  const [adding, setAdding] = useState(false);

  const add = () => {
    if (adding) return;
    setAdding(true);
    const alreadyCategorized =
      Boolean(shelf[manga.id]) ||
      Object.values(categoryMembers).some((ids) => ids.includes(manga.id));
    setTitleInLibrary(manga.id, true)
      .then(async () => {
        if (!alreadyCategorized) {
          await fileAddedTitle(manga.id, kind).catch(() => {});
        }
        toast({ description: `Added ${manga.title} to your library` });
        // Re-renders this page with in_library true, swapping in the category picker —
        // unless the caller updates in place, which avoids re-fetching the whole route.
        if (onAdded) onAdded();
        else router.refresh();
      })
      .catch(() => toast({ description: "Couldn't add to library — try again" }))
      .finally(() => setAdding(false));
  };

  return (
    <button
      type="button"
      onClick={add}
      disabled={adding}
      className="flex items-center gap-2 rounded-full border border-border/60 bg-surface/60 px-4 py-2.5 text-sm text-foreground transition hover:bg-surface disabled:opacity-60"
    >
      <BookPlus className="h-4 w-4" />
      {adding ? 'Adding…' : 'Add to Library'}
    </button>
  );
}

/** The action row's spacing/wrapping is owned by MangaDetailLayout, so this returns the
 * buttons themselves rather than another flex container. */
export function MangaActionBar({
  manga,
  onAdded,
  onRemoved,
  knownChapters,
}: {
  manga: Manga;
  /** Supplied by callers that update in place instead of relying on a route refresh. */
  onAdded?: () => void;
  onRemoved?: () => void;
  /** Chapters the caller already has, to skip a redundant fetch. */
  knownChapters?: MangaChapterRecord[];
}) {
  const meta = metaOf(manga);
  return (
    <>
      <ContinueReadingLink manga={manga} />
      {/* A shelf only means something once the title is actually in the library. */}
      {manga.inLibrary ? (
        <ShelfMenu manga={manga} onRemoved={onRemoved} />
      ) : (
        <AddToLibraryButton manga={manga} onAdded={onAdded} />
      )}
      <BookmarkButton manga={manga} />
      {meta.supportsChapterDownloads && (
        <DownloadMenu manga={manga} knownChapters={knownChapters} />
      )}
      <TrackerLinkButton manga={manga} />
      {manga.inLibrary && <SourceSwitch manga={manga} />}
      <ShareButton manga={manga} />
    </>
  );
}
