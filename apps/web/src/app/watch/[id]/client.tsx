'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  getEpisodeStreams,
  getMangaChapters,
  type MangaChapterRecord,
} from '@projekt-manga/api-client';
import type { EpisodeStreams } from '@projekt-manga/types';
import { Check, ChevronLeft, ChevronRight, ListVideo, Play, RotateCw, X } from 'lucide-react';
import type { Manga } from '@/lib/manga-data';
import { EpisodePlayer } from '@/components/player/episode-player';
import { useEpisodeProgress } from '@/components/player/use-episode-progress';
import { useWakeLock } from '@/lib/use-wake-lock';
import { cn } from '@/lib/utils';
import { formatPlaybackTime, pickEpisode, resumeAt, watchHref } from '@/lib/watch';

/** Seconds the "Up next" card waits before playing the next episode. */
const UP_NEXT_SECONDS = 5;

const episodeLabel = (episode: MangaChapterRecord) => `Episode ${episode.chapter_number}`;
const extraName = (episode: MangaChapterRecord) =>
  episode.name && episode.name !== episodeLabel(episode) ? episode.name : null;

/** How far through an episode is, 0..1, from its saved position and length. */
const progressOf = (episode: MangaChapterRecord) =>
  episode.is_read
    ? 1
    : episode.duration_sec && episode.last_position_sec
      ? Math.min(1, episode.last_position_sec / episode.duration_sec)
      : 0;

