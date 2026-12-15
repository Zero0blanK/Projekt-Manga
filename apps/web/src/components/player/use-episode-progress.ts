'use client';

import { useCallback, useEffect, useRef } from 'react';
import {
  addHistory,
  buildApiUrl,
  saveEpisodePosition,
  usesLocalFirstDataSync,
} from '@projekt-manga/api-client';
import { isSourceIncognito } from '@/lib/incognito';
import { hasPendingProgress } from '@/lib/progress-outbox';
import { invalidateSavedReadingProgress } from '@/lib/query-client';
import { queueReaderProgressBeacons } from '@/lib/reader-progress-beacon';
import { reportError } from '@/lib/report-error';
import { useReadingClock } from '@/lib/use-reading-clock';

/** How often a playing episode saves its position. A save is tiny, but one per
 * `timeupdate` (four a second) would be a flood. */
export const EPISODE_SAVE_INTERVAL_MS = 10_000;
const SAVE_FAILED = "Your watching progress isn't being saved.";

export type EpisodeTarget = {
  source: string;
  mangaSlug: string;
  mangaId: string;
  title: string;
  sourceChapterKey: string;
  chapterNumber: number;
};

/**
 * Saves where an episode was left off: every few seconds while it plays, and at once on
 * pause, seek, the end, or leaving the page. Each save also adds the time spent watching
 * to history, the way the reader adds reading time. Incognito sources save nothing.
 *
 * Returns `report(position, duration, now?)`: the player calls it on every time update and
 * passes `now` for the moments that must save straight away.
 */
export function useEpisodeProgress(target: EpisodeTarget | null) {
  const targetRef = useRef(target);
  const latest = useRef<{ position: number; duration?: number } | null>(null);
  const lastSaved = useRef(Date.now());
  const takeElapsed = useReadingClock();

  const flush = useCallback(
    (episodeOverride?: EpisodeTarget | null, useBeacon = false) => {
      const episode = episodeOverride !== undefined ? episodeOverride : targetRef.current;
      const at = latest.current;
      if (!episode || !at) return;
      latest.current = null;
      lastSaved.current = Date.now();
      const time_read = takeElapsed();
      if (isSourceIncognito(episode.source)) return;

      const position = Math.max(0, Math.trunc(at.position));
      const duration = at.duration && at.duration > 0 ? Math.trunc(at.duration) : undefined;
      const positionBody = {
        source: episode.source,
        chapter_number: episode.chapterNumber,
        position_sec: position,
        duration_sec: duration,
      };
      const historyBody = {
        source: episode.source,
        manga_slug: episode.mangaSlug,
        manga_id: episode.mangaId,
        title: episode.title.trim().slice(0, 1000),
        source_chapter_key: episode.sourceChapterKey,
        pages_read: 0,
        time_read,
      };

      const savePos = () =>
        saveEpisodePosition(episode.mangaSlug, episode.sourceChapterKey, at.position, at.duration, {
          source: episode.source,
          chapter_number: episode.chapterNumber,
        })
          .then(invalidateSavedReadingProgress)
          .catch((error) => reportError(error, SAVE_FAILED));
      const saveHist = () =>
        addHistory(historyBody).catch((error) => reportError(error, SAVE_FAILED));

      if (
        useBeacon &&
        typeof buildApiUrl === 'function' &&
        typeof usesLocalFirstDataSync === 'function' &&
        !usesLocalFirstDataSync() &&
        (typeof navigator === 'undefined' || navigator.onLine) &&
        !hasPendingProgress()
      ) {
        const positionUrl = buildApiUrl(
          `/chapter/${encodeURIComponent(episode.mangaSlug)}/${encodeURIComponent(episode.sourceChapterKey)}/position`,
        );
        const historyUrl = buildApiUrl('/history/add');
        const queued = queueReaderProgressBeacons(
          positionUrl,
          positionBody,
          historyUrl,
          historyBody,
        );
        if (queued?.progressQueued || queued?.historyQueued) invalidateSavedReadingProgress();
        if (queued?.progressQueued && queued.historyQueued) return;
        if (queued?.progressQueued) {
          void saveHist();
          return;
        }
        if (queued?.historyQueued) {
          void savePos();
          return;
        }
      }

      void savePos();
      void saveHist();
    },
    [takeElapsed],
  );

  const report = useCallback(
    (position: number, duration: number | undefined, now = false) => {
      if (!Number.isFinite(position)) return;
      latest.current = {
        position,
        duration: duration && Number.isFinite(duration) ? duration : undefined,
      };
      if (now || Date.now() - lastSaved.current >= EPISODE_SAVE_INTERVAL_MS) flush();
    },
    [flush],
  );

  // Switching episodes saves the one being left using the captured target (not the next
  // episode's render-time target), then resets pending position state for the new episode.
  const key = target ? `${target.source}\0${target.mangaSlug}\0${target.sourceChapterKey}` : '';
  useEffect(() => {
    targetRef.current = target;
    latest.current = null;
    lastSaved.current = Date.now();
    const activeTarget = target;
    return () => {
      flush(activeTarget);
    };
    // `key` identifies the episode; `target` carries its metadata for the active key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, flush]);

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') flush(undefined, true);
    };
    const onPageHide = () => flush(undefined, true);
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [flush]);

  return { report };
}
