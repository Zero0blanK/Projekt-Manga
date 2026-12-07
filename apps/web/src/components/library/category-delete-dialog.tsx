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
import { SelectMenu, type SelectMenuOption } from '@/components/ui/select-menu';

export type CategoryDeleteTarget =
  { type: 'category'; name: string } | { type: 'shelf'; status: ShelfStatus; label: string };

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
): { destination: MigrationDestination; label: string } | null {
  if (encoded.startsWith(SHELF_DEST_PREFIX)) {
    const status = encoded.slice(SHELF_DEST_PREFIX.length) as ShelfStatus;
    const shelfLabel = availableShelves.find((s) => s.value === status)?.label ?? status;
    return { destination: { type: 'shelf', status }, label: shelfLabel };
  }
  if (encoded.startsWith(CATEGORY_DEST_PREFIX)) {
    const name = encoded.slice(CATEGORY_DEST_PREFIX.length);
    return { destination: { type: 'category', name }, label: name };
  }
  return null;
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
    return '';
  }, [availableShelves, availableCategories]);

  const destinationOptions = useMemo<SelectMenuOption[]>(
    () => [
      ...availableShelves.map((shelf) => ({
        value: encodeShelfDest(shelf.value),
        label: shelf.label,
        group: 'Shelves',
      })),
      ...availableCategories.map((category) => ({
        value: encodeCategoryDest(category),
        label: category,
        group: 'Custom categories',
      })),
    ],
    [availableShelves, availableCategories],
  );
  const canMigrate = destinationOptions.length > 0;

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

    const decoded = decodeDestination(selectedDest, availableShelves);
    if (!decoded) return;
    const { destination, label: destLabel } = decoded;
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
              ? canMigrate
                ? `${affectedIds.length} ${affectedIds.length === 1 ? 'title is' : 'titles are'} currently in “${label}”. Choose where to move them before deleting:`
                : `${affectedIds.length} ${affectedIds.length === 1 ? 'title is' : 'titles are'} currently in “${label}”. Create another category or restore a default shelf in Settings › Library before deleting this one.`
              : target?.type === 'shelf'
                ? 'This hides the default shelf from your library. You can restore default shelves anytime in Settings › Library.'
                : 'This removes the category and its title assignments. This can’t be undone.'}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {hasTitles && canMigrate && (
          <div className="space-y-1.5">
            <label htmlFor={selectId} className="block text-xs font-medium text-foreground">
              Move titles to
            </label>
            <SelectMenu
              id={selectId}
              value={selectedDest}
              disabled={migrating}
              onChange={setSelectedDest}
              options={destinationOptions}
              className="h-9 w-full text-sm"
            />
          </div>
        )}

        <AlertDialogFooter>
          <AlertDialogCancel disabled={migrating}>Cancel</AlertDialogCancel>
          <Button
            type="button"
            variant="destructive"
            disabled={migrating || (hasTitles && !selectedDest)}
            onClick={() => void handleConfirm()}
          >
            {hasTitles ? (migrating ? 'Migrating…' : 'Migrate & delete') : 'Delete'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
