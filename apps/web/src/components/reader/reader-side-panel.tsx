'use client';

import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import {
  BookOpen,
  Languages,
  MousePointerClick,
  NotebookPen,
  Palette,
  Settings2,
  X,
} from 'lucide-react';
import { clearSavedTranslations } from '@projekt-manga/api-client';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  ActionButton,
  CompactFieldsContext,
  SettingScopeContext,
  type SettingScope,
} from '@/components/settings/field-controls';
import {
  ChapterFields,
  ChromeFields,
  ClickZoneFields,
  ColourFields,
  LayoutFields,
  PageShapeFields,
  PreloadFields,
  TranslateFields,
} from '@/components/settings/reader-fields';
import {
  BackgroundSwatches,
  BrightnessSlider,
  DirectionSwitch,
  LayoutTiles,
} from '@/components/reader/reader-panel-controls';
import { ReaderPersonalTools, ReaderPresets } from '@/components/reader/reader-personal-tools';
import { openReaderShortcuts } from '@/components/reader/reader-shortcuts';
import { useReaderInput } from '@/components/reader/use-reader-input';
import { actions, useSetting } from '@/lib/app-store';
import { resetPageTranslations } from '@/lib/page-translation';
import { useTitleSettingScope } from '@/lib/reader-settings';

/**
 * The reader's side panel: every reader setting, changed while the page stays in view.
 * On wide screens it pushes the page aside (`useReaderPanelInset`); narrower ones it
 * covers, and on a phone it is a bottom sheet.
 */

export const READER_PANEL_WIDTH = 360;
const WIDE_QUERY = '(min-width: 1280px)';
const READER_PANEL_TAB = 'readerPanelTab';

let open = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Whether the panel is open, read outside React. */
export const getReaderPanelOpen = () => open;

export function setReaderPanelOpen(next: boolean) {
  if (open === next) return;
  open = next;
  listeners.forEach((listener) => listener());
}

export const toggleReaderPanel = () => setReaderPanelOpen(!open);

export function useReaderPanelOpen(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => open,
    () => false,
  );
}

function subscribeWide(listener: () => void) {
  const query = typeof window !== 'undefined' ? window.matchMedia?.(WIDE_QUERY) : undefined;
  query?.addEventListener?.('change', listener);
  return () => query?.removeEventListener?.('change', listener);
}

/** How far the reader's right edge moves in for the panel: its width while it is open on
 * a wide screen, where it sits beside the page rather than over it. */
export function useReaderPanelInset(): number {
  const isOpen = useReaderPanelOpen();
  const wide = useSyncExternalStore(
    subscribeWide,
    () => (typeof window !== 'undefined' && window.matchMedia?.(WIDE_QUERY).matches) || false,
    () => false,
  );
  return isOpen && wide ? READER_PANEL_WIDTH : 0;
}

/** The header's gear: opens and closes the panel. */
export function ReaderPanelButton() {
  const isOpen = useReaderPanelOpen();
  return (
    <button
      type="button"
      aria-label="Reader settings"
      title="Reader settings (S)"
      aria-expanded={isOpen}
      data-reader-panel-toggle
      onClick={toggleReaderPanel}
      className={`grid h-9 w-9 place-items-center rounded-lg transition hover:bg-white/5 hover:text-white ${
        isOpen ? 'text-white' : 'text-white/70'
      }`}
    >
      <Settings2 className="h-4 w-4" />
    </button>
  );
}

const TABS = [
  ['layout', 'Layout', BookOpen],
  ['display', 'Display', Palette],
  ['controls', 'Controls', MousePointerClick],
  ['translate', 'Translate', Languages],
  ['chapter', 'Chapter', NotebookPen],
] as const;

