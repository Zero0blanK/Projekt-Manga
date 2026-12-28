'use client';

import { NAV_TOOLTIP, NAV_WRAPPER_SIZE, NavLabel } from '@/components/nav/nav-button';
import Link from 'next/link';
import { buildImageProxyUrl } from '@projekt-manga/api-client';
import { formatRelative } from '@/lib/manga-data';
import { Cover } from '@/components/cover';
import { useLibraryState, libraryActions, applyLibraryAction } from '@/lib/library-store';
import { KIND_META } from '@/lib/content-kinds';
import {
  groupChaptersByManga,
  newUnitHref,
  newUnitsLabel,
  nextUnit,
  useRecentChapters,
  type MangaUpdate,
} from '@/lib/notifications-store';
import { useSetting } from '@/lib/app-store';
import { useUnreadUpdateTitles } from '@/lib/unread-updates';
import { Bell, BellOff } from 'lucide-react';

/** Titles listed in the dropdown before it defers to the full page. */
const PREVIEW_LIMIT = 5;

function UpdateRow({
  update,
  unseen,
  onNavigate,
}: {
  update: MangaUpdate;
  unseen: boolean;
  onNavigate: () => void;
}) {
  const meta = KIND_META[update.kind];
  const next = nextUnit(update);

  return (
    <li className="flex items-center gap-2 pr-3 transition hover:bg-accent/60">
      <Link
        href={meta.detailHref(update.mangaId)}
        onClick={onNavigate}
        className="flex min-w-0 flex-1 items-center gap-3 py-2 pl-4"
      >
        <Cover
          mangaId={update.mangaId}
          src={update.thumbnailUrl ? buildImageProxyUrl(update.thumbnailUrl) : null}
          alt=""
          className="h-12 w-9 shrink-0"
        />
        <span className="min-w-0 flex-1">
          <span
            className={`block truncate text-xs ${unseen ? 'font-semibold text-foreground' : 'text-muted-foreground'}`}
          >
            {unseen && (
              <span className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-primary align-middle">
                <span className="sr-only">New: </span>
              </span>
            )}
            {update.title}
          </span>
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            {newUnitsLabel(update)}
            {update.fetchedAt ? `, ${formatRelative(update.fetchedAt)}` : ''}
          </span>
        </span>
      </Link>
      <Link
        href={newUnitHref(update, next)}
        onClick={onNavigate}
        aria-label={`${meta.verb} ${update.title}, ${meta.unit} ${next.chapter_number}`}
        className="grid h-8 shrink-0 place-items-center rounded-full border border-border px-3 text-[11px] font-medium text-foreground transition hover:border-primary hover:text-primary pointer-coarse:h-11"
      >
        {meta.verb}
      </Link>
    </li>
  );
}

export function NavNotifications({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  // Chapters the update check actually pulled in (`fetched_at` is only set by the source
  // update flow), from the shared store — it polls and refreshes on library updates, so
  // the dot appears without the page being reloaded.
  const { chapters } = useRecentChapters();
  const { readNotifications } = useLibraryState();
  const alertsEnabled = useSetting('notifyNewChapter', true) as boolean;

  const updates = groupChaptersByManga(chapters);
  const unreadMangaIds = useUnreadUpdateTitles();

  return (
    <div className={`relative flex ${NAV_WRAPPER_SIZE}`}>
      <button
        type="button"
        aria-label={
          unreadMangaIds.length > 0
            ? `Notifications (alerts), ${unreadMangaIds.length} unread`
            : 'Notifications (alerts)'
        }
        aria-expanded={open}
        aria-controls="nav-notifications-panel"
        onClick={() => onOpenChange(!open)}
        className={`group relative grid h-11 w-full place-items-center rounded-full transition nav-labels:h-14 nav-labels:content-center nav-labels:gap-1 nav-labels:rounded-xl nav-sidebar:h-11 nav-sidebar:rounded-xl nav-sidebar:nav-labels:flex! nav-sidebar:nav-labels:h-10 nav-sidebar:nav-labels:items-center nav-sidebar:nav-labels:justify-start nav-sidebar:nav-labels:gap-3 nav-sidebar:nav-labels:px-3 focus-visible:outline-2 focus-visible:outline-primary ${
          open
            ? 'bg-accent text-foreground'
            : 'text-muted-foreground hover:bg-accent hover:text-foreground'
        }`}
      >
        {alertsEnabled ? <Bell size={20} /> : <BellOff size={20} />}
        <NavLabel short="Alerts">Notifications</NavLabel>
        {unreadMangaIds.length > 0 && (
          <span className="absolute right-2.5 top-2.5 h-1.5 w-1.5 rounded-full bg-primary nav-sidebar:nav-labels:static nav-sidebar:nav-labels:ml-auto" />
        )}
        <span className={NAV_TOOLTIP}>Notifications</span>
      </button>

      {open && (
        <div
          id="nav-notifications-panel"
          // On a phone two more items follow the bell: reach past them, or the left side is cut off.
          // In Sidebar mode the panel opens to the right of the rail, anchored near the bottom.
          className="absolute right-0 max-sm:-right-24 top-[52px] nav-labels:top-[68px] nav-bottom-phone:top-auto nav-bottom-phone:bottom-[52px] nav-labels:nav-bottom-phone:bottom-[68px] nav-sidebar:right-auto nav-sidebar:left-[calc(100%+0.75rem)] nav-sidebar:top-auto nav-sidebar:bottom-0 w-72 overflow-hidden rounded-2xl border border-border/70 bg-popover/95 shadow-lg shadow-black/40 backdrop-blur-xl"
        >
          <div className="flex min-h-11 items-center justify-between gap-2 border-b border-border/60 pl-4 pr-2">
            <span className="text-sm font-semibold text-foreground">New chapters</span>
            {unreadMangaIds.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  applyLibraryAction(
                    libraryActions.markAllNotificationsRead(unreadMangaIds),
                    "Couldn't mark every update as seen.",
                  )
                }
                className="rounded-md px-2 py-1.5 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground pointer-coarse:min-h-11"
              >
                Mark all as seen
              </button>
            )}
          </div>
          {!alertsEnabled ? (
            <div className="px-4 py-5 text-center text-xs text-muted-foreground">
              Alerts are off. Turn them on in Settings › Notifications.
            </div>
          ) : updates.length === 0 ? (
            <div className="px-4 py-5 text-center text-xs text-muted-foreground">
              No new chapters yet.
            </div>
          ) : (
            <ul className="max-h-96 overflow-auto py-1">
              {updates.slice(0, PREVIEW_LIMIT).map((update) => (
                <UpdateRow
                  key={update.mangaId}
                  update={update}
                  unseen={!readNotifications.includes(update.mangaId)}
                  onNavigate={() => {
                    onOpenChange(false);
                    applyLibraryAction(
                      libraryActions.markNotificationRead(update.mangaId),
                      "Couldn't mark this update as seen.",
                    );
                  }}
                />
              ))}
            </ul>
          )}
          <Link
            href="/notifications"
            onClick={() => onOpenChange(false)}
            className="block border-t border-border/60 px-4 py-2.5 text-center text-[11px] font-medium text-primary transition hover:bg-accent"
          >
            View all
          </Link>
        </div>
      )}
    </div>
  );
}
