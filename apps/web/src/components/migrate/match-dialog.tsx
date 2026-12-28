'use client';

import { useLatest } from '@/lib/use-latest';
import { useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, Loader2, Search } from 'lucide-react';
import {
  buildImageProxyUrl,
  getSourceMangaDetails,
  searchSourceMangaPage,
} from '@projekt-manga/api-client';
import type { MangaDetails, Mangas } from '@projekt-manga/types';
import type { Manga } from '@/lib/manga-data';
import type { FoundTitle } from '@/lib/title-match';
import { metaOf } from '@/lib/content-kinds';
import { formatSourceLabel } from '@/lib/source-label';
import { Cover } from '@/components/cover';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

type SourceLabel = { id: string; name: string };

type View = { kind: 'preview'; found: FoundTitle } | { kind: 'search' };

const toFound = (item: Mangas): FoundTitle => ({
  sourceId: item.source,
  slug: item.slug || item.id,
  title: item.title,
  thumbnailUrl: item.thumbnail_url,
  score: 1,
});

/**
 * One title of a bulk migration: previews the replacement it will move to, or searches the
 * target sources by hand for one and previews it before it is used.
 */
export function MatchDialog({
  manga,
  match,
  sources,
  startWithSearch,
  onUse,
  onClose,
}: {
  manga: Manga;
  match: FoundTitle | null;
  /** The sources the reader chose to migrate to, in order. */
  sources: SourceLabel[];
  startWithSearch: boolean;
  onUse: (found: FoundTitle) => void;
  onClose: () => void;
}) {
  const [view, setView] = useState<View>(
    match && !startWithSearch ? { kind: 'preview', found: match } : { kind: 'search' },
  );
  const [query, setQuery] = useState(manga.title);
  const [sourceId, setSourceId] = useState(match?.sourceId ?? sources[0]?.id ?? '');
  const [results, setResults] = useState<{
    state: 'idle' | 'loading' | 'error' | 'ready';
    items: Mangas[];
  }>({ state: 'idle', items: [] });
  const [details, setDetails] = useState<{
    key: string;
    state: 'loading' | 'error' | 'ready';
    value: MangaDetails | null;
  } | null>(null);
  const nameOf = (id: string) => formatSourceLabel(id, sources);

  const search = (source = sourceId) => {
    if (!source || !query.trim()) return;
    setSourceId(source);
    setResults({ state: 'loading', items: [] });
    searchSourceMangaPage(source, { query: query.trim(), limit: 30 }).then(
      (page) => setResults({ state: 'ready', items: page.items }),
      () => setResults({ state: 'error', items: [] }),
    );
  };
  // The first search runs on its own when the dialog opens on it.
  const startSearch = useLatest(() => {
    if (results.state === 'idle') search();
  });
  useEffect(() => {
    if (view.kind === 'search') startSearch.current();
  }, [view.kind, startSearch]);

  const previewKey = view.kind === 'preview' ? `${view.found.sourceId}\0${view.found.slug}` : '';
  const previewSource = view.kind === 'preview' ? view.found.sourceId : null;
  const previewSlug = view.kind === 'preview' ? view.found.slug : null;
  useEffect(() => {
    if (previewSource === null || previewSlug === null) return;
    const controller = new AbortController();
    setDetails({ key: previewKey, state: 'loading', value: null });
    getSourceMangaDetails(previewSource, previewSlug, controller.signal).then(
      (value) => setDetails({ key: previewKey, state: 'ready', value }),
      () => {
        if (!controller.signal.aborted)
          setDetails({ key: previewKey, state: 'error', value: null });
      },
    );
    return () => controller.abort();
  }, [previewKey, previewSource, previewSlug]);

  const shown = details?.key === previewKey ? details : null;
  const chapters = shown?.value?.chapters ?? [];
  const latest = chapters.reduce(
    (best, chapter) =>
      Math.max(best, Number.isFinite(chapter.chapter_number) ? chapter.chapter_number : 0),
    0,
  );
  const delta = shown?.state === 'ready' ? chapters.length - manga.chapters : null;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {view.kind === 'preview' ? 'Replacement preview' : 'Choose a replacement'}
          </DialogTitle>
          <DialogDescription>
            For <span className="font-medium text-foreground">{manga.title}</span>
          </DialogDescription>
        </DialogHeader>
        {view.kind === 'preview' ? (
          <div className="space-y-4">
            <div className="flex flex-col gap-4 rounded-2xl border border-border/60 bg-surface/50 p-4 sm:flex-row">
              <div className="flex items-center gap-3 self-start sm:flex-col sm:gap-2">
                <div className="flex items-center gap-2.5">
                  <Cover
                    sourceId={manga.source}
                    src={manga.thumbnailUrl}
                    alt=""
                    className="aspect-[2/3] w-16 shrink-0 rounded-lg opacity-80 shadow-sm ring-1 ring-inset ring-foreground/10 sm:w-20"
                  />
                  <ArrowRight size={15} className="shrink-0 text-primary" aria-hidden="true" />
                  <Cover
                    src={
                      (shown?.value?.thumbnail_url ?? view.found.thumbnailUrl)
                        ? buildImageProxyUrl(
                            shown?.value?.thumbnail_url ?? view.found.thumbnailUrl,
                            view.found.sourceId,
                          )
                        : null
                    }
                    alt=""
                    className="aspect-[2/3] w-20 shrink-0 rounded-lg shadow-md ring-1 ring-inset ring-primary/30 sm:w-24"
                  />
                </div>
              </div>
              <div className="min-w-0 flex-1 space-y-2 text-sm">
                <div>
                  <h3 className="text-balance text-base font-semibold leading-snug text-foreground">
                    {shown?.value?.title ?? view.found.title}
                  </h3>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <span className="rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary">
                      {nameOf(view.found.sourceId)}
                    </span>
                    {delta !== null && (
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ${
                          delta > 0
                            ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                            : delta < 0
                              ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                              : 'bg-secondary text-muted-foreground'
                        }`}
                      >
                        {delta > 0 ? `+${delta}` : delta === 0 ? 'Same count' : `${delta}`}
                      </span>
                    )}
                  </div>
                </div>
                {shown?.state === 'loading' && (
                  <p className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Loader2 size={14} className="animate-spin text-primary" aria-hidden="true" />{' '}
                    Loading details…
                  </p>
                )}
                {shown?.state === 'error' && (
                  <p className="text-xs text-destructive">The source could not load this title.</p>
                )}
                {shown?.value && (
                  <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                    {!!shown.value.author?.length && (
                      <>
                        <dt className="text-muted-foreground">Author</dt>
                        <dd className="text-foreground">{shown.value.author.join(', ')}</dd>
                      </>
                    )}
                    <dt className="text-muted-foreground">Status</dt>
                    <dd className="capitalize text-foreground">
                      {shown.value.status.toLowerCase() || 'unknown'}
                    </dd>
                    <dt className="text-muted-foreground">{metaOf(manga).units}</dt>
                    <dd className="tabular-nums text-foreground">
                      {chapters.length}
                      {latest > 0 && ` · up to ${latest}`}
                      <span className="text-muted-foreground"> (yours: {manga.chapters})</span>
                    </dd>
                    {!!shown.value.genres.length && (
                      <>
                        <dt className="text-muted-foreground">Genres</dt>
                        <dd className="text-pretty text-foreground/90">
                          {shown.value.genres.slice(0, 8).join(', ')}
                        </dd>
                      </>
                    )}
                  </dl>
                )}
              </div>
            </div>
            {shown?.value?.description && (
              <p className="line-clamp-5 whitespace-pre-line text-pretty text-xs leading-relaxed text-muted-foreground sm:text-sm">
                {shown.value.description}
              </p>
            )}
            <div className="flex flex-wrap justify-between gap-2 border-t border-border/50 pt-3">
              <Button type="button" variant="outline" onClick={() => setView({ kind: 'search' })}>
                <Search size={14} className="mr-1.5" aria-hidden="true" />
                Search for another
              </Button>
              <Button
                type="button"
                disabled={shown?.state !== 'ready'}
                onClick={() => {
                  onUse(view.found);
                  onClose();
                }}
              >
                {match && match.sourceId === view.found.sourceId && match.slug === view.found.slug
                  ? 'Keep this one'
                  : 'Use this one'}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-3.5">
            {match && (
              <button
                type="button"
                onClick={() => setView({ kind: 'preview', found: match })}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
              >
                <ArrowLeft size={13} aria-hidden="true" /> Back to the current match
              </button>
            )}
            <form
              className="flex items-center gap-2 rounded-xl border border-border/80 bg-surface/50 p-1.5 pl-3 focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/25"
              onSubmit={(event) => {
                event.preventDefault();
                search();
              }}
            >
              <Search size={15} className="shrink-0 text-muted-foreground" aria-hidden="true" />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                aria-label="Title to search for"
                className="h-8 min-w-0 flex-1 bg-transparent text-sm outline-none"
              />
              <Button type="submit" size="sm" className="h-8 rounded-lg" disabled={!query.trim()}>
                Search
              </Button>
            </form>
            <div role="tablist" aria-label="Source to search" className="flex flex-wrap gap-1.5">
              {sources.map((source) => (
                <button
                  key={source.id}
                  type="button"
                  role="tab"
                  aria-selected={source.id === sourceId}
                  onClick={() => search(source.id)}
                  className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors duration-150 ${
                    source.id === sourceId
                      ? 'border-primary/60 bg-primary/10 text-primary'
                      : 'border-border/60 bg-surface/40 text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {source.name}
                </button>
              ))}
            </div>
            {results.state === 'loading' ? (
              <div
                role="status"
                aria-label={`Searching ${nameOf(sourceId)}`}
                className="grid grid-cols-3 gap-3 py-2 sm:grid-cols-4"
              >
                {[0, 1, 2, 3].map((slot) => (
                  <div key={slot} aria-hidden="true">
                    <div className="aspect-[2/3] w-full animate-pulse rounded-xl bg-secondary/70" />
                    <div className="mt-1.5 h-3 w-4/5 animate-pulse rounded bg-secondary/60" />
                  </div>
                ))}
              </div>
            ) : results.state === 'error' ? (
              <p className="rounded-xl border border-destructive/30 bg-destructive/[0.04] px-4 py-5 text-sm text-destructive">
                {nameOf(sourceId)} could not be searched.
              </p>
            ) : results.state === 'ready' && !results.items.length ? (
              <p className="rounded-xl border border-dashed border-border/70 px-4 py-6 text-center text-sm text-muted-foreground">
                Nothing found on {nameOf(sourceId)}. Try another source or a different title.
              </p>
            ) : (
              <ul className="grid grid-cols-3 gap-3 sm:grid-cols-4">
                {results.items.map((item) => (
                  <li key={`${item.source}:${item.id}`}>
                    <button
                      type="button"
                      onClick={() => setView({ kind: 'preview', found: toFound(item) })}
                      className="group w-full rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    >
                      <div className="overflow-hidden rounded-xl bg-secondary/50 shadow-sm ring-1 ring-inset ring-foreground/10">
                        <Cover
                          src={
                            item.thumbnail_url
                              ? buildImageProxyUrl(item.thumbnail_url, item.source)
                              : null
                          }
                          alt=""
                          className="aspect-[2/3] w-full transition-transform duration-200 ease-out group-hover:scale-[1.04]"
                        />
                      </div>
                      <span className="mt-1.5 line-clamp-2 text-pretty text-xs font-medium leading-snug text-foreground group-hover:text-primary">
                        {item.title}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
