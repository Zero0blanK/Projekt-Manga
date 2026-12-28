'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { reportError } from '@/lib/report-error';
import type { MangaDetails } from '@projekt-manga/types';
import {
  initiateDownload,
  getMangaChapters,
  type HistoryEntry,
  type MangaChapterRecord,
} from '@projekt-manga/api-client';
import { toast } from '@/hooks/use-toast';
import { addSourceMangaToLibrary } from '@/lib/discover-actions';
import { useDuplicateCheckedAdd } from '@/components/discover/duplicate-manga-dialog';
import { fromSourceDetails, type Manga } from '@/lib/manga-data';
import { useMangaLibrary } from '@/lib/library-store';
import { MangaDetailLayout } from '@/components/manga-detail/detail-layout';
import { MangaActionBar } from '@/components/manga-detail/action-bar';
import { SourceActionBar } from '@/components/manga-detail/source-action-bar';
import { SourceChapterList } from '@/components/manga-detail/source-chapter-list';
import { SimilarTitles } from '@/components/manga-detail/similar-titles';
import { ChapterListSkeleton } from '@/components/skeletons';
import { refreshDownloads } from '@/components/downloads/row-data';
import { useCurrentUser } from '@/lib/session-resource';
import { useHistory } from '@/lib/shared-queries';
import { queryClient, queryKeys } from '@/lib/query-client';
import { extractSeedRawThumbnailUrl, sourcePreviewSeed } from '@/lib/source-preview-seed';
import type { PublicUser } from '@projekt-manga/api-client';

/** Source-backed manga preview page; creates a backing library row lazily only when needed. */
export function SourcePreviewClient({
  sourceId,
  details,
}: {
  sourceId: string;
  details: MangaDetails;
}) {
  const { user, loading } = useCurrentUser();
  const seed = sourcePreviewSeed(sourceId, details.id) ?? sourcePreviewSeed(sourceId, details.slug);
  if (loading)
    return (
      <MangaDetailLayout
        manga={fromSourceDetails(details, sourceId)}
        placeholderCoverUrl={seed?.thumbnailUrl}
        backHref="/discover"
        backLabel="Discover"
        actions={
          <p role="status" className="text-xs text-muted-foreground">
            Loading your reading profile…
          </p>
        }
      >
        <ChapterListSkeleton />
      </MangaDetailLayout>
    );
  return (
    <SourcePreviewContent
      key={`${user?.id ?? 'anonymous'}:${sourceId}:${details.id}`}
      sourceId={sourceId}
      details={details}
      placeholderCoverUrl={seed?.thumbnailUrl}
      owner={user?.id ?? 'anonymous'}
    />
  );
}

