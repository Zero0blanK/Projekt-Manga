'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  getEpisodeStreams,
  getMangaChapters,
  type MangaChapterRecord,
} from '@projekt-manga/api-client';
import type { EpisodeStreams } from '@projekt-manga/types';
import type { Manga } from '@/lib/manga-data';
import { Button } from '@/components/ui/button';
import { EpisodePlayer } from '@/components/player/episode-player';
import { useEpisodeProgress } from '@/components/player/use-episode-progress';
import { useWakeLock } from '@/lib/use-wake-lock';
import { cn } from '@/lib/utils';
import { formatPlaybackTime, pickEpisode, resumeAt, watchHref } from '@/lib/watch';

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
              episodes.find((episode) => episode.source_chapter_key === requestedKey)?.id ??
              null,
          )
        : undefined,
    [episodes, requested, requestedKey],
  );
  const next = episodes && episode ? episodes[episodes.indexOf(episode) + 1] : undefined;

  useEffect(() => {
    if (!episode) return;
    const controller = new AbortController();
    setStreams(null);
    setStreamError(null);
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

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-6 lg:flex-row">
      <section className="flex min-w-0 flex-1 flex-col gap-3">
        <Link href={`/manga/${manga.id}`} className="text-sm text-muted-foreground hover:underline">
          ← {manga.title}
        </Link>
        <h1 className="text-xl font-semibold">
          {episode ? `Episode ${episode.chapter_number}` : manga.title}
          {episode?.name && episode.name !== `Episode ${episode.chapter_number}` && (
            <span className="ml-2 font-normal text-muted-foreground">{episode.name}</span>
          )}
        </h1>

        {(listFailed || streamError) && (
          <div role="alert" className="rounded-xl border border-destructive/40 p-4 text-sm">
            {listFailed ? "Couldn't load the episode list." : streamError}
            <Button variant="link" onClick={() => setRetry((value) => value + 1)}>
              Try again
            </Button>
          </div>
        )}
        {episodes?.length === 0 && <p className="text-muted-foreground">No episodes yet.</p>}
        {!streams && !streamError && !listFailed && episodes?.length !== 0 && (
          <div className="aspect-video w-full animate-pulse rounded-xl bg-muted" aria-busy />
        )}
        {streams && episode && (
          <EpisodePlayer
            key={episode.id}
            streams={streams}
            startAt={resumeAt(episode.last_position_sec, episode.duration_sec)}
            onTime={report}
            onEnded={() => {
              if (next) router.replace(watchHref(manga.id, next.id));
            }}
          />
        )}
        {next && (
          <Button
            className="self-start"
            variant="secondary"
            onClick={() => router.replace(watchHref(manga.id, next.id))}
          >
            Next: Episode {next.chapter_number}
          </Button>
        )}
      </section>

      <nav aria-label="Episodes" className="lg:w-72">
        <h2 className="mb-2 text-sm font-medium text-muted-foreground">Episodes</h2>
        <ol className="flex max-h-[70vh] flex-col gap-1 overflow-y-auto">
          {episodes?.map((item) => (
            <li key={item.id}>
              <Link
                href={watchHref(manga.id, item.id)}
                replace
                aria-current={item.id === episode?.id ? 'true' : undefined}
                className={cn(
                  'flex items-center justify-between rounded-lg px-3 py-2 text-sm hover:bg-muted',
                  item.id === episode?.id && 'bg-muted font-medium',
                  item.is_read && 'text-muted-foreground',
                )}
              >
                <span>Episode {item.chapter_number}</span>
                {item.is_read ? (
                  <span className="text-xs">Watched</span>
                ) : item.last_position_sec ? (
                  <span className="text-xs">{formatPlaybackTime(item.last_position_sec)}</span>
                ) : null}
              </Link>
            </li>
          ))}
        </ol>
      </nav>
    </main>
  );
}
