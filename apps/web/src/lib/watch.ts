import type { MangaChapterRecord } from '@projekt-manga/api-client';

/** The watch page for an anime title, at one episode or (without `episodeId`) wherever the
 * viewer is up to. */
export const watchHref = (mangaId: string, episodeId?: string) =>
  `/watch/${mangaId}${episodeId ? `?ep=${encodeURIComponent(episodeId)}` : ''}`;

/** The episode to open: the one asked for, else the first not yet watched, else the first. */
export function pickEpisode(episodes: MangaChapterRecord[], requested: string | null) {
  return (
    (requested && episodes.find((episode) => episode.id === requested)) ||
    episodes.find((episode) => !episode.is_read) ||
    episodes[0]
  );
}

/** "12:05" for a position in seconds. */
export const formatPlaybackTime = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

/** Within this many seconds of the end, a saved position is treated as finished and the
 * episode starts over instead of resuming into the credits. */
const RESUME_TAIL_SEC = 30;

export function resumeAt(position: number | undefined, duration: number | null | undefined) {
  if (!position || position < 5) return 0;
  if (duration && position > duration - RESUME_TAIL_SEC) return 0;
  return position;
}

/** A title's preview page, before it is in the library. */
export const animePreviewHref = (sourceId: string, key: string) =>
  `/anime/discover/${encodeURIComponent(sourceId)}/${encodeURIComponent(key)}`;