export function ReaderSidePanel({
  source,
  mangaId,
  chapterId,
  page,
  translationScope,
  onChooseLayout,
  currentLayout,
}: {
  /** With `mangaId`, settings can be kept for this title only. */
  source?: string;
  mangaId?: string;
  chapterId?: string;
  page: number;
  /** This chapter's saved translations (lib/page-translation.ts). */
  translationScope?: string;
  /** Handles a page layout choice itself when it returns true (use-title-layout-choice). */
  onChooseLayout?: (layout: string) => boolean;
  /** The layout on screen, when it differs from the setting (a webtoon's long strip). */
  currentLayout?: string;
}) {
  const isOpen = useReaderPanelOpen();
  const titled = Boolean(source && mangaId);
  const title = useTitleSettingScope(source ?? '', mangaId ?? '');
  // Opens on This title; All titles is a pick away.
  const [forTitle, setForTitle] = useState(true);
  const scoped = titled && forTitle;
  const tab = useSetting(READER_PANEL_TAB, 'layout') as string;
  const panel = useRef<HTMLElement>(null);
  const [cleared, setCleared] = useState('');

  const scope = useMemo<SettingScope>(
    () => ({
      read: (key) => {
        // What's on screen: the title's own value whenever it has one.
        const own = titled ? title.scope.read(key) : undefined;
        if (own !== undefined) return own;
        return key === 'pageLayout' ? currentLayout : undefined;
      },
      write: (key, value) => {
        if (key === 'pageLayout' && onChooseLayout?.(String(value))) return true;
        if (scoped) return title.scope.write(key, value);
        // All titles includes this one: a title with its own settings takes the change too,
        // or it wouldn't show here until "Use global settings".
        if (titled && title.hasOverride) title.scope.write(key, value);
        return false;
      },
    }),
    [scoped, titled, title, currentLayout, onChooseLayout],
  );

  useReaderInput({ readerSettings: toggleReaderPanel });

  // Closed with the reader, so the next one opens without it.
  useEffect(() => () => setReaderPanelOpen(false), []);

  // Focus moves in on opening and back to where it was on closing.
  useEffect(() => {
    if (!isOpen) return;
    const before = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    return () => before?.focus?.();
  }, [isOpen]);

  // Escape also closes it when focus has moved to the page (a click on the page beside it),
  // unless a menu or another dialog is open and takes that Escape for itself.
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (event.target instanceof Node && panel.current?.contains(event.target)) return;
      const others = [...document.querySelectorAll('[role="dialog"], [role="menu"]')].filter(
        (element) => element !== panel.current,
      );
      if (!others.length) setReaderPanelOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen]);

  // A press outside closes it: not on its own toggle (which does that itself), and not in
  // a menu or list it opened, which Radix portals outside the panel.
  useEffect(() => {
    if (!isOpen) return;
    const onPress = (event: PointerEvent) => {
      if (event.button !== 0 || !(event.target instanceof Element)) return;
      if (panel.current?.contains(event.target)) return;
      if (
        event.target.closest(
          '[data-reader-panel-toggle], [data-radix-popper-content-wrapper], [role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]',
        )
      )
        return;
      setReaderPanelOpen(false);
    };
    document.addEventListener('pointerdown', onPress);
    return () => document.removeEventListener('pointerdown', onPress);
  }, [isOpen]);

  if (!isOpen) return null;

  const clearChapter = async () => {
    if (!translationScope) return;
    setCleared('');
    try {
      const { removed } = await clearSavedTranslations({ scope: translationScope });
      resetPageTranslations();
      setCleared(`Cleared ${removed} saved ${removed === 1 ? 'page' : 'pages'}.`);
    } catch {
      setCleared("Couldn't clear this chapter's saved translations.");
    }
  };

  return (
    <aside
      ref={panel}
      tabIndex={-1}
      role="dialog"
      aria-modal="false"
      aria-label="Reader settings"
      // Keys pressed here are the panel's: they don't turn pages behind it.
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape') setReaderPanelOpen(false);
      }}
      className="fixed inset-x-0 bottom-0 z-[60] flex max-h-[75vh] flex-col rounded-t-2xl border-t border-border/60 bg-popover text-popover-foreground shadow-2xl outline-none md:inset-x-auto md:right-0 md:top-0 md:max-h-none md:w-[360px] md:rounded-none md:border-l md:border-t-0"
    >
      <div className="flex items-center justify-between gap-2 px-5 pb-3 pt-4">
        <h2 className="text-base font-semibold">Reader settings</h2>
        <button
          type="button"
          aria-label="Close reader settings"
          onClick={() => setReaderPanelOpen(false)}
          className="-mr-2 grid h-8 w-8 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {titled && (
        <div className="px-5 pb-3">
          <div
            role="radiogroup"
            aria-label="Apply settings to"
            className="grid grid-cols-2 rounded-lg bg-muted/60 p-0.5"
          >
            {(
              [
                [false, 'All titles'],
                [true, 'This title'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={label}
                type="button"
                role="radio"
                aria-checked={forTitle === value}
                onClick={() => setForTitle(value)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  forTitle === value
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {(forTitle || title.hasOverride) && (
            <p className="mt-2 text-xs text-muted-foreground">
              {forTitle
                ? 'Layout, direction, zoom, colour and preloading are saved for this title.'
                : 'This title has its own settings.'}
              {title.hasOverride && (
                <>
                  {' '}
                  <button
                    type="button"
                    onClick={title.reset}
                    className="text-foreground underline underline-offset-2"
                  >
                    Use global settings
                  </button>
                </>
              )}
            </p>
          )}
        </div>
      )}

      <CompactFieldsContext.Provider value={true}>
        <SettingScopeContext.Provider value={scope}>
          <Tabs
            value={tab}
            onValueChange={(next) => actions.setSetting(READER_PANEL_TAB, next)}
            className="flex min-h-0 flex-1 flex-col"
          >
            <TabsList className="mx-5 grid h-auto grid-cols-5 gap-0.5 p-0.5">
              {TABS.map(([value, label, Icon]) => (
                <TabsTrigger
                  key={value}
                  value={value}
                  className="flex flex-col gap-1 px-0.5 py-1.5 text-[11px]"
                >
                  <Icon aria-hidden className="h-4 w-4" />
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
            <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-8">
              <TabsContent value="layout" className="mt-0">
                <Section title="Page layout">
                  <LayoutTiles />
                </Section>
                <Section title="Reading direction">
                  <DirectionSwitch />
                </Section>
                <Section title="Fit and spacing">
                  <LayoutFields withPageLayout={false} />
                </Section>
                <Section title="Page shape">
                  <PageShapeFields />
                </Section>
              </TabsContent>
              <TabsContent value="display" className="mt-0">
                <Section title="Brightness">
                  <BrightnessSlider />
                </Section>
                <Section title="Background">
                  <BackgroundSwatches />
                </Section>
                <Section title="Colour">
                  <ColourFields withBasics={false} />
                </Section>
                <Section title="While reading">
                  <ChromeFields />
                </Section>
              </TabsContent>
              <TabsContent value="controls" className="mt-0">
                <Section title="Tap zones">
                  <ClickZoneFields />
                </Section>
                <Section title="Moving between chapters">
                  <ChapterFields />
                </Section>
                <div className="pt-5">
                  <ActionButton onClick={openReaderShortcuts}>Keyboard shortcuts</ActionButton>
                </div>
              </TabsContent>
              <TabsContent value="translate" className="mt-0">
                <Section title="Translation">
                  <TranslateFields />
                  <p className="pt-2 text-xs text-muted-foreground">
                    Right-click a page to translate it. Models are in{' '}
                    <Link
                      href="/settings#reader"
                      className="text-foreground underline underline-offset-2"
                    >
                      Settings › Reader
                    </Link>
                    .
                  </p>
                </Section>
                {translationScope && (
                  <Section title="This chapter">
                    <ActionButton variant="destructive" onClick={() => void clearChapter()}>
                      Clear saved translations
                    </ActionButton>
                    {cleared && (
                      <p role="status" className="pt-2 text-xs text-muted-foreground">
                        {cleared}
                      </p>
                    )}
                  </Section>
                )}
              </TabsContent>
              <TabsContent value="chapter" className="mt-0">
                <Section title={titled ? 'Notes and presets' : 'Presets'}>
                  {titled ? (
                    <ReaderPersonalTools
                      source={source!}
                      mangaId={mangaId!}
                      chapterId={chapterId}
                      page={page}
                    />
                  ) : (
                    <ReaderPresets />
                  )}
                </Section>
                <PreloadFields />
              </TabsContent>
            </div>
          </Tabs>
        </SettingScopeContext.Provider>
      </CompactFieldsContext.Provider>
    </aside>
  );
}

/** A titled block of the panel: its heading says what the controls under it change. */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="pt-5">
      <h3 className="pb-2 text-xs font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}
