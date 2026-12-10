'use client';

import { useCallback, useEffect, useRef } from 'react';
import { addHistory, saveEpisodePosition } from '@projekt-manga/api-client';
import { isSourceIncognito } from '@/lib/incognito';
import { invalidateSavedReadingProgress } from '@/lib/query-client';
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
 *
 * shortcut: a closing tab saves through a normal request, not a beacon; the progress
 * outbox keeps it when that fails, but a request killed mid-flight is lost. Use
 * queueReaderProgressBeacons as the reader does if that loses positions in practice.
 */
export function useEpisodeProgress(target: EpisodeTarget | null) {
  const targetRef = useRef(target);
  const latest = useRef<{ position: number; duration?: number } | null>(null);
  const lastSaved = useRef(Date.now());
  const takeElapsed = useReadingClock();

  const flush = useCallback(
    (episodeOverride?: EpisodeTarget | null) => {
      const episode = episodeOverride !== undefined ? episodeOverride : targetRef.current;
      const at = latest.current;
      if (!episode || !at) return;
      latest.current = null;
      lastSaved.current = Date.now();
      const time_read = takeElapsed();
      if (isSourceIncognito(episode.source)) return;
      saveEpisodePosition(episode.mangaSlug, episode.sourceChapterKey, at.position, at.duration, {
        source: episode.source,
        chapter_number: episode.chapterNumber,
      })
        .then(invalidateSavedReadingProgress)
        .catch((error) => reportError(error, SAVE_FAILED));
      addHistory({
        source: episode.source,
        manga_slug: episode.mangaSlug,
        manga_id: episode.mangaId,
        title: episode.title.trim().slice(0, 1000),
        source_chapter_key: episode.sourceChapterKey,
        pages_read: 0,
        time_read,
      }).catch((error) => reportError(error, SAVE_FAILED));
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
      if (document.visibilityState === 'hidden') flush();
    };
    const onPageHide = () => flush();
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [flush]);

  return { report };
}
