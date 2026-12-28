'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { actions, getSetting } from '@/lib/app-store';

/**
 * Settings › Extensions › "Warn before installing from unsigned repositories". On unless
 * the reader ticked "Don't ask again" on the warning, or turned it off there.
 */
export const WARN_UNSIGNED_REPOSITORIES = 'warnUnsignedRepositories';

export interface UnsignedInstallConfirmOptions {
  /** Extension or package display name, when known. */
  name?: string;
  /** `'apk'` shows the APK package warning copy; defaults to `'extension'`. */
  kind?: 'extension' | 'apk';
  /** Number of items in a batch update for one unsigned author/repository. */
  batchCount?: number;
  /** Repository author or host label shown for batch updates. */
  author?: string;
}

interface PendingConfirm {
  options: UnsignedInstallConfirmOptions | null;
  resolve: (value: boolean) => void;
}

/**
 * The warning before installing a source from a repository that doesn't sign its sources.
 * `confirmUnsigned` resolves true to install anyway; with the warning turned off it
 * resolves true at once, without asking. Concurrent prompts are queued in FIFO order so
 * starting one source update never cancels another. Render `dialog` once in the component tree.
 */
export function useUnsignedInstallConfirm(): {
  confirmUnsigned: (options?: UnsignedInstallConfirmOptions) => Promise<boolean>;
  dialog: ReactNode;
} {
  const [open, setOpen] = useState(false);
  const [dontAsk, setDontAsk] = useState(false);
  const [prompt, setPrompt] = useState<UnsignedInstallConfirmOptions | null>(null);
  const active = useRef<PendingConfirm | null>(null);
  const queue = useRef<PendingConfirm[]>([]);

  const showNext = useCallback(() => {
    while (queue.current.length > 0) {
      const next = queue.current.shift()!;
      if (getSetting(WARN_UNSIGNED_REPOSITORIES, true) === false) {
        next.resolve(true);
        continue;
      }
      active.current = next;
      setDontAsk(false);
      setPrompt(next.options);
      setOpen(true);
      return;
    }
    active.current = null;
    setOpen(false);
  }, []);

  const settle = useCallback(
    (value: boolean) => {
      const current = active.current;
      active.current = null;
      current?.resolve(value);
      showNext();
    },
    [showNext],
  );

  const confirmUnsigned = useCallback((options?: UnsignedInstallConfirmOptions) => {
    if (getSetting(WARN_UNSIGNED_REPOSITORIES, true) === false) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const entry: PendingConfirm = { options: options ?? null, resolve };
      if (active.current) {
        queue.current.push(entry);
        return;
      }
      active.current = entry;
      setDontAsk(false);
      setPrompt(entry.options);
      setOpen(true);
    });
  }, []);

  useEffect(
    () => () => {
      active.current?.resolve(false);
      active.current = null;
      while (queue.current.length > 0) {
        queue.current.shift()!.resolve(false);
      }
    },
    [],
  );

  const isApk = prompt?.kind === 'apk';
  const batchCount = prompt?.batchCount ?? 0;
  const title =
    batchCount > 1 && prompt?.author
      ? `Update ${batchCount} extensions from ${prompt.author} (unsigned)?`
      : isApk && prompt?.name
        ? `Install or update ${prompt.name} from an unsigned repository?`
        : prompt?.name
          ? `Install or update ${prompt.name} from an unsigned repository?`
          : 'Install from an unsigned repository?';
  const description = isApk
    ? batchCount > 1
      ? 'These APK extensions come from an unsigned repository and will run on your computer. Continue only if you trust this publisher.'
      : 'This APK extension comes from an unsigned repository and will run on your computer. Continue only if you trust its publisher.'
    : 'This repository does not sign its sources, so nothing verifies who wrote this code. Only install it if you trust the repository.';

  const dialog = (
    <AlertDialog open={open} onOpenChange={(next) => !next && settle(false)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            checked={dontAsk}
            onChange={(event) => setDontAsk(event.target.checked)}
            className="size-4 accent-primary"
          />
          Don&apos;t ask again
        </label>
        <AlertDialogFooter>
          <AlertDialogCancel
            onClick={(event) => {
              event.preventDefault();
              settle(false);
            }}
          >
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={(event) => {
              event.preventDefault();
              // Only "Install anyway" saves it: ticking the box and cancelling changes nothing.
              if (dontAsk) actions.setSetting(WARN_UNSIGNED_REPOSITORIES, false);
              settle(true);
            }}
          >
            Install anyway
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return { confirmUnsigned, dialog };
}
