'use client';

import { useEffect, useId, useMemo, useState } from 'react';
import type { ContentKind } from '@projekt-manga/types';
import { actions, type ShelfStatus } from '@/lib/app-store';
import { DEFAULT_CATEGORY_KIND } from '@/lib/category-names';
import {
  hideBuiltInShelf,
  migrateTitlesDestination,
  type MigrationDestination,
} from '@/lib/category-preferences';
import { libraryActions } from '@/lib/library-store';
import { reportError } from '@/lib/report-error';
import { toast } from '@/hooks/use-toast';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';

export type CategoryDeleteTarget =
  { type: 'category'; name: string } | { type: 'shelf'; status: ShelfStatus; label: string };

const NONE_DEST = 'none';
const SHELF_DEST_PREFIX = 'shelf:';
const CATEGORY_DEST_PREFIX = 'category:';

function encodeShelfDest(status: ShelfStatus): string {
  return `${SHELF_DEST_PREFIX}${status}`;
}

function encodeCategoryDest(name: string): string {
  return `${CATEGORY_DEST_PREFIX}${name}`;
}

function decodeDestination(
  encoded: string,
  availableShelves: Array<{ value: ShelfStatus; label: string }>,
): { destination: MigrationDestination; label: string } {
  if (encoded === NONE_DEST) {
    return { destination: { type: 'shelf', status: null }, label: 'Library (no shelf)' };
  }
  if (encoded.startsWith(SHELF_DEST_PREFIX)) {
    const status = encoded.slice(SHELF_DEST_PREFIX.length) as ShelfStatus;
    const shelfLabel = availableShelves.find((s) => s.value === status)?.label ?? status;
    return { destination: { type: 'shelf', status }, label: shelfLabel };
  }
  const name = encoded.slice(CATEGORY_DEST_PREFIX.length);
  return { destination: { type: 'category', name }, label: name };
}

export function CategoryDeleteDialog({
  open,
  onOpenChange,
  kind,
  target,
  affectedIds,
  availableShelves,
  availableCategories,
  onDeleted,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  kind?: ContentKind;
  target: CategoryDeleteTarget | null;
  affectedIds: string[];
  availableShelves: Array<{ value: ShelfStatus; label: string }>;
  availableCategories: string[];
  onDeleted: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const resolvedKind = kind ?? DEFAULT_CATEGORY_KIND;
  const selectId = useId();
  const label = target ? (target.type === 'category' ? target.name : target.label) : '';
  const hasTitles = affectedIds.length > 0;

  const defaultDest = useMemo(() => {
    if (availableShelves.length > 0) return encodeShelfDest(availableShelves[0].value);
    if (availableCategories.length > 0) return encodeCategoryDest(availableCategories[0]);
    return NONE_DEST;
  }, [availableShelves, availableCategories]);

  const [selectedDest, setSelectedDest] = useState(defaultDest);
  const [migrating, setMigrating] = useState(false);

  const targetKey = target
    ? target.type === 'category'
      ? `c:${target.name}`
      : `s:${target.status}`
    : '';

  useEffect(() => {
    if (open) {
      setSelectedDest(defaultDest);
      setMigrating(false);
    }
  }, [open, targetKey, defaultDest]);

  const removeTarget = () => {
    if (!target) return;
    if (target.type === 'category') {
      if (kind !== undefined) actions.removeCategory(target.name, kind);
      else actions.removeCategory(target.name);
    } else {
      hideBuiltInShelf(resolvedKind, target.status);
    }
  };

  const handleConfirm = async () => {
    if (!target || migrating) return;
    if (!hasTitles) {
      removeTarget();
      onDeleted();
      onOpenChange(false);
      return;
    }

    const { destination, label: destLabel } = decodeDestination(selectedDest, availableShelves);
    setMigrating(true);
    try {
      await migrateTitlesDestination(affectedIds, destination, resolvedKind, {
        setShelf: async (mangaId, status) => {
          if (status === null) await libraryActions.removeShelf(mangaId);
          else await libraryActions.setShelf(mangaId, status);
        },
        removeFromCategory: target.type === 'category' ? target.name : undefined,
      });
      removeTarget();
      const count = affectedIds.length;
      toast({
        description: `Moved ${count} ${count === 1 ? 'title' : 'titles'} to ${destLabel} and deleted “${label}”.`,
      });
      onDeleted();
      onOpenChange(false);
    } catch (error) {
      reportError(error, `Couldn't move titles from “${label}”. Nothing was deleted.`);
    } finally {
      setMigrating(false);
    }
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!migrating) onOpenChange(next);
      }}
    >
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete &quot;{label}&quot;?</AlertDialogTitle>
          <AlertDialogDescription>
            {hasTitles
              ? `${affectedIds.length} ${affectedIds.length === 1 ? 'title is' : 'titles are'} currently in “${label}”. Choose where to move them before deleting:`
              : target?.type === 'shelf'
                ? 'This hides the default shelf from your library. You can restore default shelves anytime in Settings › Library.'
                : 'This removes the category and its title assignments. This can’t be undone.'}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {hasTitles && (
          <div className="space-y-1.5">
            <label htmlFor={selectId} className="block text-xs font-medium text-foreground">
              Move titles to
            </label>
            <select
              id={selectId}
              value={selectedDest}
              disabled={migrating}
              onChange={(event) => setSelectedDest(event.target.value)}
              className="flex h-9 w-full rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-foreground outline-none focus:border-primary/60 disabled:opacity-50"
            >
              {availableShelves.length > 0 && (
                <optgroup label="Shelves">
                  {availableShelves.map((shelf) => (
                    <option key={shelf.value} value={encodeShelfDest(shelf.value)}>
                      {shelf.label}
                    </option>
                  ))}
                </optgroup>
              )}
              {availableCategories.length > 0 && (
                <optgroup label="Custom categories">
                  {availableCategories.map((category) => (
                    <option key={category} value={encodeCategoryDest(category)}>
                      {category}
                    </option>
                  ))}
                </optgroup>
              )}
              <option value={NONE_DEST}>Library (no shelf)</option>
            </select>
          </div>
        )}

        <AlertDialogFooter>
          <AlertDialogCancel disabled={migrating}>Cancel</AlertDialogCancel>
          <Button
            type="button"
            variant="destructive"
            disabled={migrating}
            onClick={() => void handleConfirm()}
          >
            {hasTitles ? (migrating ? 'Migrating…' : 'Migrate & delete') : 'Delete'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
