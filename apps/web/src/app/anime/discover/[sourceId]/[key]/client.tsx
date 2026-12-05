'use client';

import { useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { buildImageProxyUrl } from '@projekt-manga/api-client';
import type { MangaDetails } from '@projekt-manga/types';
import { ArrowDownUp, Check, ChevronLeft, Play, Plus } from 'lucide-react';
import { Cover } from '@/components/cover';
import { addSourceMangaToLibrary } from '@/lib/discover-actions';
import { useMangaLibrary, useSources } from '@/lib/library-store';
import { reportError } from '@/lib/report-error';
import { toast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';

/** Long lists get a filter; short ones don't need it. */
const FILTER_FROM = 24;

const STATUS_LABELS: Record<string, string> = {
  ONGOING: 'Airing',
  COMPLETED: 'Finished',
  HIATUS: 'On hiatus',
  CANCELLED: 'Cancelled',
};

const formatDate = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
};

/**
 * One anime from a source: what it is, its episodes, and a way to watch or keep it. Watching
 * needs a row to save progress against, so the first play creates one outside the library;
 * "Add to library" makes it a library title.
 */
export function AnimePreviewClient({
  sourceId,
  details,
}: {
  sourceId: string;
  details: MangaDetails;
}) {
  const router = useRouter();
  const { sources } = useSources('anime');
  const { manga: library, refresh } = useMangaLibrary();
  const sourceName = sources.find((source) => source.id === sourceId)?.name ?? 'Source';
  const libraryRow = library.find((item) => item.source === sourceId && item.slug === details.slug);

  const [rowId, setRowId] = useState<string | null>(null);
  const [busy, setBusy] = useState<'watch' | 'add' | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [newestFirst, setNewestFirst] = useState(false);
  const [filter, setFilter] = useState('');

  const episodes = useMemo(() => {
    const sorted = [...details.chapters].sort((a, b) => a.chapter_number - b.chapter_number);
    const ordered = newestFirst ? sorted.reverse() : sorted;
    const needle = filter.trim().toLowerCase();
    return needle
      ? ordered.filter(
          (episode) =>
            String(episode.chapter_number).includes(needle) ||
            episode.name.toLowerCase().includes(needle),
        )
      : ordered;
  }, [details.chapters, newestFirst, filter]);
  const first = [...details.chapters].sort((a, b) => a.chapter_number - b.chapter_number)[0];

  // Deduped: two clicks at once must not create two rows.
  const ensuring = useRef<Promise<string> | null>(null);
  const ensureRow = (): Promise<string> => {
    const known = libraryRow?.id ?? rowId;
    if (known) return Promise.resolve(known);
    ensuring.current ??= addSourceMangaToLibrary(sourceId, details, details, false)
      .then((id) => {
        setRowId(id);
        return id;
      })
      .finally(() => {
        ensuring.current = null;
      });
    return ensuring.current;
  };

  const watch = async (episodeKey: string) => {
    setBusy('watch');
    try {
      const id = await ensureRow();
      router.push(`/watch/${id}?key=${encodeURIComponent(episodeKey)}`);
    } catch (error) {
      reportError(error, "Couldn't open that episode.");
      setBusy(null);
    }
  };

  const add = async () => {
    setBusy('add');
    try {
      const id = await addSourceMangaToLibrary(sourceId, details, details, true);
      setRowId(id);
      await refresh();
      toast({ title: `${details.title} added to your library` });
    } catch (error) {
      reportError(error, "Couldn't add it to your library.");
    } finally {
      setBusy(null);
    }
  };

  const coverUrl = details.thumbnail_url
    ? buildImageProxyUrl(details.thumbnail_url, sourceId)
    : null;
  const status = STATUS_LABELS[details.status?.toUpperCase?.() ?? ''];
  const synopsis = details.description?.trim();

  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-6">
      <button
        type="button"
        onClick={() => router.back()}
        className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ChevronLeft className="h-4 w-4" aria-hidden /> Back
      </button>

      <section className="relative isolate overflow-hidden rounded-3xl border border-border/50 bg-card/30">
        {/* The poster itself, blurred, as the page's ambient backdrop. */}
        {coverUrl && (
          <div aria-hidden className="absolute inset-0 -z-10">
            {/* eslint-disable-next-line @next/next/no-img-element -- decorative, proxied */}
            <img
              src={coverUrl}
              alt=""
              className="h-full w-full scale-125 object-cover opacity-40 blur-3xl saturate-150"
            />
            <div className="absolute inset-0 bg-gradient-to-b from-background/20 via-background/70 to-background" />
          </div>
        )}
        <div className="grid gap-6 p-5 md:grid-cols-[13rem_1fr] md:gap-10 md:p-8">
          <Cover
            src={coverUrl}
            alt=""
            sourceId={sourceId}
            className="mx-auto aspect-[2/3] w-40 shadow-2xl ring-1 ring-white/10 md:w-full"
            rounded="rounded-2xl"
            priority
          />
          <div className="min-w-0 space-y-4">
            <div className="space-y-2">
              <h1 className="text-display text-3xl leading-tight md:text-4xl">{details.title}</h1>
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
                <span>{sourceName}</span>
                {status && <span aria-hidden>·</span>}
                {status && (
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <span
                      aria-hidden
                      className={cn(
                        'h-2 w-2 rounded-full',
                        status === 'Airing' ? 'bg-emerald-500' : 'bg-muted-foreground',
                      )}
                    />
                    {status}
                  </span>
                )}
                <span aria-hidden>·</span>
                <span>
                  {details.chapters.length} {details.chapters.length === 1 ? 'episode' : 'episodes'}
                </span>
              </p>
              {details.genres.length > 0 && (
                <ul className="flex flex-wrap gap-1.5" aria-label="Genres">
                  {details.genres.slice(0, 12).map((genre) => (
                    <li
                      key={genre}
                      className="rounded-full border border-border/60 px-2.5 py-0.5 text-xs text-muted-foreground"
                    >
                      {genre}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={!first || busy !== null}
                onClick={() => first && void watch(first.id)}
                className="inline-flex items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground shadow-glow transition hover:opacity-90 disabled:opacity-50"
              >
                <Play className="h-4 w-4 fill-current" aria-hidden />
                {busy === 'watch'
                  ? 'Opening…'
                  : first
                    ? `Watch episode ${first.chapter_number}`
                    : 'No episodes'}
              </button>
              {libraryRow ? (
                <Link
                  href={`/manga/${libraryRow.id}`}
                  className="inline-flex items-center gap-2 rounded-full border border-border/60 px-5 py-2.5 text-sm font-medium hover:bg-accent"
                >
                  <Check className="h-4 w-4" aria-hidden /> In your library
                </Link>
              ) : (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void add()}
                  className="inline-flex items-center gap-2 rounded-full border border-border/60 px-5 py-2.5 text-sm font-medium hover:bg-accent disabled:opacity-50"
                >
                  <Plus className="h-4 w-4" aria-hidden />
                  {busy === 'add' ? 'Adding…' : 'Add to library'}
                </button>
              )}
            </div>

            {synopsis && (
              <div>
                <p
                  className={cn(
                    'whitespace-pre-line text-sm leading-relaxed text-muted-foreground',
                    !expanded && 'line-clamp-4',
                  )}
                >
                  {synopsis}
                </p>
                {synopsis.length > 280 && (
                  <button
                    type="button"
                    onClick={() => setExpanded((value) => !value)}
                    aria-expanded={expanded}
                    className="mt-1 text-sm font-medium text-primary hover:underline"
                  >
                    {expanded ? 'Show less' : 'Show more'}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="mt-10" aria-labelledby="episodes-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="episodes-heading" className="text-display text-2xl">
            Episodes
          </h2>
          <div className="flex items-center gap-2">
            {details.chapters.length >= FILTER_FROM && (
              <input
                type="search"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="Find an episode"
                aria-label="Find an episode"
                className="h-9 w-44 rounded-full border border-border/60 bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary"
              />
            )}
            <button
              type="button"
              onClick={() => setNewestFirst((value) => !value)}
              aria-label={newestFirst ? 'Show oldest first' : 'Show newest first'}
              className="inline-flex h-9 items-center gap-1.5 rounded-full border border-border/60 px-3 text-sm hover:bg-accent"
            >
              <ArrowDownUp className="h-4 w-4" aria-hidden />
              {newestFirst ? 'Newest first' : 'Oldest first'}
            </button>
          </div>
        </div>

        {episodes.length === 0 ? (
          <p className="mt-6 text-sm text-muted-foreground">
            {filter ? 'No episode matches that.' : 'This source lists no episodes yet.'}
          </p>
        ) : (
          <ol className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {episodes.map((episode) => {
              const date = formatDate(episode.release_date);
              const label = `Episode ${episode.chapter_number}`;
              return (
                <li key={episode.id}>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void watch(episode.id)}
                    className="group flex w-full items-center gap-3 rounded-2xl border border-border/50 bg-card/40 p-2.5 text-left transition hover:border-primary/50 hover:bg-accent focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-60"
                  >
                    <span className="relative grid h-12 w-12 shrink-0 place-items-center rounded-xl bg-muted text-sm font-semibold tabular-nums text-muted-foreground">
                      <span className="transition group-hover:opacity-0">
                        {episode.chapter_number}
                      </span>
                      <Play
                        className="absolute h-5 w-5 fill-current text-primary opacity-0 transition group-hover:opacity-100"
                        aria-hidden
                      />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{label}</span>
                      {episode.name && episode.name !== label && (
                        <span className="block truncate text-xs text-muted-foreground">
                          {episode.name}
                        </span>
                      )}
                    </span>
                    {date && <span className="shrink-0 text-xs text-muted-foreground">{date}</span>}
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </main>
  );
}
