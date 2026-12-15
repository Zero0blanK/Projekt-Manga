import libraryRepository from '../repositories/library.repository.js';
import mangaRepository from '../repositories/manga.repository.js';
import userLibraryRepository from '../repositories/userLibrary.repository.js';
import userMangaStateRepository from '../repositories/userMangaState.repository.js';
import trackerService from './tracker.service.js';
import { MangaNotFoundError } from '../utils/customErrors.js';
import { estimateRelease } from '../utils/releaseEstimate.js';
import { peekTitleMetadata, resolveEntries } from './animeMetadata.service.js';
import type { UpdateLibraryStateBody } from '@projekt-manga/schemas';

const getLibraryState = async (user_id?: string) => {
  if (user_id) {
    return await userMangaStateRepository.getForUser(user_id);
  }
  return await libraryRepository.getAll();
};

/**
 * When each library title's next chapter is expected. Titles without enough dated
 * history are left out rather than guessed at. A chapter's own release date is used when
 * the source gives one; otherwise when this server first saw it. An anime whose AniList
 * entry was already looked up (its title page was opened) uses the announced airing time.
 */
const getReleaseEstimates = async (user_id?: string) => {
  const titles = await mangaRepository.listLibraryChapterDates(user_id ?? null);
  const now = Date.now();
  const animeIds = titles
    .filter((t) => t.kind === 'anime' && t.chapter.length > 0)
    .map((t) => t.id);
  const entriesByManga = await resolveEntries(animeIds, user_id ?? null);
  const estimates = titles.map(({ id, title, kind, chapter }) => {
    const dated = chapter.map((row) => ({
      chapter_number: row.chapter_number,
      date: row.release_date ?? row.created_at,
    }));
    const estimate = estimateRelease(dated, now);
    if (kind !== 'anime' || dated.length === 0) return estimate && { manga_id: id, ...estimate };
    const airing = peekTitleMetadata({
      title,
      kind,
      ...(entriesByManga.get(id) ?? {}),
    })?.nextAiringEpisode;
    if (!airing || airing.airingAt * 1000 <= now) return estimate && { manga_id: id, ...estimate };
    return {
      manga_id: id,
      // A weekly show is the usual case when history is too short to tell.
      interval_days: estimate?.interval_days ?? 7,
      next_expected_at: new Date(airing.airingAt * 1000),
      last_chapter_at:
        estimate?.last_chapter_at ?? new Date(Math.max(...dated.map((row) => row.date.getTime()))),
    };
  });
  return estimates.filter((estimate) => estimate !== null);
};

const updateLibraryState = async (
  manga_id: string,
  patch: UpdateLibraryStateBody,
  user_id?: string,
) => {
  const manga = await mangaRepository.getMangaById(manga_id);
  if (!manga) {
    throw new MangaNotFoundError();
  }
  if (user_id) {
    const result = await userMangaStateRepository.upsert(user_id, manga.id, patch);
    // Sequence status + score pushes so trackers using check-then-create (Kitsu, Shikimori,
    // MangaUpdates) never race two concurrent POST creates for a newly linked title.
    if (patch.shelf_status !== undefined || patch.score !== undefined) {
      void (async () => {
        if (patch.shelf_status !== undefined) {
          await trackerService
            .pushStatusIfLinked(user_id, manga.id, patch.shelf_status)
            .catch((error) =>
              console.error(`[tracker] Status push failed for manga ${manga.id}:`, error),
            );
        }
        if (patch.score !== undefined) {
          await trackerService
            .pushScoreIfLinked(user_id, manga.id, patch.score)
            .catch((error) =>
              console.error(`[tracker] Score push failed for manga ${manga.id}:`, error),
            );
        }
      })();
    }
    return result;
  }
  // score is account-only (there's no anonymous personal-rating table, and tracker
  // linking itself requires an account) — stripped here rather than validated away,
  // since the same request body schema is shared by both the logged-in and anonymous
  // branches of this one endpoint.
  const { score: _score, ...anonymousPatch } = patch;
  return await libraryRepository.upsert(manga.id, anonymousPatch);
};

/** Called whenever new chapters land for a manga so a previously-seen "new chapter"
 * notification becomes unread again. Shared trigger (source polling isn't scoped to any
 * one account), so it resets the notification for every account that has this manga in
 * their library too, not just the anonymous shared state. */
const resetNotification = async (manga_id: string) => {
  await libraryRepository.upsert(manga_id, { notification_read: false });

  const followerIds = await userLibraryRepository.getUserIdsForManga(manga_id);
  for (const user_id of followerIds) {
    await userMangaStateRepository.upsert(user_id, manga_id, { notification_read: false });
  }
};

const libraryService = {
  getLibraryState,
  getReleaseEstimates,
  updateLibraryState,
  resetNotification,
};

export default libraryService;
