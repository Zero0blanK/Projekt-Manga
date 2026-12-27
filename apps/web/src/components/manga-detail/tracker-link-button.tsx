'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  buildImageProxyUrl,
  getAvailableTrackers,
  getConnectedTrackers,
  getMangaTrackerLinks,
  searchTrackerMedia,
  linkMangaToTracker,
  unlinkMangaFromTracker,
  syncTrackersNow,
  ApiError,
  type TrackerLink,
  type TrackerName,
  type TrackerSearchResult,
} from '@projekt-manga/api-client';
import { CONTENT_KIND_VALUES, type ContentKind } from '@projekt-manga/types';
import { useCurrentUser } from '@/lib/session-resource';
import { useLibraryState, libraryActions } from '@/lib/library-store';
import { KIND_META, kindOf, metaOf } from '@/lib/content-kinds';
import { statusLabelFor } from '@/components/media/status-pill';
import { formatRelative, type Manga } from '@/lib/manga-data';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Link2, Pencil } from 'lucide-react';
import { toast } from '@/hooks/use-toast';
import { queryClient } from '@/lib/query-client';

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

/** "Manga · 1989 · Ongoing · 386 chapters so far": whatever the tracker says, to tell entries apart. */
function resultLine(result: TrackerSearchResult, kind: ContentKind): string {
  const { unit, units } = KIND_META[kind];
  const count = result.total_units ?? result.latest_unit;
  return [
    result.format
      ?.replace(/_/g, ' ')
      .toLowerCase()
      .replace(/^(tv|ona|ova)\b|^./, (start) => start.toUpperCase()),
    result.start_year,
    statusLabelFor(result.status, kind),
    count
      ? `${count} ${(count === 1 ? unit : units).toLowerCase()}${result.total_units ? '' : ' so far'}`
      : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

const DEFAULT_SUPPORTED_KINDS: readonly ContentKind[] = [CONTENT_KIND_VALUES[0]];

interface ConnectedOption {
  tracker: TrackerName;
  label: string;
  supportedKinds: readonly ContentKind[];
}

/** A plain 0-10 rating, converted to this app's fixed 0-100 scale on save. */
function ScoreControl({ manga }: { manga: Manga }) {
  const { score } = useLibraryState();
  const currentScore = score[manga.id];
  const [input, setInput] = useState(currentScore != null ? String(currentScore / 10) : '');
  const [edited, setEdited] = useState(false);
  const [saving, setSaving] = useState(false);

  // Library state resolves asynchronously. Do not replace text the reader has started
  // entering while that initial score arrives.
  useEffect(() => {
    if (!edited) setInput(currentScore != null ? String(currentScore / 10) : '');
  }, [currentScore, edited]);

  const save = () => {
    const value = Number(input);
    if (!Number.isFinite(value) || value < 0 || value > 10) {
      toast({ description: 'Enter a rating from 0 to 10.' });
      return;
    }
    setSaving(true);
    libraryActions
      .setScore(manga.id, Math.round(value * 10))
      .then(() => toast({ description: 'Rating saved.' }))
      .catch(() => toast({ description: "Couldn't save your rating — try again." }))
      .finally(() => setSaving(false));
  };

  return (
    <div className="flex items-center gap-2">
      <Input
        type="number"
        min={0}
        max={10}
        step={0.5}
        value={input}
        onChange={(e) => {
          setEdited(true);
          setInput(e.target.value);
        }}
        onKeyDown={(e) => e.key === 'Enter' && save()}
        placeholder="0-10"
        className="h-8 w-20 text-xs"
      />
      <button
        type="button"
        onClick={save}
        disabled={saving || !input.trim()}
        className="rounded-lg border border-border/60 px-3 py-1.5 text-xs font-medium text-foreground transition hover:bg-accent disabled:opacity-50"
      >
        {saving ? '…' : 'Save rating'}
      </button>
    </div>
  );
}

/**
 * Progress, status and score push automatically as you read, but a push is best-effort:
 * a tracker being down or rate-limiting means it silently doesn't land until the
 * background reconcile repairs it. Showing the last sync time, plus a way to force one,
 * makes that failure visible and actionable.
 *
 * The server stamps `last_synced_at` as part of the sync it just ran, so setting it to
 * "now" locally on success is accurate and saves a refetch of the whole link.
 */
function SyncStatus({ link }: { link: TrackerLink }) {
  const [lastSyncedAt, setLastSyncedAt] = useState(link.last_synced_at);
  const [syncing, setSyncing] = useState(false);

  const sync = () => {
    setSyncing(true);
    syncTrackersNow()
      .then(({ checked, updated }) => {
        if (checked === 0) {
          toast({ description: 'Nothing to sync.' });
          return;
        }
        setLastSyncedAt(new Date().toISOString());
        toast({
          description: `Synced ${checked} title${checked === 1 ? '' : 's'}${updated > 0 ? `, ${updated} updated` : ''}.`,
        });
      })
      .catch((error) => toast({ description: errorMessage(error, 'Sync failed — try again.') }))
      .finally(() => setSyncing(false));
  };

  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-xs text-muted-foreground">
        {lastSyncedAt ? `Last synced ${formatRelative(lastSyncedAt)}` : 'Not synced yet'}
      </span>
      <button
        type="button"
        onClick={sync}
        disabled={syncing}
        className="shrink-0 rounded-lg border border-border/60 px-3 py-1.5 text-xs font-medium text-foreground transition hover:bg-accent disabled:opacity-50"
      >
        {syncing ? 'Syncing…' : 'Sync now'}
      </button>
    </div>
  );
}

function LinkDialogBody({
  manga,
  tracker: { tracker: TRACKER, label: TRACKER_LABEL },
  existingLink,
  onLinked,
  onUnlinked,
}: {
  manga: Manga;
  tracker: ConnectedOption;
  existingLink: TrackerLink | null;
  onLinked: (link: TrackerLink) => void;
  onUnlinked: () => void;
}) {
  const kind = kindOf(manga);
  const meta = metaOf(manga);
  const [query, setQuery] = useState(manga.title);
  const [results, setResults] = useState<TrackerSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchedQuery, setSearchedQuery] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasAutoSearchedRef = useRef(false);

  const executeSearch = useCallback(
    (rawQuery: string) => {
      const q = rawQuery.trim();
      if (!q) {
        reqSeqRef.current += 1;
        setSearching(false);
        setResults([]);
        setSearchedQuery(null);
        return;
      }
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      const seq = ++reqSeqRef.current;
      setSearching(true);
      searchTrackerMedia(TRACKER, q, kind)
        .then((rows) => {
          if (reqSeqRef.current !== seq) return;
          setResults(rows);
          setSearchedQuery(q);
        })
        .catch((error) => {
          if (reqSeqRef.current !== seq) return;
          toast({ description: errorMessage(error, 'Search failed — try again.') });
        })
        .finally(() => {
          if (reqSeqRef.current === seq) setSearching(false);
        });
    },
    [TRACKER, kind],
  );

  // Auto-search immediately when opening an unlinked tracker dialog, and debounce edits.
  useEffect(() => {
    if (existingLink) return;
    const trimmed = query.trim();
    if (!hasAutoSearchedRef.current) {
      hasAutoSearchedRef.current = true;
      if (trimmed) executeSearch(trimmed);
      return;
    }
    if (!trimmed) {
      executeSearch('');
      return;
    }
    if (trimmed === searchedQuery) return;
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      executeSearch(trimmed);
    }, 300);
    return () => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    };
  }, [existingLink, query, searchedQuery, executeSearch]);

  useEffect(
    () => () => {
      reqSeqRef.current += 1;
      if (debounceRef.current) clearTimeout(debounceRef.current);
    },
    [],
  );

  const runSearch = () => executeSearch(query);

  const link = (tracker_media_id: string) => {
    setBusyId(tracker_media_id);
    linkMangaToTracker(manga.id, { tracker: TRACKER, tracker_media_id })
      .then((newLink) => {
        toast({ description: `Linked to ${TRACKER_LABEL}.` });
        onLinked(newLink);
      })
      .catch((error) => toast({ description: errorMessage(error, "Couldn't link that title.") }))
      .finally(() => setBusyId(null));
  };

  const unlink = () => {
    setBusyId(existingLink?.tracker_media_id ?? 'unlink');
    unlinkMangaFromTracker(manga.id, TRACKER)
      .then(() => {
        toast({ description: `Unlinked from ${TRACKER_LABEL}.` });
        onUnlinked();
      })
      .catch((error) => toast({ description: errorMessage(error, "Couldn't unlink — try again.") }))
      .finally(() => setBusyId(null));
  };

  if (existingLink) {
    return (
      <div className="space-y-4">
        <p className="text-xs text-muted-foreground">
          This title is linked to {TRACKER_LABEL}. {meta.verbIng} progress and status sync
          automatically; rate it below to sync your score too.
        </p>
        <ScoreControl manga={manga} />
        <SyncStatus link={existingLink} />
        <button
          type="button"
          onClick={unlink}
          disabled={busyId !== null}
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs font-medium text-destructive transition hover:bg-destructive/20 disabled:opacity-50"
        >
          {busyId ? '…' : 'Unlink'}
        </button>
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-3">
      <div className="flex gap-2">
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && runSearch()}
          className="h-8 text-xs"
          placeholder={`Search ${TRACKER_LABEL}…`}
        />
        <button
          type="button"
          onClick={runSearch}
          disabled={!query.trim()}
          className="shrink-0 rounded-lg border border-border/60 px-3 py-1.5 text-xs font-medium text-foreground transition hover:bg-accent disabled:opacity-50"
        >
          {searching ? '…' : 'Search'}
        </button>
      </div>

      <div className="max-h-96 space-y-1 overflow-y-auto">
        {searching && results.length === 0 && (
          <p className="px-1 text-xs text-muted-foreground">Searching {TRACKER_LABEL}…</p>
        )}
        {results.map((result) => (
          <div
            key={result.tracker_media_id}
            className="flex items-center justify-between gap-3 rounded-lg border border-border/50 px-3 py-2"
          >
            <span className="flex min-w-0 items-center gap-2.5">
              {result.cover_image_url ? (
                // The tracker's cover through the image proxy; next/image can't optimize the proxy.
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={buildImageProxyUrl(result.cover_image_url)}
                  alt=""
                  className="h-16 w-11 shrink-0 rounded bg-muted object-cover"
                />
              ) : (
                <span aria-hidden className="h-16 w-11 shrink-0 rounded bg-muted" />
              )}
              <span className="min-w-0">
                <span className="line-clamp-2 text-sm text-foreground">{result.title}</span>
                <span className="block text-xs text-muted-foreground">
                  {resultLine(result, kind)}
                </span>
              </span>
            </span>
            <button
              type="button"
              onClick={() => link(result.tracker_media_id)}
              disabled={busyId !== null}
              className="shrink-0 rounded-lg border border-border/60 px-2.5 py-1 text-xs font-medium text-foreground transition hover:bg-accent disabled:opacity-50"
            >
              {busyId === result.tracker_media_id ? '…' : 'Link'}
            </button>
          </div>
        ))}
        {!searching && results.length === 0 && (
          <p className="px-1 text-xs text-muted-foreground">
            {searchedQuery
              ? `No matches found on ${TRACKER_LABEL} for "${searchedQuery}".`
              : 'Search for a match to link this title.'}
          </p>
        )}
      </div>
    </div>
  );
}

