'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  getMangaChapters,
  initiateDownload,
  type HistoryEntry,
  type MangaChapterRecord,
} from '@projekt-manga/api-client';
import type { Chapters, MangaDetails } from '@projekt-manga/types';
import { Play, Plus } from 'lucide-react';
import { refreshDownloads } from '@/components/downloads/row-data';
import { MangaActionBar } from '@/components/manga-detail/action-bar';
import { MangaDetailLayout } from '@/components/manga-detail/detail-layout';
import { SimilarTitles } from '@/components/manga-detail/similar-titles';
import { SourceChapterList } from '@/components/manga-detail/source-chapter-list';
import { useDuplicateCheckedAdd } from '@/components/discover/duplicate-manga-dialog';
import { KIND_META } from '@/lib/content-kinds';
import { addSourceMangaToLibrary } from '@/lib/discover-actions';
import { useMangaLibrary } from '@/lib/library-store';
import { fromSourceDetails, type Manga } from '@/lib/manga-data';
import { reportError } from '@/lib/report-error';
import { useHistory } from '@/lib/shared-queries';
import { sourcePreviewSeed } from '@/lib/source-preview-seed';
import { formatPlaybackTime, resumeAt } from '@/lib/watch';
import { toast } from '@/hooks/use-toast';

const looksLikeUrlSlug = (value: string) =>
  !/\s/.test(value.trim()) && value.includes('-') && /^[a-z0-9-]+$/i.test(value.trim());

/**
 * One anime from a source: shares `MangaDetailLayout` (full-bleed top backdrop, `AnimeHero`,
 * `MangaCoverDialog`, live AniList enrichment) and `SourceChapterList` (`kind="anime"`) so
 * episode filtering, sorting, grid/list toggle, bookmarks, bulk mark watched/unwatched,
 * downloads, and right-click context actions match manga previews and library detail pages.
 */