function SourcePreviewContent({
  sourceId,
  details,
  placeholderCoverUrl,
  owner,
}: {
  sourceId: string;
  details: MangaDetails;
  placeholderCoverUrl?: string | null;
  owner: string;
}) {
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const requireCurrentProfile = useCallback(() => {
    if (
      !active.current ||
      (queryClient.getQueryData<PublicUser | null>(queryKeys.session)?.id ?? 'anonymous') !== owner
    )
      throw new Error('Reading profile changed. Retry in the current profile.');
  }, [owner]);
  const { manga: library, loading: libraryLoading, refresh } = useMangaLibrary();
  const [adding, setAdding] = useState(false);
  const {
    data: historyRows,
    isError: historyProgressError,
    refetch: refetchHistory,
  } = useHistory();
  const [chaptersProgressError, setChaptersProgressError] = useState(false);
  const progressError = historyProgressError || chaptersProgressError;
  const chapterProgress = useMemo(() => {
    const progress = new Map<string, HistoryEntry>();
    for (const row of historyRows ?? []) {
      const key = row.source_chapter_key;
      if (row.source !== sourceId || row.manga_slug !== details.slug || !key) continue;
      const previous = progress.get(key);
      if (!previous || row.last_read > previous.last_read) progress.set(key, row);
    }
    return progress;
  }, [historyRows, sourceId, details.slug]);
  const historyReadIds = useMemo(
    () => new Set([...chapterProgress].filter(([, row]) => row.is_read).map(([id]) => id)),
    [chapterProgress],
  );
  // Library rows hold bulk/manual read marks that history doesn't record, keyed by source_chapter_key.
  const [libraryChapters, setLibraryChapters] = useState<Map<string, MangaChapterRecord>>(
    new Map(),
  );
  const [progressRetry, setProgressRetry] = useState(0);
  const [rowId, setRowId] = useState<string | null>(null);
  const [inLibrary, setInLibrary] = useState<boolean | null>(null);
  const { requestAdd, dialog: duplicateDialog } = useDuplicateCheckedAdd((id) => {
    setRowId(id);
    setInLibrary(true);
  });

  const sourceManga = useMemo(() => fromSourceDetails(details, sourceId), [details, sourceId]);
  const chapters = useMemo(() => details.chapters ?? [], [details.chapters]);
  const previewBase = `/discover/preview/${encodeURIComponent(sourceId)}/${encodeURIComponent(details.id)}`;

  const known = library.find((m) => m.source === sourceId && m.slug === details.slug);

  useEffect(() => {
    if (libraryLoading) return;
    if (known) {
      setRowId(known.id);
      setInLibrary(known.inLibrary);
    } else {
      setInLibrary((current) => current ?? false);
    }
  }, [known, libraryLoading]);

  const ensuring = useRef<Promise<string> | null>(null);
  const ensureRow = useCallback((): Promise<string> => {
    requireCurrentProfile();
    if (rowId) return Promise.resolve(rowId);
    if (!ensuring.current) {
      ensuring.current = addSourceMangaToLibrary(sourceId, details, details, false)
        .then((id) => {
          requireCurrentProfile();
          setRowId(id);
          return id;
        })
        .finally(() => {
          ensuring.current = null;
        });
    }
    return ensuring.current;
  }, [rowId, sourceId, details, requireCurrentProfile]);

  const add = () => {
    if (adding || inLibrary) return;
    setAdding(true);
    requestAdd(sourceId, details, details)
      .then((id) => {
        if (id === null) return;
        toast({ description: `Added "${details.title}" to your library` });
        void refresh();
      })
      .catch((error: unknown) => reportError(error, `Couldn't add "${details.title}".`))
      .finally(() => setAdding(false));
  };

  const download = (chapter: { id: string; name?: string; chapter_number: number }) =>
    ensureRow()
      .then(() => {
        requireCurrentProfile();
        return initiateDownload({
          sourceId,
          mangaSlug: details.slug,
          mangaTitle: details.title,
          chapter: {
            id: chapter.id,
            name: chapter.name || undefined,
            chapter_number: chapter.chapter_number,
          },
        });
      })
      .then((result) => {
        refreshDownloads();
        return result;
      });

  useEffect(() => {
    if (!rowId) {
      setLibraryChapters(new Map());
      setChaptersProgressError(false);
      return;
    }
    const controller = new AbortController();
    setChaptersProgressError(false);
    getMangaChapters(rowId, details.slug, sourceId, controller.signal)
      .then((records) => {
        if (controller.signal.aborted) return;
        setLibraryChapters(new Map(records.map((r) => [r.source_chapter_key, r])));
      })
      .catch(() => {
        if (!controller.signal.aborted) setChaptersProgressError(true);
      });
    return () => controller.abort();
  }, [rowId, details.slug, sourceId, progressRetry]);

  const libraryChapterFor = useCallback(
    (chapter: { id: string }) => libraryChapters.get(chapter.id),
    [libraryChapters],
  );

  // Optimistic read overrides layered over history + libraryChapters until queries catch up.
  const [readOverrides, setReadOverrides] = useState<Map<string, boolean>>(new Map());
  useEffect(() => {
    setReadOverrides(new Map());
  }, [historyRows, libraryChapters]);

  const readChapterIds = useMemo(() => {
    const ids = new Set(historyReadIds);
    for (const chapter of chapters) {
      if (libraryChapters.get(chapter.id)?.is_read) ids.add(chapter.id);
    }
    for (const [id, read] of readOverrides) {
      if (read) ids.add(id);
      else ids.delete(id);
    }
    return ids;
  }, [historyReadIds, libraryChapters, chapters, readOverrides]);

  const mergedChapterProgress = useMemo(() => {
    if (libraryChapters.size === 0) return chapterProgress;
    const merged = new Map(chapterProgress);
    for (const chapter of chapters) {
      const row = libraryChapters.get(chapter.id);
      if (!row) continue;
      const existing = merged.get(chapter.id);
      const lastPage = Math.max(existing?.last_page_read ?? 0, row.last_page_read ?? 0);
      if (lastPage === 0 && !row.is_read) continue;
      merged.set(chapter.id, {
        ...(existing ?? {
          id: row.id,
          source: sourceId,
          manga_slug: details.slug,
          chapter_id: row.id,
          source_chapter_key: row.source_chapter_key,
          pages_read: 0,
          time_read: 0,
          last_read: row.updated_at ?? '',
          read_at: row.updated_at ?? '',
        }),
        last_page_read: lastPage,
        page_count: existing?.page_count || (row.page_count ?? 0),
        is_read: existing?.is_read || row.is_read,
      } as HistoryEntry);
    }
    return merged;
  }, [chapterProgress, libraryChapters, chapters, sourceId, details.slug]);

  const applyReadChange = useCallback(
    (next: Set<string>) => {
      setReadOverrides(new Map(chapters.map((chapter) => [chapter.id, next.has(chapter.id)])));
    },
    [chapters],
  );

  const readerHref = (chapterNumber: number) => {
    const chapter = chapters.find((entry) => entry.chapter_number === chapterNumber);
    const progress = chapter ? mergedChapterProgress.get(chapter.id) : undefined;
    const page =
      chapter && progress && !readChapterIds.has(chapter.id) && progress.last_page_read > 0
        ? `&page=${progress.last_page_read}`
        : '';
    return inLibrary && rowId
      ? `/reader/${rowId}?ch=${chapterNumber}${page}`
      : `${previewBase}/read?ch=${chapterNumber}${page}`;
  };

  const ascending = [...chapters].sort((a, b) => a.chapter_number - b.chapter_number);
  const firstChapter = ascending[0];
  const resumeChapter = [...chapters]
    .filter((chapter) => {
      const progress = mergedChapterProgress.get(chapter.id);
      return progress && !readChapterIds.has(chapter.id) && progress.last_page_read > 0;
    })
    .sort((a, b) =>
      (mergedChapterProgress.get(b.id)?.last_read ?? '').localeCompare(
        mergedChapterProgress.get(a.id)?.last_read ?? '',
      ),
    )[0];

  const chapterRecords: MangaChapterRecord[] = useMemo(
    () =>
      // Keep `id` as the source's key so downstream downloads/marks match source chapters.
      chapters.map((c) => ({
        id: c.id,
        source: sourceId,
        manga_slug: details.slug,
        source_chapter_key: c.id,
        name: c.name || null,
        url: c.url,
        scanlator: c.scanlator ?? null,
        chapter_number: c.chapter_number,
        is_read: readChapterIds.has(c.id),
        is_bookmark: libraryChapterFor(c)?.is_bookmark ?? false,
        last_page_read: Math.max(
          chapterProgress.get(c.id)?.last_page_read ?? 0,
          libraryChapterFor(c)?.last_page_read ?? 0,
        ),
        page_count:
          c.page_count && c.page_count > 0
            ? c.page_count
            : (libraryChapterFor(c)?.page_count ?? chapterProgress.get(c.id)?.page_count ?? null),
        fetched_at: c.fetched_at ?? null,
        release_date: c.release_date ?? null,
        created_at: c.release_date ?? '',
      })) as MangaChapterRecord[],
    [chapters, readChapterIds, chapterProgress, libraryChapterFor, sourceId, details.slug],
  );

  const resumePage = resumeChapter
    ? mergedChapterProgress.get(resumeChapter.id)?.last_page_read
    : undefined;
  const libraryManga: Manga | null =
    rowId && inLibrary
      ? {
          ...(known ?? sourceManga),
          id: rowId,
          inLibrary: true,
          chapters: chapters.length,
          currentChapter: known?.currentChapter ?? resumeChapter?.chapter_number,
          currentPage:
            known?.currentChapter !== undefined ? known.currentPage : resumePage || undefined,
        }
      : null;

  const fallbackRawThumb = useMemo(() => {
    if (details.thumbnail_url) return details.thumbnail_url;
    const seed =
      sourcePreviewSeed(sourceId, details.id) ?? sourcePreviewSeed(sourceId, details.slug);
    return extractSeedRawThumbnailUrl(seed) ?? '';
  }, [details.thumbnail_url, details.id, details.slug, sourceId]);

  return (
    <MangaDetailLayout
      manga={known ?? sourceManga}
      placeholderCoverUrl={placeholderCoverUrl}
      backHref="/discover"
      backLabel="Discover"
      actions={
        libraryManga ? (
          <MangaActionBar
            manga={libraryManga}
            knownChapters={chapterRecords}
            onRemoved={() => {
              setInLibrary(false);
              void refresh();
            }}
          />
        ) : (
          <SourceActionBar
            mangaId={rowId}
            sourceId={sourceId}
            mangaSlug={details.slug}
            sourceUrl={details.url}
            title={details.title}
            chapters={chapters}
            readChapterIds={readChapterIds}
            firstChapterHref={
              resumeChapter
                ? readerHref(resumeChapter.chapter_number)
                : firstChapter
                  ? readerHref(firstChapter.chapter_number)
                  : null
            }
            resuming={Boolean(resumeChapter)}
            onAdd={add}
            adding={adding}
            checking={libraryLoading && inLibrary === null}
            ensureRow={ensureRow}
          />
        )
      }
    >
      {progressError && (
        <div
          role="alert"
          className="mt-6 rounded-lg border border-destructive/40 p-3 text-xs text-foreground"
        >
          Saved chapter progress is unavailable. Read indicators may be incomplete.
          <button
            type="button"
            onClick={() => {
              void refetchHistory();
              setProgressRetry((value) => value + 1);
            }}
            className="ml-2 text-primary hover:underline"
          >
            Try again
          </button>
        </div>
      )}
      <SourceChapterList
        chapters={chapters}
        mangaSlug={details.slug}
        sourceMangaId={details.id}
        sourceId={sourceId}
        mangaTitle={details.title}
        thumbnailUrl={fallbackRawThumb}
        readChapterIds={readChapterIds}
        chapterProgress={mergedChapterProgress}
        readerHref={readerHref}
        onDownload={download}
        onReadChange={applyReadChange}
      />
      {libraryManga && <SimilarTitles manga={libraryManga} />}
      {duplicateDialog}
    </MangaDetailLayout>
  );
}
