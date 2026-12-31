'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { FloatingNav, navAutoHides } from '@/components/floating-nav';
import { Toaster } from '@/components/ui/toaster';
import { ConnectionBanner } from '@/components/connection-banner';
import { DownloadDial } from '@/components/downloads/download-dial';
import { SplashIntro } from '@/components/splash-intro';
import { LibraryUpdateDial } from '@/components/library/library-update-dial';
import { ExternalImportDial } from '@/components/settings/external-import-dial';
import { UnresolvedImportDialog } from '@/components/settings/unresolved-import-dialog';
import { AppUpdateDial } from '@/components/app-update-dial';
import { useMangaLibrary } from '@/lib/library-store';
import { useDesktopApiStarting, useDesktopInitReady, useDocumentReady } from '@/lib/use-app-ready';
import { queryClient, queryKeys } from '@/lib/query-client';
import { useWarmStartupStaticData } from '@/lib/startup-static-data';
import { useSetting } from '@/lib/app-store';
import { useUiSettingsSync } from '@/lib/ui-settings-sync';
import {
  ACCENT_USES,
  applyAppearance,
  BODY_FONTS,
  CORNER_STYLES,
  HEADING_FONTS,
  NAV_POSITIONS,
  DEFAULT_FROST_THEME,
  DEFAULT_INK_THEME,
  DEFAULT_THEME,
  DEFAULT_UI_SCALE,
  DEFAULT_UI_STYLE,
} from '@/lib/theme';
import {
  setLastVisitedPath,
  setPreviousLocation,
  isTransientBackPath,
  markNavigatedInApp,
  forgetPreviousLocationIfEnteredDirectly,
} from '@/lib/nav-history';
import { AutomaticLibraryUpdates } from '@/components/automatic-library-updates';
import { AutomaticDesktopSync } from '@/components/automatic-desktop-sync';
import { AutomaticEngineUpdates } from '@/components/automatic-engine-updates';
import { RestoreJobMonitor } from '@/components/restore-job-monitor';
import { useRestorePending } from '@/lib/restore-job';
import { useExternalImportProgress } from '@/lib/external-backup/import-runner';
import { RestoreStatusCard } from '@/components/restore-status-card';
import { CommandPalette } from '@/components/command-palette';
import { updateBridge } from '@/lib/desktop-update';
import { registerServiceWorker } from '@/lib/service-worker';
import dynamic from 'next/dynamic';
import { SmoothScroll } from '@/components/smooth-scroll';
import { BackToTop } from '@/components/back-to-top';
import { useScrollBehavior } from '@/lib/scroll';
import { DesktopIntegration } from '@/components/desktop-integration';
import { ServerStartingScreen } from '@/components/server-starting-screen';

// Desktop only, and with the changelog in it: downloaded only where updates can happen.
const UpdatePrompt = dynamic(
  () => import('@/components/update-prompt').then((m) => m.UpdatePrompt),
  { ssr: false },
);