export function WatchPageClient({ manga }: { manga: Manga }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const requested = searchParams.get('ep');
  // From a source preview: the source's own key, before the episode's row id is known.
  const requestedKey = searchParams.get('key');
  const [episodes, setEpisodes] = useState<MangaChapterRecord[] | null>(null);
  const [listFailed, setListFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [streams, setStreams] = useState<EpisodeStreams | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [upNext, setUpNext] = useState<number | null>(null);
  useWakeLock(true);

  useEffect(() => {
    const controller = new AbortController();
    setListFailed(false);
    getMangaChapters(manga.id, manga.slug, manga.source, controller.signal)
      .then((rows) => {
        if (controller.signal.aborted) return;
        setEpisodes(
          rows
            .filter((row) => row.manga_id === null || row.manga_id === manga.id)
            .sort((a, b) => a.chapter_number - b.chapter_number),
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) setListFailed(true);
      });
    return () => controller.abort();
  }, [manga.id, manga.slug, manga.source, retry]);

  const episode = useMemo(
    () =>
      episodes
        ? pickEpisode(
            episodes,
            requested ??
              episodes.find((item) => item.source_chapter_key === requestedKey)?.id ??
              null,
          )
        : undefined,
    [episodes, requested, requestedKey],
  );
  const index = episodes && episode ? episodes.indexOf(episode) : -1;
  const previous = index > 0 ? episodes![index - 1] : undefined;
  const next = episodes && index >= 0 ? episodes[index + 1] : undefined;

  useEffect(() => {
    if (!episode) return;
    const controller = new AbortController();
    setStreams(null);
    setStreamError(null);
    setUpNext(null);
    getEpisodeStreams(manga.source, episode.source_chapter_key, manga.slug, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setStreams(result);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setStreamError(
          error instanceof Error && error.message
            ? error.message
            : "This episode's video couldn't be found.",
        );
      });
    return () => controller.abort();
  }, [episode, manga.source, manga.slug, retry]);

  const go = (target: MangaChapterRecord) => router.replace(watchHref(manga.id, target.id));

  // "Up next": counts down after an episode ends, then plays the next one.
  const nextRef = useRef(next);
  nextRef.current = next;
  useEffect(() => {
    if (upNext === null) return;
    if (upNext <= 0) {
      if (nextRef.current) router.replace(watchHref(manga.id, nextRef.current.id));
      return;
    }
    const timer = setTimeout(() => setUpNext((value) => (value === null ? null : value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [upNext, manga.id, router]);

  const { report } = useEpisodeProgress(
    episode
      ? {
          source: manga.source,
          mangaSlug: manga.slug,
          mangaId: manga.id,
          title: manga.title,
          sourceChapterKey: episode.source_chapter_key,
          chapterNumber: episode.chapter_number,
        }
      : null,
  );

  // Keeps the playing episode in view in the episode list.
  const current = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    current.current?.scrollIntoView({ block: 'nearest' });
  }, [episode?.id]);

  return (
    <main className="relative isolate min-h-screen">
      {/* The show's own poster, blurred, as the room the player sits in. */}
      {manga.thumbnailUrl && (
        <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[70vh]">
          {/* eslint-disable-next-line @next/next/no-img-element -- decorative backdrop */}
          <img
            src={manga.thumbnailUrl}
            alt=""
            className="h-full w-full scale-110 object-cover opacity-30 blur-3xl saturate-150"
          />
          <div className="absolute inset-0 bg-gradient-to-b from-background/10 via-background/60 to-background" />
        </div>
      )}

      <div className="mx-auto flex w-full max-w-[96rem] flex-col gap-6 px-4 py-5 lg:flex-row lg:px-6">
        <section className="flex min-w-0 flex-1 flex-col gap-4" aria-label="Player">
          <header className="flex items-start gap-3">
            <Link
              href={`/manga/${manga.id}`}
              aria-label={`Back to ${manga.title}`}
              className="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-full bg-background/60 backdrop-blur transition hover:bg-accent"
            >
              <ChevronLeft className="h-5 w-5" aria-hidden />
            </Link>
            <div className="min-w-0">
              <p className="truncate text-sm text-muted-foreground">{manga.title}</p>
              <h1 className="truncate text-xl font-semibold leading-tight md:text-2xl">
                {episode ? episodeLabel(episode) : 'Loading…'}
                {episode && extraName(episode) && (
                  <span className="ml-2 font-normal text-muted-foreground">
                    {extraName(episode)}
                  </span>
                )}
              </h1>
            </div>
          </header>

          <div className="relative overflow-hidden rounded-2xl bg-black shadow-2xl ring-1 ring-white/10">
            {streams && episode ? (
              <EpisodePlayer
                key={episode.id}
                streams={streams}
                startAt={resumeAt(episode.last_position_sec, episode.duration_sec)}
                onTime={report}
                onEnded={() => {
                  if (next) setUpNext(UP_NEXT_SECONDS);
                }}
              />
            ) : listFailed || streamError ? (
              <div
                role="alert"
                className="flex aspect-video flex-col items-center justify-center gap-3 p-6 text-center text-white"
              >
                <p className="max-w-md text-sm text-white/80">
                  {listFailed ? "Couldn't load the episode list." : streamError}
                </p>
                <button
                  type="button"
                  onClick={() => setRetry((value) => value + 1)}
                  className="inline-flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-medium text-black"
                >
                  <RotateCw className="h-4 w-4" aria-hidden /> Try again
                </button>
              </div>
            ) : episodes?.length === 0 ? (
              <p className="flex aspect-video items-center justify-center text-sm text-white/70">
                No episodes yet.
              </p>
            ) : (
              <div
                className="aspect-video animate-pulse bg-white/5"
                aria-busy
                aria-label="Loading video"
              />
            )}

            {upNext !== null && next && (
              <div className="absolute bottom-16 right-4 w-72 rounded-2xl bg-black/80 p-4 text-white shadow-xl backdrop-blur">
                <p className="text-xs uppercase tracking-wide text-white/60">
                  Up next in {upNext}s
                </p>
                <p className="mt-1 truncate font-medium">
                  {episodeLabel(next)}
                  {extraName(next) && <span className="text-white/70"> · {extraName(next)}</span>}
                </p>
                <div className="mt-3 flex gap-2">
                  <button
                    type="button"
                    onClick={() => go(next)}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-full bg-white px-3 py-1.5 text-sm font-medium text-black"
                  >
                    <Play className="h-4 w-4 fill-current" aria-hidden /> Play now
                  </button>
                  <button
                    type="button"
                    onClick={() => setUpNext(null)}
                    aria-label="Cancel up next"
                    className="grid h-8 w-8 place-items-center rounded-full bg-white/10 hover:bg-white/20"
                  >
                    <X className="h-4 w-4" aria-hidden />
                  </button>
                </div>
              </div>
            )}
          </div>

          {episodes && episode && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground">
                {index + 1} of {episodes.length}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={!previous}
                  onClick={() => previous && go(previous)}
                  className="inline-flex h-9 items-center gap-1 rounded-full border border-border/60 bg-background/60 px-3 text-sm backdrop-blur transition hover:bg-accent disabled:opacity-40"
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden /> Previous
                </button>
                <button
                  type="button"
                  disabled={!next}
                  onClick={() => next && go(next)}
                  className="inline-flex h-9 items-center gap-1 rounded-full bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-40"
                >
                  Next episode <ChevronRight className="h-4 w-4" aria-hidden />
                </button>
              </div>
            </div>
          )}
        </section>

        <nav
          aria-label="Episodes"
          className="flex flex-col overflow-hidden rounded-2xl border border-border/50 bg-card/60 backdrop-blur lg:sticky lg:top-20 lg:max-h-[calc(100vh-6rem)] lg:w-[22rem] lg:self-start"
        >
          <h2 className="flex items-center gap-2 border-b border-border/50 px-4 py-3 text-sm font-semibold">
            <ListVideo className="h-4 w-4 text-muted-foreground" aria-hidden />
            Episodes
            {episodes && (
              <span className="font-normal text-muted-foreground">{episodes.length}</span>
            )}
          </h2>
          <ol className="max-h-[60vh] overflow-y-auto p-2 lg:max-h-none">
            {!episodes &&
              Array.from({ length: 8 }, (_, item) => (
                <li key={item} aria-hidden className="m-1 h-12 animate-pulse rounded-xl bg-muted" />
              ))}
            {episodes?.map((item) => {
              const playing = item.id === episode?.id;
              const progress = progressOf(item);
              return (
                <li key={item.id}>
                  <Link
                    ref={playing ? current : undefined}
                    href={watchHref(manga.id, item.id)}
                    replace
                    aria-current={playing ? 'true' : undefined}
                    className={cn(
                      'group relative flex items-center gap-3 overflow-hidden rounded-xl px-3 py-2.5 transition',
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
                        {extraName(item) ?? episodeLabel(item)}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {playing
                          ? 'Now playing'
                          : item.is_read
                            ? 'Watched'
                            : item.last_position_sec
                              ? `${formatPlaybackTime(item.last_position_sec)} watched`
                              : episodeLabel(item)}
                      </span>
                    </span>
                    {item.is_read && !playing && (
                      <Check
                        className="h-4 w-4 shrink-0 text-muted-foreground"
                        aria-label="Watched"
                      />
                    )}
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
        </nav>
      </div>
    </main>
  );
}
