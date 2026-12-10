'use client';

import { useState, type ReactNode } from 'react';
import {
  Copy,
  Download,
  Expand,
  ImageUp,
  Keyboard,
  Languages,
  Settings2,
  Share2,
} from 'lucide-react';
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { usePageImageActions } from '@/components/reader/page-image-actions';
import { openReaderShortcuts, toggleFullscreen } from '@/components/reader/reader-shortcuts';
import { getReaderPanelOpen, setReaderPanelOpen } from '@/components/reader/reader-side-panel';
import { useAlwaysOnTop } from '@/lib/desktop-window';
import { actions as appActions, useSetting } from '@/lib/app-store';
import { toast } from '@/hooks/use-toast';
import {
  READER_TRANSLATE_TARGET,
  TRANSLATE_LANGUAGES,
  pageTranslation,
  savedModelOf,
  showOriginal,
  stopTranslateAll,
  translateAll,
  translatePage,
  translateTargetFor,
  translationAvailable,
  usePageTranslation,
  useTranslateAll,
} from '@/lib/page-translation';

/**
 * Right-click on the reader: the page under the cursor (either page of a spread) can be
 * saved, copied or shared, plus fullscreen and the shortcut sheet. Elsewhere in the
 * reader (its header, panels) the browser's own menu is left alone.
 */
