'use client';

import { useEffect, useRef, useState } from 'react';
import { PAGE_FRAME } from '@/components/page-shell';
import { SettingsNav, SECTION_IDS, type SectionId } from '@/components/settings/settings-nav';
import { AccountPanel } from '@/components/settings/account-panel';
import { AppearancePanel } from '@/components/settings/appearance-panel';
import { ReaderPanel } from '@/components/settings/reader-panel';
import { PlayerPanel } from '@/components/settings/player-panel';
import { ExtensionsPanel } from '@/components/settings/extensions-panel';
import { StatisticsPanel } from '@/components/settings/statistics-panel';
import { NotificationsPanel } from '@/components/settings/notifications-panel';
import { ShortcutsPanel } from '@/components/settings/shortcuts-panel';
import { PrivacyPanel } from '@/components/settings/privacy-panel';
import { AboutPanel } from '@/components/settings/about-panel';
import { ChangelogPanel } from '@/components/settings/changelog-panel';
import { SyncPanel } from '@/components/settings/sync-panel';
import { LibraryPanel } from '@/components/settings/library-panel';

/** The part before any `?`: a tracker sign-in comes back to `#sync?tracker_connected=…`. */
function sectionFromHash(): SectionId | null {
  const id = window.location.hash.replace(/^#/, '').split('?')[0];
  return (SECTION_IDS as readonly string[]).includes(id) ? (id as SectionId) : null;
}

export function SettingsPageClient() {
  const [active, setActive] = useState<SectionId>('account');
  const panel = useRef<HTMLDivElement>(null);
  const [focusLabel, setFocusLabel] = useState<string | null>(null);
  const [focusMessage, setFocusMessage] = useState('');
  const [focusRequest, setFocusRequest] = useState(0);
  useEffect(() => {
    const openSetting = (event: Event) => {
      const detail = (event as CustomEvent<{ section?: unknown; label?: unknown }>).detail;
      if (
        !detail ||
        typeof detail.section !== 'string' ||
        typeof detail.label !== 'string' ||
        !(SECTION_IDS as readonly string[]).includes(detail.section)
      )
        return;
      setActive(detail.section as SectionId);
      window.history.replaceState(null, '', `#${detail.section}`);
      setFocusLabel(detail.label);
      setFocusMessage('');
      setFocusRequest((current) => current + 1);
    };
    window.addEventListener('projekt-manga:setting', openSetting);
    return () => window.removeEventListener('projekt-manga:setting', openSetting);
  }, []);
  useEffect(() => {
    if (!focusLabel || !panel.current) return;
    const container = panel.current;
    let focused = false;
    const focus = () => {
      if (focused) return;
      const target = Array.from(container.querySelectorAll<HTMLElement>('div, h2, h3, label')).find(
        (element) => element.textContent?.trim() === focusLabel && element.children.length === 0,
      );
      if (!target) return;
      let scope: HTMLElement | null = target.parentElement;
      let control: HTMLElement | null = null;
      if (!target.matches('h2, h3')) {
        while (scope && scope !== container) {
          control = scope.querySelector<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"], a[href]',
          );
          if (control || scope.matches('[aria-disabled="true"]')) break;
          scope = scope.parentElement;
        }
      }
      const disabled = Boolean(scope?.closest('[aria-disabled="true"]'));
      if (disabled || !control) {
        target.tabIndex = -1;
        control = target;
      }
      control.focus();
      target.scrollIntoView?.({ block: 'center', behavior: 'instant' });
      setFocusMessage(
        disabled
          ? `${focusLabel} is currently unavailable. Read the setting's explanation.`
          : `Opened ${focusLabel}.`,
      );
      setFocusLabel(null);
      focused = true;
    };
    const timer = window.setTimeout(focus, 0);
    const observer = new MutationObserver(focus);
    observer.observe(container, { childList: true, subtree: true });
    const timeout = window.setTimeout(() => {
      if (!focused)
        setFocusMessage(`Opened ${active}. ${focusLabel} is not available for this session.`);
      observer.disconnect();
    }, 5000);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(timeout);
      observer.disconnect();
    };
  }, [active, focusLabel, focusRequest]);

  // The section lives in the URL hash so a panel can be linked to directly. Read after
  // mount rather than during render — the server has no hash, and reading it in render
  // would produce a hydration mismatch. The hash (rather than a query param) also avoids
  // forcing a Suspense boundary via useSearchParams.
  //
  // `hashchange` alone misses in-app links: the Next router (the command palette's
  // "Settings › Reader", a <Link href="/settings#reader">) changes the hash with
  // history.pushState, which fires no hashchange, so on this page the URL moved to
  // #reader while the panel and the sidebar's highlight stayed on Profile. The
  // Navigation API reports every history entry change, pushState included.
  useEffect(() => {
    const sync = () => {
      const section = sectionFromHash();
      if (section) {
        setActive((prev) => {
          if (prev !== section) {
            setFocusLabel(null);
            setFocusMessage('');
          }
          return section;
        });
      }
    };
    sync();
    // The router calls pushState inside an insertion effect, where React forbids state updates.
    const syncSoon = () => queueMicrotask(sync);
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    window.addEventListener('hashchange', sync);
    window.addEventListener('popstate', syncSoon);
    navigation?.addEventListener('currententrychange', syncSoon);
    // Fallback for browsers without the Navigation API (Firefox, Safari): intercept
    // history.pushState/replaceState on this page so in-app links to /settings#<section>
    // update the active panel without waiting for a hashchange event.
    let restoreHistory: (() => void) | undefined;
    if (!navigation && typeof window.history !== 'undefined') {
      const origPush = window.history.pushState.bind(window.history);
      const origReplace = window.history.replaceState.bind(window.history);
      window.history.pushState = (...args) => {
        origPush(...args);
        syncSoon();
      };
      window.history.replaceState = (...args) => {
        origReplace(...args);
        syncSoon();
      };
      restoreHistory = () => {
        window.history.pushState = origPush;
        window.history.replaceState = origReplace;
      };
    }
    return () => {
      window.removeEventListener('hashchange', sync);
      window.removeEventListener('popstate', syncSoon);
      navigation?.removeEventListener('currententrychange', syncSoon);
      restoreHistory?.();
    };
  }, []);

  const select = (id: SectionId) => {
    setFocusLabel(null);
    setFocusMessage('');
    setActive(id);
    // replaceState rather than assigning location.hash: a settings panel isn't a
    // destination worth a back-button stop of its own.
    window.history.replaceState(null, '', `#${id}`);
  };

  return (
    <div className={PAGE_FRAME}>
      <header className="border-b border-border/50 pb-5">
        <h1 className="text-display text-3xl text-foreground sm:text-4xl">Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Personalize reading, playback, sources, backups, and desktop behavior.
        </p>
      </header>

      {focusMessage && (
        <p role="status" className="mt-3 text-xs text-muted-foreground">
          {focusMessage}
        </p>
      )}

      <div className="mt-7 grid gap-8 md:grid-cols-[240px_1fr]">
        <SettingsNav active={active} onChange={select} />

        <div ref={panel} className="min-w-0 max-w-4xl">
          {active === 'account' && <AccountPanel />}
          {active === 'appearance' && <AppearancePanel />}
          {active === 'library' && <LibraryPanel />}
          {active === 'reader' && <ReaderPanel />}
          {active === 'player' && <PlayerPanel />}
          {active === 'downloads' && <SyncPanel show="downloads" />}
          {active === 'extensions' && <ExtensionsPanel />}
          {active === 'statistics' && <StatisticsPanel />}
          {active === 'notifications' && <NotificationsPanel />}
          {active === 'sync' && <SyncPanel />}
          {active === 'shortcuts' && <ShortcutsPanel />}
          {active === 'privacy' && <PrivacyPanel />}
          {active === 'about' && <AboutPanel />}
          {active === 'changelog' && <ChangelogPanel />}
        </div>
      </div>
    </div>
  );
}