export function AnimePreviewClient({
  sourceId,
  details,
}: {
  sourceId: string;
  details: MangaDetails;
}) {
  const router = useRouter();
  const { manga: library, refresh } = useMangaLibrary();
  const { data: historyRows } = useHistory();
  const libraryRow = library.find((item) => item.source === sourceId && item.slug === details.slug);
  const seed = sourcePreviewSeed(sourceId, details.slug);
  const resolvedTitle =
    libraryRow?.title ||
    (looksLikeUrlSlug(details.title) && seed?.title ? seed.title : details.title);

  const previewManga = useMemo(
    () =>
      libraryRow ?? {
        ...fromSourceDetails({ ...details, title: resolvedTitle }, sourceId),
        kind: 'anime' as const,
      },
    [libraryRow, details, resolvedTitle, sourceId],
  );

  const [rowId, setRowId] = useState<string | null>(null);
  const [addedToLibrary, setAddedToLibrary] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<'watch' | 'add' | null>(null);
  const [libraryChapters, setLibraryChapters] = useState<Map<string, MangaChapterRecord>>(
    new Map(),
  );
  const [readOverrides, setReadOverrides] = useState<Map<string, boolean>>(new Map());
  const meta = KIND_META.anime;
  const knownRowId = libraryRow?.id ?? rowId;
  const inLibrary = addedToLibrary ?? Boolean(libraryRow?.inLibrary);
  const { requestAdd, dialog: duplicateDialog } = useDuplicateCheckedAdd((id) => {
    setRowId(id);
    setAddedToLibrary(true);
  });

  const episodes = useMemo(() => details.chapters ?? [], [details.chapters]);
  const chronological = useMemo(
    () => [...episodes].sort((a, b) => a.chapter_number - b.chapter_number),
    [episodes],
  );

  useEffect(() => {
    if (!knownRowId) {
      setLibraryChapters(new Map());
      return;
    }
    const controller = new AbortController();
    getMangaChapters(knownRowId, details.slug, sourceId, controller.signal)
      .then((records) => {
        if (controller.signal.aborted) return;
        setLibraryChapters(new Map(records.map((r) => [r.source_chapter_key, r])));
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [knownRowId, details.slug, sourceId]);

  // Match history entries for this anime (by source + slug, or library row id) so watched
  // state, resume CTA, and episode playback progress work even before adding to the library.
  const { historyProgress, latestHistory } = useMemo(() => {
    const byKey = new Map<string, HistoryEntry>();
    const byNumber = new Map<number, HistoryEntry>();
    let latest: HistoryEntry | null = null;

    for (const row of historyRows ?? []) {
      const matchesSource = row.source === sourceId && row.manga_slug === details.slug;
      const matchesLibrary = Boolean(libraryRow && row.manga_id === libraryRow.id);
      if (!matchesSource && !matchesLibrary) continue;

      if (!latest || row.last_read > latest.last_read) latest = row;
      if (row.source_chapter_key) {
        const prev = byKey.get(row.source_chapter_key);
        if (!prev || row.last_read > prev.last_read) byKey.set(row.source_chapter_key, row);
      }
      if (typeof row.chapter_number === 'number') {
        const prev = byNumber.get(row.chapter_number);
        if (!prev || row.last_read > prev.last_read) byNumber.set(row.chapter_number, row);
      }
    }

    const mapped = new Map<string, HistoryEntry>();
    for (const episode of episodes) {
      const matched = byKey.get(episode.id) ?? byNumber.get(episode.chapter_number);
      if (matched) mapped.set(episode.id, matched);
    }
    return { historyProgress: mapped, latestHistory: latest };
  }, [historyRows, sourceId, details.slug, libraryRow, episodes]);

  const readChapterIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, entry] of historyProgress) {
      if (entry.is_read) ids.add(id);
    }
    for (const episode of episodes) {
      if (libraryChapters.get(episode.id)?.is_read) ids.add(episode.id);
    }
    for (const [id, read] of readOverrides) {
      if (read) ids.add(id);
      else ids.delete(id);
    }
    return ids;
  }, [historyProgress, libraryChapters, episodes, readOverrides]);

  const mergedChapterProgress = useMemo(() => {
    if (libraryChapters.size === 0) return historyProgress;
    const merged = new Map(historyProgress);
    for (const episode of episodes) {
      const row = libraryChapters.get(episode.id);
      if (!row) continue;
      const existing = merged.get(episode.id);
      const lastPositionSec = Math.max(
        existing?.last_position_sec ?? 0,
        row.last_position_sec ?? 0,
      );
      if (lastPositionSec === 0 && !row.is_read) continue;
      merged.set(episode.id, {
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
          last_page_read: 0,
        }),
        last_position_sec: lastPositionSec,
        duration_sec: existing?.duration_sec ?? row.duration_sec ?? null,
        is_read: existing?.is_read || row.is_read,
      } as HistoryEntry);
    }
    return merged;
  }, [historyProgress, libraryChapters, episodes, sourceId, details.slug]);

  const applyReadChange = useCallback(
    (next: Set<string>) => {
      setReadOverrides(new Map(episodes.map((episode) => [episode.id, next.has(episode.id)])));
    },
    [episodes],
  );

  const primaryAction = useMemo(() => {
    const first = chronological[0] ?? null;
    if (!first) return { episode: null, label: `No ${meta.units.toLowerCase()}` };

    if (latestHistory) {
      const matchedIndex = chronological.findIndex(
        (ep) =>
          (latestHistory.source_chapter_key && ep.id === latestHistory.source_chapter_key) ||
          (typeof latestHistory.chapter_number === 'number' &&
            ep.chapter_number === latestHistory.chapter_number),
      );
      if (matchedIndex >= 0) {
        const matched = chronological[matchedIndex]!;
        if (readChapterIds.has(matched.id) || latestHistory.is_read) {
          const next = chronological
            .slice(matchedIndex + 1)
            .find((ep) => !readChapterIds.has(ep.id));
          if (next) {
            return {
              episode: next,
              label: `${meta.verb} ${meta.unit.toLowerCase()} ${next.chapter_number}`,
            };
          }
          return {
            episode: matched,
            label: `Rewatch ${meta.unit.toLowerCase()} ${matched.chapter_number}`,
          };
        }
        const savedSec = resumeAt(latestHistory.last_position_sec, latestHistory.duration_sec);
        return {
          episode: matched,
          label:
            savedSec > 0
              ? `Resume ${meta.unitShort} ${matched.chapter_number} · ${formatPlaybackTime(savedSec)}`
              : `Continue ${meta.unit.toLowerCase()} ${matched.chapter_number}`,
        };
      }
    }

    const firstUnwatched = chronological.find((ep) => !readChapterIds.has(ep.id)) ?? first;
    return {
      episode: firstUnwatched,
      label: `${meta.verb} ${meta.unit.toLowerCase()} ${firstUnwatched.chapter_number}`,
    };
  }, [
    chronological,
    latestHistory,
    readChapterIds,
    meta.unit,
    meta.unitShort,
    meta.units,
    meta.verb,
  ]);

  // Deduped: two clicks at once must not create two rows.
  const ensuring = useRef<Promise<string> | null>(null);
  const ensureRow = useCallback((): Promise<string> => {
    if (knownRowId) return Promise.resolve(knownRowId);
    ensuring.current ??= addSourceMangaToLibrary(sourceId, details, details, false)
      .then((id) => {
        setRowId(id);
        return id;
      })
      .finally(() => {
        ensuring.current = null;
      });
    return ensuring.current;
  }, [knownRowId, sourceId, details]);

  const watch = useCallback(
    async (episodeKey: string) => {
      setBusy('watch');
      try {
        const id = await ensureRow();
        router.push(`/watch/${id}?key=${encodeURIComponent(episodeKey)}&from=preview`);
      } catch (error) {
        reportError(error, "Couldn't open that episode.");
        setBusy(null);
      }
    },
    [ensureRow, router],
  );

  const download = useCallback(
    (episode: { id: string; name?: string; chapter_number: number }) =>
      ensureRow()
        .then(() =>
          initiateDownload({
            sourceId,
            mangaSlug: details.slug,
            mangaTitle: resolvedTitle,
            chapter: {
              id: episode.id,
              name: episode.name || undefined,
              chapter_number: episode.chapter_number,
            },
          }),
        )
        .then((result) => {
          refreshDownloads();
          return result;
        }),
    [ensureRow, sourceId, details.slug, resolvedTitle],
  );

  const add = async () => {
    if (busy !== null || inLibrary) return;
    setBusy('add');
    try {
      const id = await requestAdd(sourceId, details, details);
      if (id === null) return;
      setRowId(id);
      setAddedToLibrary(true);
      await refresh();
      toast({ title: `${resolvedTitle} added to your library` });
    } catch (error) {
      reportError(error, "Couldn't add it to your library.");
    } finally {
      setBusy(null);
    }
  };

  const chapterRecords = useMemo<MangaChapterRecord[]>(
    () =>
      episodes.map((ep) => {
        const stored = libraryChapters.get(ep.id);
        return {
          id: stored?.id ?? ep.id,
          manga_id: stored?.manga_id ?? knownRowId ?? '',
          source: sourceId,
          manga_slug: details.slug,
          source_chapter_key: ep.id,
          url: ep.url,
          name: ep.name,
          scanlator: stored?.scanlator ?? ep.scanlator ?? null,
          chapter_number: ep.chapter_number,
          is_read: readChapterIds.has(ep.id),
          is_bookmark: stored?.is_bookmark ?? false,
          last_page_read: stored?.last_page_read ?? 0,
          page_count: stored?.page_count ?? null,
          fetched_at: ep.fetched_at ?? null,
          release_date: ep.release_date ?? null,
          created_at: stored?.created_at ?? ep.release_date ?? '',
          updated_at: stored?.updated_at ?? ep.release_date ?? '',
        };
      }),
    [episodes, libraryChapters, knownRowId, readChapterIds, sourceId, details.slug],
  );

  const libraryAnime: Manga | null =
    knownRowId && inLibrary
      ? {
          ...(libraryRow ?? previewManga),
          id: knownRowId,
          kind: 'anime',
          inLibrary: true,
          chapters: episodes.length,
          currentChapter: libraryRow?.currentChapter ?? primaryAction.episode?.chapter_number,
        }
      : null;

  const episodeHref = (_episodeNumber: number, episode: Chapters) =>
    knownRowId
      ? `/watch/${encodeURIComponent(knownRowId)}?key=${encodeURIComponent(episode.id)}&from=preview`
      : `#episode-${encodeURIComponent(episode.id)}`;

  return (
    <MangaDetailLayout
      manga={libraryAnime ?? previewManga}
      placeholderCoverUrl={seed?.thumbnailUrl}
      backHref="/discover?kind=anime"
      backLabel="Discover"
      actions={
        libraryAnime ? (
          <MangaActionBar
            manga={libraryAnime}
            knownChapters={chapterRecords}
            onRemoved={() => {
              setAddedToLibrary(false);
              void refresh();
            }}
          />
        ) : (
          <>
            <button
              type="button"
              disabled={!primaryAction.episode || busy !== null}
              onClick={() => primaryAction.episode && void watch(primaryAction.episode.id)}
              className="inline-flex items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground shadow-glow transition hover:opacity-90 disabled:opacity-50"
            >
              <Play className="h-4 w-4 fill-current" aria-hidden="true" />
              {busy === 'watch' ? 'Opening…' : primaryAction.label}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void add()}
              className="inline-flex items-center gap-2 rounded-full border border-border/60 bg-background/60 px-5 py-2.5 text-sm font-medium backdrop-blur-sm transition hover:bg-accent disabled:opacity-50"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              {busy === 'add' ? 'Adding…' : 'Add to library'}
            </button>
          </>
        )
      }
    >
      <SourceChapterList
        chapters={episodes}
        mangaSlug={details.slug}
        sourceMangaId={details.id}
        sourceId={sourceId}
        mangaTitle={resolvedTitle}
        thumbnailUrl={details.thumbnail_url}
        kind="anime"
        readChapterIds={readChapterIds}
        chapterProgress={mergedChapterProgress}
        readerHref={episodeHref}
        onOpenChapter={knownRowId ? undefined : (episode) => void watch(episode.id)}
        onDownload={download}
        onReadChange={applyReadChange}
        defaultSortDir="asc"
      />
      <SimilarTitles manga={libraryAnime ?? previewManga} />
      {duplicateDialog}
    </MangaDetailLayout>
  );
}
