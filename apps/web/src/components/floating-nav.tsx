'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Library, Compass, Clock3, Search } from 'lucide-react';
import { installedExtensionsByKey, isContentKind, type ContentKind } from '@projekt-manga/types';
import { KIND_META, kindOf, titleHref } from '@/lib/content-kinds';
import { authorLine } from '@/lib/manga-data';
import { useMangaLibrary, useSources } from '@/lib/library-store';
import { useInstalledExtensions } from '@/lib/extensions-store';
import { isAdultSource, useContentPrivacy } from '@/components/discover/content-privacy';
import { DISCOVER_KIND_EVENT, readRememberedDiscoverKind } from '@/components/discover/kind-shell';
import { NAV_TOOLTIP, NavButton, NavLabel, type NavItem } from '@/components/nav/nav-button';
import { NavSearch, type SearchScope } from '@/components/nav/nav-search';
import { NavNotifications } from '@/components/nav/nav-notifications';
import { NavDownloads } from '@/components/nav/nav-downloads';
import { cn } from '@/lib/utils';

/** Pages where the bar tucks away until pointed at, leaving the video the whole screen. */
export const navAutoHides = (pathname: string) => pathname.startsWith('/watch/');

const leftItems: NavItem[] = [
  { label: 'Library', to: '/', icon: Library },
  { label: 'Discover', to: '/discover', icon: Compass },
  { label: 'History', to: '/history', icon: Clock3 },
];

// Bookmarks isn't here: the Library page's "N bookmarked" count already links to it, and
// `g b` still jumps there — see the shortcut map in app-shell.
/** The profile picture: Aya, the app's mascot, cropped from the app icon. */
export function AyaAvatar({ size = 20, className }: { size?: number; className?: string }) {
  const box = size + 6;
  return (
    // A tiny static asset; next/image would add nothing here.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src="/assets/aya-avatar.png"
      alt=""
      width={box}
      height={box}
      draggable={false}
      className={cn('rounded-full object-cover ring-1 ring-border', className)}
    />
  );
}

const rightItems: NavItem[] = [{ label: 'Settings', to: '/settings', icon: AyaAvatar }];

type Panel = 'search' | 'bell' | null;

function readDiscoverKindFromWindow(): ContentKind {
  if (typeof window !== 'undefined') {
    const param = new URLSearchParams(window.location.search).get('kind');
    if (isContentKind(param)) return param;
  }
  return readRememberedDiscoverKind();
}

