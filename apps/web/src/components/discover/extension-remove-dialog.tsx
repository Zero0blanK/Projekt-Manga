'use client';

import Link from 'next/link';
import type { ContentKind } from '@projekt-manga/types';
import { ArrowRightLeft, Trash2 } from 'lucide-react';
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

export interface ExtensionRemoveTarget {
  name: string;
  kind: ContentKind;
  affectedTitles: string[];
  onConfirm: () => void;
}

/**
 * Confirmation dialog shown before removing an extension that still backs titles in the
 * user's library, offering a direct link to migrate those titles first.
 */
export function ExtensionRemoveDialog({
  target,
  onClose,
}: {
  target: ExtensionRemoveTarget | null;
  onClose: () => void;
}) {
  if (!target) return null;
  const count = target.affectedTitles.length;
  const migrateHref = target.kind === 'manga' ? '/migrate' : `/migrate?kind=${target.kind}`;
  const preview = target.affectedTitles.slice(0, 4);
  const extra = count - preview.length;

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {target.name}?</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2.5 text-sm text-muted-foreground">
              <p>
                <span className="font-medium text-foreground">
                  {count} {count === 1 ? 'title' : 'titles'}
                </span>{' '}
                in your library currently {count === 1 ? 'uses' : 'use'} this extension. Removing it
                will make new updates and online chapters unavailable until you migrate{' '}
                {count === 1 ? 'it' : 'them'} to another source.
              </p>
              {preview.length > 0 && (
                <ul className="space-y-1 rounded-lg border border-border/50 bg-muted/40 px-3 py-2 text-xs text-foreground">
                  {preview.map((title) => (
                    <li key={title} className="truncate">
                      {title}
                    </li>
                  ))}
                  {extra > 0 && (
                    <li className="text-muted-foreground">
                      and {extra} more {extra === 1 ? 'title' : 'titles'}
                    </li>
                  )}
                </ul>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="flex-wrap gap-2 sm:justify-between">
          <Link
            href={migrateHref}
            onClick={onClose}
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-md border border-primary/40 bg-primary/10 px-3 text-xs font-medium text-primary transition hover:bg-primary/20"
          >
            <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden />
            Migrate titles first
          </Link>
          <div className="flex items-center gap-2">
            <AlertDialogCancel onClick={onClose}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                const run = target.onConfirm;
                onClose();
                run();
              }}
            >
              <Trash2 className="mr-1.5 h-3.5 w-3.5" aria-hidden />
              Remove anyway
            </AlertDialogAction>
          </div>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
