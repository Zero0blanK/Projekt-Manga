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
import { actions, getSetting, useSetting } from '@/lib/app-store';
import { unsignedBatchAuthorKey } from '@/lib/extension-status';

/**
 * Settings › Extensions › "Warn before installing from unsigned repositories". On unless
 * the reader ticked "Don't ask again" on the warning, or turned it off there.
 */
export const WARN_UNSIGNED_REPOSITORIES = 'warnUnsignedRepositories';

/**
 * JSON-encoded list of unsigned repository authors the reader explicitly trusted via
 * "Don't ask again for <author>". Kept as a compact string so it round-trips through
 * `app-store` and shared `ui-settings.json`.
 */
export const TRUSTED_UNSIGNED_AUTHORS = 'trustedUnsignedAuthors';

const MAX_TRUSTED_UNSIGNED_AUTHORS = 64;

export interface TrustedUnsignedAuthor {
  key: string;
  label: string;
}

export interface UnsignedInstallConfirmOptions {
  /** Extension or package display name, when known. */
  name?: string;
  /** `'apk'` shows the APK package warning copy; defaults to `'extension'`. */
  kind?: 'extension' | 'apk';
  /** Number of items in a batch update for one unsigned author/repository. */
  batchCount?: number;
  /** Repository author or host label shown in the warning and used for per-author trust. */
  author?: string;
  /** Canonical author/repository key (e.g. `unsignedBatchAuthorKey(author, repo)`). */
  authorKey?: string;
}

export function normalizeUnsignedAuthorKey(
  options?: Pick<UnsignedInstallConfirmOptions, 'author' | 'authorKey'> | null,
): string | null {
  const explicit = options?.authorKey?.trim().toLowerCase();
  if (explicit && explicit !== 'unknown') return explicit;
  const author = options?.author?.trim();
  if (!author) return null;
  const key = unsignedBatchAuthorKey(author, null);
  return key === 'unknown' ? null : key;
}

export function parseTrustedUnsignedAuthors(raw: unknown): TrustedUnsignedAuthor[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: TrustedUnsignedAuthor[] = [];
    for (const item of parsed) {
      let key = '';
      let label = '';
      if (typeof item === 'string') {
        key = item.trim().toLowerCase();
        label = item.replace(/^(?:author|repo):/i, '').trim() || key;
      } else if (item && typeof item === 'object') {
        const record = item as { k?: unknown; l?: unknown; key?: unknown; label?: unknown };
        const rawKey =
          typeof record.k === 'string'
            ? record.k
            : typeof record.key === 'string'
              ? record.key
              : '';
        const rawLabel =
          typeof record.l === 'string'
            ? record.l
            : typeof record.label === 'string'
              ? record.label
              : '';
        key = rawKey.trim().toLowerCase();
        label = rawLabel.trim() || key.replace(/^(?:author|repo):/i, '');
      }
      if (!key || key === 'unknown' || seen.has(key)) continue;
      seen.add(key);
      out.push({ key, label });
      if (out.length >= MAX_TRUSTED_UNSIGNED_AUTHORS) break;
    }
    return out;
  } catch {
    return [];
  }
}

function serializeTrustedUnsignedAuthors(entries: readonly TrustedUnsignedAuthor[]): string {
  const compact = entries.slice(-MAX_TRUSTED_UNSIGNED_AUTHORS).map((entry) => ({
    k: entry.key,
    l: entry.label,
  }));
  return JSON.stringify(compact);
}

export function getTrustedUnsignedAuthors(): TrustedUnsignedAuthor[] {
  return parseTrustedUnsignedAuthors(getSetting(TRUSTED_UNSIGNED_AUTHORS, ''));
}

export function useTrustedUnsignedAuthors(): TrustedUnsignedAuthor[] {
  const raw = useSetting(TRUSTED_UNSIGNED_AUTHORS, '');
  return parseTrustedUnsignedAuthors(raw);
}

export function isUnsignedAuthorTrusted(
  options?: Pick<UnsignedInstallConfirmOptions, 'author' | 'authorKey'> | null,
): boolean {
  if (getSetting(WARN_UNSIGNED_REPOSITORIES, true) === false) return true;
  const key = normalizeUnsignedAuthorKey(options);
  if (!key) return false;
  return getTrustedUnsignedAuthors().some((entry) => entry.key === key);
}

