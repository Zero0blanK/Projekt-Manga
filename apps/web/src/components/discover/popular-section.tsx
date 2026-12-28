'use client';

import { memo, useEffect, useMemo, useState } from 'react';
import { reportError } from '@/lib/report-error';
import { useLinkStatus } from 'next/link';
import { toast } from '@/hooks/use-toast';
import type { ContentKind, Mangas } from '@projekt-manga/types';
import { KIND_META } from '@/lib/content-kinds';
import { useDuplicateCheckedAdd } from '@/components/discover/duplicate-manga-dialog';
import { buildImageProxyUrl } from '@projekt-manga/api-client';
import { useMangaLibrary } from '@/lib/library-store';
import type { Manga } from '@/lib/manga-data';
import { isInLibrary } from '@/lib/library-titles';
import { PosterCard } from '@/components/media';
import { Check, Loader2, Plus } from 'lucide-react';
import { rememberSourcePreview } from '@/lib/source-preview-seed';

/** After this long still opening, the card says the connection is slow. */
export const SLOW_OPEN_MS = 4000;

/**
 * Reports whether the `<Link>` it sits in is navigating. On a slow connection the title
 * page's loading screen may not have been prefetched yet, so the router waits for the
 * server before anything changes; this lets the card show that the click was taken.
 */
function LinkPending({ onChange }: { onChange: (pending: boolean) => void }) {
  const { pending } = useLinkStatus();
  useEffect(() => onChange(pending), [pending, onChange]);
  return null;
}

/**
 * Over the cover while its title page opens. Always rendered, so nothing shifts; it fades
 * in only after a short delay (`.link-pending` in styles.css), so a fast open never flashes.
 */
function OpeningOverlay({ opening }: { opening: boolean }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!opening) {
      setSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setSlow(true), SLOW_OPEN_MS);
    return () => window.clearTimeout(timer);
  }, [opening]);

  if (!opening) return null;

  return (
    <div className="link-pending is-pending pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 rounded-xl bg-background/80 p-3 text-center">
      <Loader2 className="h-6 w-6 animate-spin text-foreground" aria-hidden />
      <span role="status" className="text-xs font-medium text-foreground">
        {slow ? 'Slow connection, still opening…' : 'Opening…'}
      </span>
    </div>
  );
}

type SourceResultCardProps = {
  sourceId: string;
  item: Mangas;
  kind?: ContentKind;
  rank?: number;
  priority?: boolean;
  /** Optional pre-indexed library match from the parent grid (`null` = verified absent). */
  libraryEntry?: Manga | null;
};

const SourceResultCardInner = memo(function SourceResultCardInner({
  sourceId,
  item,
  kind = 'manga',
  rank,
  priority = false,
  libraryEntry,
  alreadyInLibrary,
}: Omit<SourceResultCardProps, 'libraryEntry'> & {
  libraryEntry: Manga | undefined;
  alreadyInLibrary: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const [justAdded, setJustAdded] = useState(false);
  const [opening, setOpening] = useState(false);
  // Routed through the duplicate check rather than adding straight away — the same guard
  // the preview page uses, so it can't be present on one add path and missing here.
  const { requestAdd, dialog } = useDuplicateCheckedAdd(() => setJustAdded(true));

  const added = alreadyInLibrary || justAdded;

  // Stays put rather than navigating away — adding from a grid shouldn't cost you your
  // place in it.
  const add = () => {
    if (added || adding) return;
    setAdding(true);
    requestAdd(sourceId, item)
      .then((id) => {
        // null means a possible duplicate was found and the dialog is now asking — the
        // toast belongs to whichever action the reader picks there, not to this call.
        if (id !== null) toast({ description: `Added "${item.title}" to your library` });
      })
      // The real reason (offline, the server's own "already in your library"), not a guess.
      .catch((error: unknown) => reportError(error, `Couldn't add "${item.title}".`))
      .finally(() => setAdding(false));
  };

  const thumbnailUrl = item.thumbnail_url
    ? buildImageProxyUrl(item.thumbnail_url, item.source || sourceId)
    : null;
  const previewHref = libraryEntry
    ? KIND_META[kind].detailHref(libraryEntry.id)
    : KIND_META[kind].previewHref(sourceId, item.id);
  // The title page shows this card's title and cover while the source sends the rest.
  const seedPreview = () =>
    rememberSourcePreview(sourceId, item.id, { title: item.title, thumbnailUrl });

  return (
    <>
      {dialog}
      <PosterCard
        href={previewHref}
        title={item.title}
        coverSrc={thumbnailUrl}
        sourceId={sourceId}
        rank={rank}
        priority={priority}
        onClick={seedPreview}
        linkProps={{
          'aria-label': `Preview "${item.title}"`,
          'aria-busy': opening || undefined,
        }}
        overlay={<OpeningOverlay opening={opening} />}
        linkChildren={<LinkPending onChange={setOpening} />}
        action={
          <button
            type="button"
            onClick={add}
            disabled={added || adding}
            aria-label={
              added ? `"${item.title}" is in your library` : `Add "${item.title}" to library`
            }
            className={`pointer-events-none absolute right-2 top-2 z-10 flex items-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-medium shadow-sm transition-opacity focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 ${
              added
                ? 'bg-primary text-primary-foreground opacity-100'
                : 'bg-background/95 text-foreground opacity-0 hover:bg-background'
            }`}
          >
            {added ? (
              <>
                <Check className="h-3.5 w-3.5" /> In library
              </>
            ) : (
              <>
                <Plus className="h-3.5 w-3.5" /> Add
              </>
            )}
          </button>
        }
      />
    </>
  );
});

function SourceResultCardWithLibrary(props: Omit<SourceResultCardProps, 'libraryEntry'>) {
  const { manga: library } = useMangaLibrary();
  const libraryEntry = useMemo(
    () =>
      library.find(
        (m) =>
          m.source === props.sourceId &&
          m.inLibrary &&
          (m.slug === props.item.slug || m.slug === props.item.id),
      ),
    [library, props.sourceId, props.item.slug, props.item.id],
  );
  const alreadyInLibrary =
    Boolean(libraryEntry) || isInLibrary(library, props.sourceId, props.item);
  return (
    <SourceResultCardInner
      {...props}
      libraryEntry={libraryEntry}
      alreadyInLibrary={alreadyInLibrary}
    />
  );
}

export const SourceResultCard = memo(function SourceResultCard(props: SourceResultCardProps) {
  if (props.libraryEntry !== undefined) {
    const entry = props.libraryEntry ?? undefined;
    return (
      <SourceResultCardInner
        sourceId={props.sourceId}
        item={props.item}
        kind={props.kind}
        rank={props.rank}
        priority={props.priority}
        libraryEntry={entry}
        alreadyInLibrary={Boolean(entry)}
      />
    );
  }
  return (
    <SourceResultCardWithLibrary
      sourceId={props.sourceId}
      item={props.item}
      kind={props.kind}
      rank={props.rank}
      priority={props.priority}
    />
  );
});