export function AppShell({ children }: { children: ReactNode }) {
  useUiSettingsSync();
  const router = useRouter();
  const pathname = usePathname();
  const [hasUpdates, setHasUpdates] = useState(false);
  useEffect(() => setHasUpdates(updateBridge() !== null), []);
  // After the page has loaded, so it never competes with the first screen for the network.
  useEffect(() => {
    if (document.readyState === 'complete') {
      void registerServiceWorker();
      return;
    }
    const onLoad = () => void registerServiceWorker();
    window.addEventListener('load', onLoad, { once: true });
    return () => window.removeEventListener('load', onLoad);
  }, []);

  // "Ready" is the document being done (subresources and webfonts) plus the library
  // having answered, since every first screen waits on both. The splash holds until
  // then, so it covers the real load rather than a fixed guess.
  const documentReady = useDocumentReady();
  const { loading: libraryLoading } = useMangaLibrary();
  // Desktop only: the window opens once the web server answers, which can be well before
  // the API does (the first start after an update especially). Requests wait for it in the
  // API client (desktop-api-gate.ts); this keeps the splash up, then a "starting" screen.
  const { starting: apiStarting, startedAt: apiStartedAt } = useDesktopApiStarting();
  const staticDataReady = useWarmStartupStaticData();

  /**
   * On desktop, "the library answered" is not the same as "the library is populated".
   *
   * That read comes from a local SQLite file the shell seeds from the API in the
   * background at launch, so it resolves in milliseconds even before the seed has
   * written a row. This waits for the seed when the database started out empty, and
   * refreshes the library when a seed finishes so its rows appear without a navigation.
   * In a plain browser it is always ready.
   */
  const refreshAfterSeed = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.mangaLibrary });
    void queryClient.invalidateQueries({ queryKey: queryKeys.libraryState });
  }, []);
  const desktopInitReady = useDesktopInitReady(refreshAfterSeed);
  const restorePending = useRestorePending();
  const externalImportRunning = useExternalImportProgress() !== null;
  const isReaderPath =
    pathname.startsWith('/reader/') ||
    pathname.startsWith('/local-reader/') ||
    (pathname.startsWith('/discover/preview/') && pathname.endsWith('/read'));

  const smoothScroll = useScrollBehavior() === 'smooth';

  const appReady =
    documentReady && desktopInitReady && !libraryLoading && staticDataReady && !apiStarting;
  const [splashDone, setSplashDone] = useState(false);
  const finishSplash = useCallback(() => setSplashDone(true), []);

  // Remember where the reader came from, so detail pages can offer a real "back" to the
  // list they were browsing rather than a fixed destination. Detail/player/reader pages are
  // skipped as an origin, and same-page query updates (search/filters via router.replace)
  // keep `previousHref` up to date so returning via Watch/Read preserves the exact URL.
  const previousHref = useRef<string | null>(null);
  // Runs once, during the first client render and before any child effect reads the
  // stored location (child effects run before this component's own effects).
  useState(() => {
    forgetPreviousLocationIfEnteredDirectly();
    return null;
  });
  useEffect(() => {
    const syncSamePathQuery = () => {
      const currentHref = `${window.location.pathname}${window.location.search}`;
      const prevPath = previousHref.current?.split('?')[0];
      if (!prevPath || prevPath === window.location.pathname) {
        previousHref.current = currentHref;
      }
    };
    const origReplace = window.history.replaceState.bind(window.history);
    const origPush = window.history.pushState.bind(window.history);
    window.history.replaceState = function patchedReplaceState(
      data: unknown,
      unused: string,
      url?: string | URL | null,
    ) {
      origReplace(data, unused, url);
      syncSamePathQuery();
    };
    window.history.pushState = function patchedPushState(
      data: unknown,
      unused: string,
      url?: string | URL | null,
    ) {
      syncSamePathQuery();
      origPush(data, unused, url);
    };
    window.addEventListener('popstate', syncSamePathQuery);
    return () => {
      window.history.replaceState = origReplace;
      window.history.pushState = origPush;
      window.removeEventListener('popstate', syncSamePathQuery);
    };
  }, []);
  useEffect(() => {
    const currentHref = `${window.location.pathname}${window.location.search}`;
    const prior = previousHref.current;
    previousHref.current = currentHref;
    if (!prior || prior === currentHref) return;
    markNavigatedInApp();
    const priorPath = prior.split('?')[0];
    if (priorPath === window.location.pathname) return;
    setLastVisitedPath(priorPath);
    if (!isTransientBackPath(priorPath)) setPreviousLocation(prior);
  }, [pathname]);

  const theme = useSetting('theme', DEFAULT_THEME) as string;
  // Empty until one is picked: the interface style then supplies its own default.
  const accent = useSetting('accent', '') as string;
  const uiScale = useSetting('uiScale', DEFAULT_UI_SCALE) as string;
  const reduceMotion = useSetting('reduceMotion', false) as boolean;
  const uiStyle = useSetting('uiStyle', DEFAULT_UI_STYLE) as string;
  const frostTheme = useSetting('frostTheme', DEFAULT_FROST_THEME) as string;
  const frostGlass = useSetting('frostGlass', true) as boolean;
  const inkTheme = useSetting('inkTheme', DEFAULT_INK_THEME) as string;
  const inkTone = useSetting('inkTone', true) as boolean;
  const corners = useSetting('corners', CORNER_STYLES[0]) as string;
  const headingFont = useSetting('headingFont', HEADING_FONTS[0]) as string;
  const bodyFont = useSetting('bodyFont', BODY_FONTS[0]) as string;
  const accentUse = useSetting('accentUse', ACCENT_USES[0]) as string;
  const navLabels = useSetting('navLabels', false) as boolean;
  const navPosition = useSetting('navPosition', NAV_POSITIONS[0]) as string;

  // Settings > Appearance. The same values are already on <html> from the blocking init
  // script in the layout; this re-applies them when they change at runtime, and keeps
  // "Auto" in sync if the OS preference flips while the app is open.
  useEffect(() => {
    const apply = () =>
      applyAppearance({
        theme,
        accent: accent || undefined,
        uiScale,
        reduceMotion,
        uiStyle,
        frostTheme,
        frostGlass,
        inkTheme,
        inkTone,
        corners,
        headingFont,
        bodyFont,
        accentUse,
        navLabels,
        navPosition,
      });
    apply();
    const palette = uiStyle === 'frost' ? frostTheme : uiStyle === 'ink' ? inkTheme : theme;
    if (String(palette).toLowerCase() !== 'auto') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [
    theme,
    accent,
    uiScale,
    reduceMotion,
    uiStyle,
    frostTheme,
    frostGlass,
    inkTheme,
    inkTone,
    corners,
    headingFont,
    bodyFont,
    accentUse,
    navLabels,
    navPosition,
  ]);

  // Global shortcuts: "g" then l/d/h/s jumps between sections.
  useEffect(() => {
    let pendingG = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      const el = e.target as HTMLElement | null;
      if (
        el?.closest(
          'input, textarea, select, button, [contenteditable="true"], [role="dialog"], [role="menu"]',
        )
      )
        return;
      if (pendingG) {
        const map: Record<string, string> = {
          l: '/',
          d: '/discover',
          h: '/history',
          w: '/downloads',
          b: '/bookmarks',
          s: '/settings',
        };
        const to = map[e.key.toLowerCase()];
        pendingG = false;
        if (to) {
          e.preventDefault();
          router.push(to);
        }
        return;
      }
      if (e.key.toLowerCase() === 'g') {
        pendingG = true;
        clearTimeout(timer);
        timer = setTimeout(() => (pendingG = false), 1200);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      clearTimeout(timer);
    };
  }, [router]);

  return (
    <div data-slot="app-page" className="min-h-screen w-full bg-background">
      {/* Always rendered, not gated behind client-only state, so its markup is part of the
          server-rendered HTML. It decides for itself whether this session skips straight
          through; see splash-intro.tsx and lib/splash.ts. */}
      <SplashIntro ready={appReady} onFinish={finishSplash} />
      <AutomaticLibraryUpdates suspended={restorePending || externalImportRunning} />
      <AutomaticDesktopSync ready={appReady && !restorePending && !externalImportRunning} />
      <CommandPalette />
      {/* The reader smooths its own strip; every other screen scrolls the page. */}
      {smoothScroll && !isReaderPath && <SmoothScroll />}
      <DesktopIntegration />
      <RestoreJobMonitor />
      {/* A restore runs in the background: the app stays usable, and reading done meanwhile
          is kept (lib/restore-job.ts, the desktop's reconcile). Library updates and desktop
          sync wait for it above, since the restore holds the database's write lock. */}
      <RestoreStatusCard />
      <UnresolvedImportDialog />
      <div>
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[100] focus:rounded-md focus:bg-popover focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-popover-foreground focus:shadow-lg focus:ring-2 focus:ring-ring"
        >
          Skip to content
        </a>
        {!isReaderPath && <FloatingNav />}
        <main
          id="main-content"
          tabIndex={-1}
          className={`min-w-0 pt-24 nav-labels:pt-28 nav-bottom-phone:pt-6 nav-bottom-phone:pb-28 nav-sidebar:pt-6 nav-sidebar:pl-[5.25rem] nav-sidebar:nav-labels:pt-6 nav-sidebar:nav-labels:pl-60${
            navAutoHides(pathname)
              ? ' sm:pointer-fine:pt-3! nav-sidebar:pointer-fine:pl-3! nav-sidebar:nav-labels:pointer-fine:pl-3!'
              : ''
          }`}
        >
          {children}
        </main>
      </div>
      {/* Only once the splash has gone: it covers the prompt, and the click that skips it
          would otherwise land outside the prompt. Not during a restore: installing restarts
          the app's server, which would roll the restore back to run again. */}
      {splashDone && !restorePending && !externalImportRunning && hasUpdates && <UpdatePrompt />}
      {splashDone && !restorePending && !externalImportRunning && <AutomaticEngineUpdates />}
      {/* Above the navigation bar when a phone has it at the bottom. */}
      <div className="pointer-events-none fixed bottom-4 right-4 z-40 flex max-w-[calc(100vw-2rem)] flex-col items-end gap-2 nav-bottom-phone:bottom-24">
        {/* An app update downloading in the background after "Update now". */}
        <AppUpdateDial />
        <ExternalImportDial />
        <LibraryUpdateDial />
        {/* The reader stays clear, and the downloads page already shows the queue. */}
        {!isReaderPath && !pathname.startsWith('/downloads') && <DownloadDial />}
        {/* The reader scrolls its own strip, and has its own page controls. */}
        {!isReaderPath && <BackToTop />}
      </div>
      {!isReaderPath && <ConnectionBanner />}
      <Toaster />
      {/* Not tied to the splash: it is often skipped (turned off, or already shown within
          the last 12 hours, which covers the restart after an update). When it does play,
          it sits above this screen and this one is what remains if the API is still loading. */}
      {apiStarting && <ServerStartingScreen startedAt={apiStartedAt} />}
    </div>
  );
}