export function ReaderContextMenu({
  children,
  pageUrls,
  page,
  mangaTitle,
  chapter,
  onSetCover,
  loadPageUrls,
  translationScope,
}: {
  children: ReactNode;
  pageUrls: readonly string[];
  /** The page shown, used when the click lands between pages. */
  page: number;
  mangaTitle: string;
  chapter?: number;
  /** Offered when the title can take a custom cover (one in the library). */
  onSetCover?: (imageUrl: string) => void;
  /** The chapter's page URLs when `pageUrls` is empty: the long strip loads its pages
   * itself, chapter by chapter. */
  loadPageUrls?: () => Promise<string[]>;
  /** Where this chapter's translations are saved (lib/page-translation.ts). */
  translationScope?: string;
}) {
  // The page under the cursor, by its own image URL: the long strip also shows pages of
  // the chapters around this one, which `pageUrls` doesn't cover.
  const [target, setTarget] = useState<{ page: number; url?: string }>({ page });
  const imageUrl = target.url ?? (pageUrls[target.page - 1] || undefined);
  const alwaysOnTop = useAlwaysOnTop();
  const actions = usePageImageActions({ imageUrl, mangaTitle, chapter, page: target.page });
  const translation = usePageTranslation(imageUrl);
  const targetLanguage = useSetting(READER_TRANSLATE_TARGET, 'English') as string;
  const translate = async (force = false) => {
    if (!imageUrl) return;
    if (!(await translationAvailable())) {
      toast({
        variant: 'destructive',
        description: "Translation isn't set up on this server (see TRANSLATE_PROVIDER).",
      });
      return;
    }
    await translatePage(imageUrl, translateTargetFor(targetLanguage), { force });
    const result = pageTranslation(imageUrl);
    if (result?.status === 'error') toast({ variant: 'destructive', description: result.message });
  };
  const all = useTranslateAll();
  const translateEveryPage = async (force = false) => {
    const urls = (pageUrls.length > 0 ? pageUrls : ((await loadPageUrls?.()) ?? [])).filter(
      Boolean,
    );
    if (urls.length === 0) return;
    if (!(await translationAvailable())) {
      toast({
        variant: 'destructive',
        description: "Translation isn't set up on this server (see TRANSLATE_PROVIDER).",
      });
      return;
    }
    await translateAll(urls, translateTargetFor(targetLanguage), {
      scope: translationScope,
      force,
    });
  };
  return (
    <>
      <ContextMenu modal={false}>
        <ContextMenuTrigger asChild>
          <div
            className="contents"
            onContextMenu={(event) => {
              const clicked = (event.target as Element).closest<HTMLElement>('[data-page]');
              const number = Number(clicked?.dataset.page);
              setTarget(
                Number.isInteger(number) && number > 0
                  ? {
                      page: number,
                      // The page's own URL, not an enhanced copy's blob: URL.
                      url:
                        clicked?.dataset.imageUrl ??
                        clicked?.querySelector('img')?.getAttribute('src') ??
                        undefined,
                    }
                  : { page },
              );
            }}
          >
            {children}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent
          className="w-52"
          // Left where it is when the reader settings panel took focus on opening.
          onCloseAutoFocus={(event) => {
            if (getReaderPanelOpen()) event.preventDefault();
          }}
        >
          <ContextMenuItem disabled={!imageUrl} onSelect={() => void actions.save()}>
            <Download className="mr-2 h-4 w-4" /> Save page {target.page}
          </ContextMenuItem>
          <ContextMenuItem disabled={!imageUrl} onSelect={() => void actions.copy()}>
            <Copy className="mr-2 h-4 w-4" /> Copy image
          </ContextMenuItem>
          {actions.canShare && (
            <ContextMenuItem disabled={!imageUrl} onSelect={() => void actions.share()}>
              <Share2 className="mr-2 h-4 w-4" /> Share
            </ContextMenuItem>
          )}
          {onSetCover && (
            <ContextMenuItem disabled={!imageUrl} onSelect={() => imageUrl && onSetCover(imageUrl)}>
              <ImageUp className="mr-2 h-4 w-4" /> Set as cover
            </ContextMenuItem>
          )}
          {translation?.status === 'done' && translation.shown ? (
            <ContextMenuItem onSelect={() => imageUrl && showOriginal(imageUrl)}>
              <Languages className="mr-2 h-4 w-4" /> Show original
            </ContextMenuItem>
          ) : (
            <ContextMenuItem
              disabled={!imageUrl || translation?.status === 'working'}
              onSelect={() => void translate()}
            >
              <Languages className="mr-2 h-4 w-4" />
              {translation?.status === 'working'
                ? 'Translating…'
                : translation?.status === 'done'
                  ? 'Show translation'
                  : 'Translate page'}
            </ContextMenuItem>
          )}
          {all.status === 'running' ? (
            <ContextMenuItem onSelect={stopTranslateAll}>
              <Languages className="mr-2 h-4 w-4" /> Stop translating ({all.done}/{all.total})
            </ContextMenuItem>
          ) : (
            <ContextMenuItem
              disabled={pageUrls.length === 0 && !loadPageUrls}
              onSelect={() => void translateEveryPage()}
            >
              <Languages className="mr-2 h-4 w-4" /> Translate all pages
            </ContextMenuItem>
          )}
          <ContextMenuSub>
            <ContextMenuSubTrigger>
              <Languages className="mr-2 h-4 w-4" /> Translate into
            </ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuRadioGroup
                value={targetLanguage}
                onValueChange={(name) => appActions.setSetting(READER_TRANSLATE_TARGET, name)}
              >
                {TRANSLATE_LANGUAGES.map(([name]) => (
                  <ContextMenuRadioItem key={name} value={name}>
                    {name}
                  </ContextMenuRadioItem>
                ))}
              </ContextMenuRadioGroup>
              <ContextMenuSeparator />
              <ContextMenuItem
                disabled={!imageUrl || translation?.status === 'working'}
                onSelect={() => void translate(true)}
              >
                Retranslate page
                {imageUrl && savedModelOf(imageUrl) ? ` (was ${savedModelOf(imageUrl)})` : ''}
              </ContextMenuItem>
              <ContextMenuItem
                disabled={all.status === 'running' || (pageUrls.length === 0 && !loadPageUrls)}
                onSelect={() => void translateEveryPage(true)}
              >
                Retranslate all pages
              </ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
          {translation?.status === 'error' && (
            <p role="status" className="px-2 pb-1 text-xs text-muted-foreground">
              {translation.message}
            </p>
          )}
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={toggleFullscreen}>
            <Expand className="mr-2 h-4 w-4" /> Fullscreen
          </ContextMenuItem>
          {alwaysOnTop.available && (
            <ContextMenuCheckboxItem checked={alwaysOnTop.onTop} onSelect={alwaysOnTop.toggle}>
              Keep window on top
            </ContextMenuCheckboxItem>
          )}
          <ContextMenuItem onSelect={() => setReaderPanelOpen(true)}>
            <Settings2 className="mr-2 h-4 w-4" /> Reader settings
          </ContextMenuItem>
          <ContextMenuItem onSelect={openReaderShortcuts}>
            <Keyboard className="mr-2 h-4 w-4" /> Keyboard shortcuts
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <TranslateAllStatus />
    </>
  );
}

/** Translate all's progress, with a way to stop it, and how it went once it's done. */
function TranslateAllStatus() {
  const all = useTranslateAll();
  if (all.status === 'idle') return null;
  return (
    <div
      role="status"
      className="fixed bottom-16 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-full bg-black/85 px-4 py-1.5 text-xs text-white shadow-lg"
    >
      <span>
        {all.status === 'running'
          ? `Translating pages: ${all.done} of ${all.total}`
          : all.failed === 0
            ? `Translated all ${all.total} pages`
            : `Translated ${all.translated} of ${all.total} pages; ${all.failed} had no text or failed`}
      </span>
      <button type="button" onClick={stopTranslateAll} className="font-medium underline">
        {all.status === 'running' ? 'Stop' : 'Close'}
      </button>
    </div>
  );
}