export function trustUnsignedAuthor(key: string, label: string): void {
  const normalized = key.trim().toLowerCase();
  if (!normalized || normalized === 'unknown') return;
  const cleanLabel = label.trim() || normalized.replace(/^(?:author|repo):/i, '');
  const existing = getTrustedUnsignedAuthors().filter((entry) => entry.key !== normalized);
  existing.push({ key: normalized, label: cleanLabel });
  actions.setSetting(TRUSTED_UNSIGNED_AUTHORS, serializeTrustedUnsignedAuthors(existing));
}

export function untrustUnsignedAuthor(key: string): void {
  const normalized = key.trim().toLowerCase();
  const next = getTrustedUnsignedAuthors().filter((entry) => entry.key !== normalized);
  actions.setSetting(TRUSTED_UNSIGNED_AUTHORS, serializeTrustedUnsignedAuthors(next));
}

export function clearTrustedUnsignedAuthors(): void {
  actions.setSetting(TRUSTED_UNSIGNED_AUTHORS, '[]');
}

interface PendingConfirm {
  options: UnsignedInstallConfirmOptions | null;
  resolve: (value: boolean) => void;
}

/**
 * The warning before installing a source from a repository that doesn't sign its sources.
 * `confirmUnsigned` resolves true to install anyway; with the warning turned off (or when
 * the author was previously trusted) it resolves true at once, without asking. Concurrent
 * prompts are queued in FIFO order so starting one source update never cancels another.
 * Render `dialog` once in the component tree.
 */
export function useUnsignedInstallConfirm(): {
  confirmUnsigned: (options?: UnsignedInstallConfirmOptions) => Promise<boolean>;
  dialog: ReactNode;
  open: boolean;
} {
  const [open, setOpen] = useState(false);
  const [dontAsk, setDontAsk] = useState(false);
  const [prompt, setPrompt] = useState<UnsignedInstallConfirmOptions | null>(null);
  const active = useRef<PendingConfirm | null>(null);
  const queue = useRef<PendingConfirm[]>([]);

  const showNext = useCallback(() => {
    while (queue.current.length > 0) {
      const next = queue.current.shift()!;
      if (isUnsignedAuthorTrusted(next.options)) {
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
    if (isUnsignedAuthorTrusted(options)) return Promise.resolve(true);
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
  const authorLabel = prompt?.author?.trim() || null;
  const authorKey = normalizeUnsignedAuthorKey(prompt);
  const title =
    batchCount > 1 && authorLabel
      ? `Update ${batchCount} extensions from ${authorLabel} (unsigned)?`
      : prompt?.name && authorLabel
        ? `Install or update ${prompt.name} from ${authorLabel} (unsigned)?`
        : prompt?.name
          ? `Install or update ${prompt.name} from an unsigned repository?`
          : 'Install from an unsigned repository?';
  const description = isApk
    ? batchCount > 1
      ? 'These APK extensions come from an unsigned repository and will run on your computer. Continue only if you trust this publisher.'
      : 'This APK extension comes from an unsigned repository and will run on your computer. Continue only if you trust its publisher.'
    : 'This repository does not sign its sources, so nothing verifies who wrote this code. Only install it if you trust the repository.';

  const checkboxLabel =
    authorKey && authorLabel ? `Don't ask again for ${authorLabel}` : "Don't ask again";

  const dialog = (
    <AlertDialog open={open} onOpenChange={(next) => !next && settle(false)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <label className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            checked={dontAsk}
            onChange={(event) => setDontAsk(event.target.checked)}
            className="size-4 accent-primary"
          />
          {checkboxLabel}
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
              if (dontAsk) {
                if (authorKey) {
                  trustUnsignedAuthor(authorKey, authorLabel ?? authorKey);
                } else {
                  actions.setSetting(WARN_UNSIGNED_REPOSITORIES, false);
                }
              }
              settle(true);
            }}
          >
            Install anyway
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return { confirmUnsigned, dialog, open };
}