/** Only rendered once the user is signed in with at least one compatible tracker connected;
 * anyone else has nothing to link to, so a button would be a dead end. With several connected,
 * the dialog switches between them. */
export function TrackerLinkButton({
  manga,
  variant = 'icon',
  tracker,
}: {
  manga: Manga;
  /** `chip`: a small "Track"/"Edit" button for one tracker's card, on artwork. */
  variant?: 'icon' | 'chip';
  /** The tracker the dialog opens on. */
  tracker?: TrackerName;
}) {
  const { user } = useCurrentUser();
  const userId = user?.id ?? null;
  const kind = kindOf(manga);
  const meta = metaOf(manga);
  const [connection, setConnection] = useState<{
    userId: string;
    trackers: ConnectedOption[];
  } | null>(null);
  const [linkLookup, setLinkLookup] = useState<{
    userId: string;
    mangaId: string;
    links: TrackerLink[];
  } | null>(null);
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [selected, setSelected] = useState<TrackerName | null>(null);

  useEffect(() => {
    if (!userId) return;
    const controller = new AbortController();
    Promise.all([getConnectedTrackers(controller.signal), getAvailableTrackers(controller.signal)])
      .then(([accounts, available]) => {
        if (controller.signal.aborted) return;
        const availableByTracker = new Map(available.map((t) => [t.tracker, t]));
        setConnection({
          userId,
          trackers: accounts.map((a) => {
            const info = availableByTracker.get(a.tracker);
            return {
              tracker: a.tracker,
              label: info?.label ?? a.tracker,
              supportedKinds: info?.supported_kinds?.length
                ? info.supported_kinds
                : DEFAULT_SUPPORTED_KINDS,
            };
          }),
        });
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          toast({ description: errorMessage(error, "Couldn't check tracker connection.") });
      });
    return () => controller.abort();
  }, [userId]);

  useEffect(() => {
    if (
      !userId ||
      connection?.userId !== userId ||
      !connection.trackers.some((t) => t.supportedKinds.includes(kind))
    ) {
      return;
    }
    const controller = new AbortController();
    getMangaTrackerLinks(manga.id, controller.signal)
      .then((links) => {
        if (!controller.signal.aborted) setLinkLookup({ userId, mangaId: manga.id, links });
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          toast({ description: errorMessage(error, "Couldn't load tracker link.") });
      });
    return () => controller.abort();
  }, [userId, connection, manga.id, kind]);

  const options =
    connection?.userId === userId
      ? connection.trackers.filter((t) => t.supportedKinds.includes(kind))
      : [];

  if (
    !userId ||
    options.length === 0 ||
    linkLookup?.userId !== userId ||
    linkLookup.mangaId !== manga.id
  ) {
    return null;
  }
  const linkFor = (tracker: TrackerName) =>
    linkLookup.links.find((l) => l.tracker === tracker) ?? null;
  // Default to the first linked tracker, else the first connected one.
  const current =
    options.find((o) => o.tracker === (selected ?? tracker)) ??
    options.find((o) => linkFor(o.tracker)) ??
    options[0];
  const existingLink = linkFor(current.tracker);
  const anyLinked = options.some((o) => linkFor(o.tracker));
  const linkedLabels = options.filter((o) => linkFor(o.tracker)).map((o) => o.label);
  const buttonLabel = anyLinked
    ? `Linked to ${linkedLabels.join(', ')}`
    : options.length === 1
      ? `Link to ${options[0].label}`
      : 'Link to a tracker';
  const dialogKey = `${userId}\0${manga.id}\0${tracker ?? ''}`;
  const chipLinked = tracker ? !!linkFor(tracker) : anyLinked;
  const replaceLink = (tracker: TrackerName, link: TrackerLink | null) =>
    setLinkLookup({
      userId,
      mangaId: manga.id,
      links: [...linkLookup.links.filter((l) => l.tracker !== tracker), ...(link ? [link] : [])],
    });

  return (
    <Dialog
      open={openFor === dialogKey}
      onOpenChange={(open) => setOpenFor(open ? dialogKey : null)}
    >
      <DialogTrigger asChild>
        {variant === 'chip' ? (
          <button
            type="button"
            aria-label={`${chipLinked ? 'Edit' : 'Track'} on ${current.label}`}
            title={`${chipLinked ? 'Edit' : 'Track'} on ${current.label}`}
            className="grid h-8 w-8 place-items-center rounded-lg bg-white/15 text-white transition hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            {chipLinked ? (
              <Pencil className="h-4 w-4" aria-hidden />
            ) : (
              <Link2 className="h-4 w-4" aria-hidden />
            )}
          </button>
        ) : (
          <button
            type="button"
            aria-pressed={anyLinked}
            aria-label={buttonLabel}
            title={buttonLabel}
            className={`grid h-10 w-10 place-items-center rounded-full border transition ${
              anyLinked
                ? 'border-primary/50 bg-primary/10 text-primary'
                : 'border-border/60 bg-surface/60 text-foreground hover:bg-surface'
            }`}
          >
            <Link2 className="h-4 w-4 shrink-0" />
          </button>
        )}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{current.label}</DialogTitle>
          <DialogDescription>
            Link {manga.title} to sync {meta.verbIng.toLowerCase()} progress.
          </DialogDescription>
        </DialogHeader>
        {options.length > 1 && (
          <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Tracker">
            {options.map((o) => (
              <button
                type="button"
                key={o.tracker}
                role="tab"
                aria-selected={o.tracker === current.tracker}
                onClick={() => setSelected(o.tracker)}
                className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
                  o.tracker === current.tracker
                    ? 'border-primary/50 bg-primary/10 text-primary'
                    : 'border-border/60 text-foreground hover:bg-accent'
                }`}
              >
                {o.label}
                {linkFor(o.tracker) ? ' ✓' : ''}
              </button>
            ))}
          </div>
        )}
        <LinkDialogBody
          // Remount per tracker so search text/results don't leak between them.
          key={current.tracker}
          manga={manga}
          tracker={current}
          existingLink={existingLink}
          onLinked={(link) => {
            replaceLink(current.tracker, link);
            setOpenFor(null);
            void queryClient.invalidateQueries({ queryKey: ['tracker-entries'] });
          }}
          onUnlinked={() => {
            replaceLink(current.tracker, null);
            setOpenFor(null);
            void queryClient.invalidateQueries({ queryKey: ['tracker-entries'] });
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
