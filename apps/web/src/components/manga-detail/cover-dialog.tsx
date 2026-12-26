'use client';

import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Download, ImageOff, ImageUp, RotateCcw, X } from 'lucide-react';
import { removeMangaCover, uploadMangaCover } from '@projekt-manga/api-client';
import { MANGA_COVER_MIME_TYPES } from '@projekt-manga/schemas';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Cover } from '@/components/cover';
import { useCoverBlur } from '@/components/discover/cover-privacy-provider';
import { toast } from '@/hooks/use-toast';
import { coverFileName, coverFileProblem } from '@/lib/cover-file';
import { queryClient, queryKeys } from '@/lib/query-client';
import type { Manga } from '@/lib/manga-data';

const secondaryButtonClass =
  'inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-background px-3 py-1.5 text-xs font-medium text-foreground transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:pointer-events-none disabled:opacity-45';

const primaryButtonClass =
  'inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:pointer-events-none disabled:opacity-45';

/**
 * Clean poster cover shared by manga and anime detail & preview pages.
 * Keeps artwork unobstructed at rest and opens a theme-matched cover viewer dialog
 * displaying the full-resolution, uncropped cover with save and custom-cover controls.
 */
export function MangaCoverDialog({
  manga,
  placeholderCoverUrl,
}: {
  manga: Manga;
  placeholderCoverUrl?: string | null;
}) {
  const router = useRouter();
  const fileInput = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState<'save' | 'change' | 'reset' | null>(null);
  const [imageError, setImageError] = useState(false);
  // Only a title in the library has a local row a custom cover can belong to.
  const editable = manga.editable;
  const hasCustomCover = editable?.override?.has_cover === true;
  const mangaId = manga.inLibrary ? manga.id : undefined;
  const blurCover = useCoverBlur(manga.source, mangaId);

  useEffect(() => {
    setImageError(false);
  }, [manga.thumbnailUrl]);

  const saveCover = async () => {
    if (!manga.thumbnailUrl) return;
    setBusy('save');
    try {
      const response = await fetch(manga.thumbnailUrl, { credentials: 'include' });
      if (!response.ok) throw new Error(String(response.status));
      const image = await response.blob();
      const href = URL.createObjectURL(image);
      const link = document.createElement('a');
      link.href = href;
      link.download = coverFileName(manga.title, image.type);
      document.body.append(link);
      link.click();
      link.remove();
      // Late enough for the download to have read it.
      setTimeout(() => URL.revokeObjectURL(href), 10_000);
    } catch {
      toast({ description: "Couldn't save the cover — try again." });
    } finally {
      setBusy(null);
    }
  };

  const changed = (message: string) => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.mangaLibrary });
    router.refresh();
    toast({ description: message });
  };

  const chooseCover = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const problem = coverFileProblem(file);
    if (problem) {
      toast({ description: problem });
      return;
    }
    setBusy('change');
    try {
      await uploadMangaCover(manga.id, file);
      changed('Cover changed. Only you see it; the source’s cover stays underneath.');
    } catch (error) {
      toast({
        description:
          error instanceof Error && error.message
            ? `Couldn't change the cover: ${error.message}`
            : "Couldn't change the cover — try again.",
      });
    } finally {
      setBusy(null);
    }
  };

  const restoreSourceCover = async () => {
    setBusy('reset');
    try {
      await removeMangaCover(manga.id);
      changed('Showing the source’s cover again.');
    } catch {
      toast({ description: "Couldn't restore the source’s cover — try again." });
    } finally {
      setBusy(null);
    }
  };

  const showImage = Boolean(manga.thumbnailUrl) && !imageError;

  return (
    <Dialog>
      <DialogTrigger asChild>
        <button
          type="button"
          className="group block w-full cursor-zoom-in rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          aria-label={`View cover for ${manga.title}`}
        >
          <div className="relative aspect-[2/3] w-full overflow-hidden rounded-xl border border-border/50 bg-muted shadow-md transition duration-200 group-hover:border-border group-hover:shadow-lg dark:shadow-lg">
            <Cover
              sourceId={manga.source}
              mangaId={mangaId}
              src={manga.thumbnailUrl}
              placeholderSrc={placeholderCoverUrl}
              alt={manga.title}
              rounded="rounded-xl"
              className="h-full w-full"
              priority
            />
          </div>
        </button>
      </DialogTrigger>

      <DialogContent
        hideClose
        className="w-[min(30rem,calc(100vw-2rem))] max-w-none gap-0 overflow-hidden rounded-2xl border border-border/70 bg-background/95 p-0 shadow-2xl backdrop-blur-xl sm:rounded-2xl"
      >
        <DialogTitle className="sr-only">{manga.title} cover</DialogTitle>
        <DialogDescription className="sr-only">
          The cover at a larger size, with options to save
          {editable ? ' or change' : ''} it.
        </DialogDescription>

        <div className="flex items-center justify-between gap-3 border-b border-border/50 px-4 py-3">
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-foreground">{manga.title}</p>
            <p className="text-xs text-muted-foreground">
              {hasCustomCover ? 'Custom cover' : 'Cover art'}
            </p>
          </div>
          <DialogClose
            aria-label="Close cover"
            title="Close cover"
            className="grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground transition hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <X className="size-4" aria-hidden="true" />
          </DialogClose>
        </div>

        <div
          data-testid="cover-viewer-image"
          className="relative flex min-h-64 items-center justify-center bg-muted/35 p-4 sm:p-5"
        >
          {showImage ? (
            <div className="relative overflow-hidden rounded-xl border border-border/40 bg-muted shadow-lg">
              {/* eslint-disable-next-line @next/next/no-img-element -- full-resolution uncropped cover viewer */}
              <img
                src={manga.thumbnailUrl!}
                alt={blurCover ? `Adult cover hidden: ${manga.title}` : manga.title}
                onError={() => setImageError(true)}
                className={`block max-h-[min(64dvh,36rem)] max-w-full w-auto object-contain ${
                  blurCover ? 'blur-xl' : ''
                }`}
              />
              {blurCover && (
                <span className="absolute inset-0 grid place-items-center bg-background/40 text-xs font-semibold text-foreground">
                  Adult cover blurred
                </span>
              )}
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2 py-12 text-muted-foreground">
              <ImageOff className="size-7 opacity-50" aria-hidden="true" />
              <span className="text-xs">No cover image available</span>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 bg-surface/40 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            {editable && (
              <>
                <input
                  ref={fileInput}
                  type="file"
                  accept={MANGA_COVER_MIME_TYPES.join(',')}
                  className="sr-only"
                  aria-label="Choose a new cover image"
                  tabIndex={-1}
                  onChange={(event) => void chooseCover(event)}
                />
                <button
                  type="button"
                  className={secondaryButtonClass}
                  disabled={busy !== null}
                  onClick={() => fileInput.current?.click()}
                >
                  <ImageUp className="size-3.5" aria-hidden="true" />
                  {busy === 'change' ? 'Changing…' : 'Change cover…'}
                </button>
                {hasCustomCover && (
                  <button
                    type="button"
                    className={secondaryButtonClass}
                    disabled={busy !== null}
                    onClick={() => void restoreSourceCover()}
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    {busy === 'reset' ? 'Restoring…' : 'Use source cover'}
                  </button>
                )}
              </>
            )}
          </div>
          <button
            type="button"
            className={primaryButtonClass}
            disabled={!manga.thumbnailUrl || busy !== null}
            onClick={() => void saveCover()}
          >
            <Download className="size-3.5" aria-hidden="true" />
            {busy === 'save' ? 'Saving…' : 'Save image'}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