export function FloatingNav() {
  const pathname = usePathname();
  const router = useRouter();
  const [search, setSearch] = useState('');
  const [scope, setScope] = useState<SearchScope>(
    pathname.startsWith('/settings')
      ? 'settings'
      : pathname.startsWith('/discover')
        ? 'sources'
        : 'library',
  );
  const [discoverKind, setDiscoverKind] = useState<ContentKind>('manga');
  const [shortcutLabel, setShortcutLabel] = useState('Ctrl+K');
  // Only one dropdown can be open at a time — opening one closes whichever else was open.
  const [activePanel, setActivePanel] = useState<Panel>(null);
  // Phones only: whether the search field is showing (see the Search button below).
  const [mobileSearch, setMobileSearch] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const autoHide = navAutoHides(pathname);
  const tucked = autoHide && !revealed && !activePanel && !mobileSearch;
  const panel = (name: Exclude<Panel, null>) => ({
    open: activePanel === name,
    onOpenChange: (v: boolean) => setActivePanel((p) => (v ? name : p === name ? null : p)),
  });

  const inputRef = useRef<HTMLInputElement>(null);
  const isActive = (url: string) => (url === '/' ? pathname === '/' : pathname.startsWith(url));
  const { manga: mangaLibrary } = useMangaLibrary();
  const { sources: kindSources } = useSources(discoverKind);
  const { installed } = useInstalledExtensions();
  const [privacy] = useContentPrivacy();

  // Keep the active Discover kind synchronized with URL query params and tab switches
  // without calling useSearchParams() outside a Suspense boundary.
  useEffect(() => {
    const syncKind = () => setDiscoverKind(readDiscoverKindFromWindow());
    syncKind();
    const onKindChange = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (isContentKind(detail)) setDiscoverKind(detail);
      else syncKind();
    };
    window.addEventListener(DISCOVER_KIND_EVENT, onKindChange);
    window.addEventListener('popstate', syncKind);
    return () => {
      window.removeEventListener(DISCOVER_KIND_EVENT, onKindChange);
      window.removeEventListener('popstate', syncKind);
    };
  }, [pathname]);

  const installedByKey = useMemo(() => installedExtensionsByKey(installed), [installed]);
  const visibleKindSourceCount = useMemo(
    () =>
      kindSources.filter(
        (source) =>
          !privacy.hideAdult ||
          !isAdultSource(installedByKey.get(source.id)?.content_rating, source.isNSFW),
      ).length,
    [kindSources, privacy.hideAdult, installedByKey],
  );
  const sourceSearchLabel = useMemo(() => {
    const kindLower = KIND_META[discoverKind].label.toLowerCase();
    if (visibleKindSourceCount > 0) {
      return `Search ${kindLower} across ${visibleKindSourceCount} ${
        visibleKindSourceCount === 1 ? 'source' : 'sources'
      }`;
    }
    return `Search ${kindLower} sources`;
  }, [discoverKind, visibleKindSourceCount]);

  // Source search is rendered by Discover (grouped per extension), while library search
  // shows local matches in the dropdown. The visible scope control can override the
  // route's default without changing how either search fetches.

  useEffect(() => {
    setScope(
      pathname.startsWith('/settings')
        ? 'settings'
        : pathname.startsWith('/discover')
          ? 'sources'
          : 'library',
    );
    setSearch('');
    setActivePanel(null);
    setMobileSearch(false);
  }, [pathname]);

  useEffect(() => {
    // A touch-only device has no keyboard shortcut to advertise.
    if (window.matchMedia?.('(hover: none) and (pointer: coarse)').matches) {
      setShortcutLabel('');
    } else if (/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)) {
      setShortcutLabel('⌘K');
    }
  }, []);

  const showKindBadges = useMemo(
    () => new Set(mangaLibrary.map((m) => kindOf(m))).size > 1,
    [mangaLibrary],
  );

  const results = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q || scope !== 'library') return [];
    return mangaLibrary
      .filter((m) => `${m.title} ${authorLine(m)} ${m.tags.join(' ')}`.toLowerCase().includes(q))
      .slice(0, 6);
  }, [search, mangaLibrary, scope]);

  /** Discover owns its results, so the query travels there in the URL, preserving the active kind. */
  const submitSourceSearch = (value: string) => {
    const q = value.trim();
    setActivePanel(null);
    const params = new URLSearchParams();
    params.set('kind', discoverKind);
    if (q) params.set('q', q);
    const qs = params.toString();
    router.push(qs ? `/discover?${qs}` : '/discover');
  };

  // Cmd/Ctrl+K focuses search, Escape closes it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setMobileSearch(true);
        requestAnimationFrame(() => inputRef.current?.focus());
        setActivePanel('search');
      }
      if (e.key === 'Escape') {
        setActivePanel(null);
        setMobileSearch(false);
        inputRef.current?.blur();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const go = (id: string) => {
    setActivePanel(null);
    setMobileSearch(false);
    setSearch('');
    const target =
      results.find((item) => item.id === id) ?? mangaLibrary.find((item) => item.id === id);
    router.push(target ? titleHref(target) : `/manga/${id}`);
  };

  return (
    <nav
      aria-label="Primary"
      className="pointer-events-none fixed inset-x-0 top-3 z-50 mx-auto w-full max-w-4xl px-3 sm:px-4 nav-bottom-phone:top-auto nav-bottom-phone:bottom-3 nav-sidebar:inset-y-3 nav-sidebar:left-3 nav-sidebar:right-auto nav-sidebar:mx-0 nav-sidebar:w-16 nav-sidebar:max-w-none nav-sidebar:px-0 nav-sidebar:nav-labels:w-56"
      data-tucked={tucked || undefined}
      onMouseEnter={autoHide ? () => setRevealed(true) : undefined}
      onMouseLeave={autoHide ? () => setRevealed(false) : undefined}
      onFocus={autoHide ? () => setRevealed(true) : undefined}
      onBlur={
        autoHide
          ? (event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setRevealed(false);
            }
          : undefined
      }
    >
      {/* Pointing at the top edge (or left edge in Sidebar mode) brings the tucked bar back. */}
      {autoHide && (
        <div
          aria-hidden
          className="pointer-events-auto fixed inset-x-0 top-0 hidden h-[18px] sm:pointer-fine:block nav-sidebar:inset-y-0 nav-sidebar:left-0 nav-sidebar:right-auto nav-sidebar:h-auto nav-sidebar:w-[18px]"
        />
      )}
      <div
        className={cn(
          'pointer-events-auto relative flex flex-wrap items-center justify-between gap-1 rounded-2xl border border-border/70 bg-popover/85 p-1.5 shadow-lg shadow-black/20 transition-[translate,opacity] duration-200 dark:shadow-black/40 backdrop-blur-xl sm:h-14 sm:flex-nowrap sm:justify-normal sm:rounded-full nav-labels:sm:h-auto nav-labels:sm:rounded-2xl nav-sidebar:h-full nav-sidebar:w-full nav-sidebar:flex-col nav-sidebar:items-stretch nav-sidebar:justify-start nav-sidebar:gap-1.5 nav-sidebar:rounded-2xl nav-sidebar:p-2',
          tucked &&
            'sm:pointer-fine:-translate-y-[calc(100%+1.5rem)] sm:pointer-fine:opacity-0 nav-sidebar:pointer-fine:translate-y-0 nav-sidebar:pointer-fine:-translate-x-[calc(100%+1.5rem)]',
        )}
      >
        {leftItems.map((item) => (
          <NavButton key={item.to} item={item} active={isActive(item.to)} />
        ))}

        {/* On a phone (and in the compact icon-only sidebar rail) the search field waits behind
            this button so the rail stays slim; on desktop top bar and expanded sidebar it sits
            inline in the bar. */}
        <button
          type="button"
          aria-label="Search"
          aria-expanded={mobileSearch}
          onClick={() => {
            setMobileSearch((open) => !open);
            if (!mobileSearch) requestAnimationFrame(() => inputRef.current?.focus());
          }}
          className={`group relative grid h-11 min-w-0 flex-1 place-items-center rounded-full transition sm:hidden nav-labels:h-14 nav-labels:content-center nav-labels:gap-1 nav-labels:rounded-xl nav-sidebar:mx-auto nav-sidebar:grid nav-sidebar:h-11 nav-sidebar:w-11 nav-sidebar:flex-none nav-sidebar:rounded-xl nav-sidebar:nav-labels:hidden ${
            mobileSearch
              ? 'bg-accent text-foreground'
              : 'text-muted-foreground hover:bg-accent hover:text-foreground'
          }`}
        >
          <Search className="h-5 w-5" />
          <NavLabel>Search</NavLabel>
          <span className={NAV_TOOLTIP}>Search</span>
        </button>

        <div
          className={cn(
            mobileSearch ? 'order-last w-full' : 'hidden',
            'sm:order-none sm:block sm:w-auto sm:min-w-0 sm:flex-1',
            mobileSearch
              ? 'nav-sidebar:absolute nav-sidebar:left-[calc(100%+0.75rem)] nav-sidebar:top-2 nav-sidebar:z-50 nav-sidebar:block nav-sidebar:w-80 nav-sidebar:flex-none nav-sidebar:rounded-2xl nav-sidebar:border nav-sidebar:border-border/70 nav-sidebar:bg-popover/95 nav-sidebar:p-2 nav-sidebar:shadow-lg nav-sidebar:backdrop-blur-xl nav-sidebar:nav-labels:static nav-sidebar:nav-labels:w-full nav-sidebar:nav-labels:border-0 nav-sidebar:nav-labels:bg-transparent nav-sidebar:nav-labels:p-0 nav-sidebar:nav-labels:shadow-none nav-sidebar:nav-labels:backdrop-blur-none'
              : 'nav-sidebar:hidden nav-sidebar:nav-labels:block nav-sidebar:nav-labels:w-full nav-sidebar:nav-labels:flex-none',
          )}
        >
          <NavSearch
            inputRef={inputRef}
            search={search}
            onSearchChange={setSearch}
            scope={scope}
            onScopeChange={(next) => {
              setScope(next);
              setSearch('');
              setActivePanel(null);
            }}
            shortcutLabel={shortcutLabel}
            sourceSearchLabel={sourceSearchLabel}
            showKindBadges={showKindBadges}
            {...panel('search')}
            results={results}
            onSelect={go}
            onSubmitSourceSearch={(value) => {
              setMobileSearch(false);
              submitSourceSearch(value);
            }}
            onSelectSetting={(section, label) => {
              setSearch('');
              setActivePanel(null);
              setMobileSearch(false);
              window.dispatchEvent(
                new CustomEvent('projekt-manga:setting', { detail: { section, label } }),
              );
            }}
          />
        </div>

        <div aria-hidden className="hidden nav-sidebar:block nav-sidebar:flex-1" />
        <div
          aria-hidden
          className="hidden nav-sidebar:my-0.5 nav-sidebar:block nav-sidebar:border-t nav-sidebar:border-border/50"
        />

        <NavNotifications {...panel('bell')} />
        <NavDownloads />

        {rightItems.map((item) => (
          <NavButton key={item.to} item={item} active={isActive(item.to)} />
        ))}
      </div>

      {(activePanel && (activePanel !== 'search' || search.trim())) || mobileSearch ? (
        <div
          className="pointer-events-auto fixed inset-0 -z-10"
          onClick={() => {
            setActivePanel(null);
            setMobileSearch(false);
          }}
        />
      ) : null}
    </nav>
  );
}
