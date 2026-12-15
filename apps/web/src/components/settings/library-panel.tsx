'use client';

import { useMemo, useState } from 'react';
import { CONTENT_KIND_VALUES, type ContentKind } from '@projekt-manga/types';
import {
  Field,
  Group,
  NumberSelect,
  OptionSelect,
  Panel,
  Toggle,
} from '@/components/settings/field-controls';
import { SourceAlerts } from '@/components/settings/source-alerts';
import { SyncPanel } from '@/components/settings/sync-panel';
import {
  CategoryDeleteDialog,
  type CategoryDeleteTarget,
} from '@/components/library/category-delete-dialog';
import { shelfOf as resolveShelf } from '@/components/library/constants';
import { SegmentedTabs } from '@/components/media/segmented-tabs';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  SHELF_OPTIONS,
  actions,
  useAppState,
  useNumberSetting,
  useSetting,
  type ShelfStatus,
} from '@/lib/app-store';
import {
  DEFAULT_CATEGORY_KIND,
  MAX_CATEGORY_NAME,
  categoriesForKind,
  categoryMembersForKind,
  categoryNameProblem,
} from '@/lib/category-names';
import {
  hiddenShelvesForKind,
  renameBuiltInShelf,
  restoreBuiltInShelves,
  visibleShelvesForKind,
} from '@/lib/category-preferences';
import { KIND_META, kindOf } from '@/lib/content-kinds';
import { SHOW_RECENTLY_UPDATED } from '@/lib/library-layout';
import { useLibraryState, useMangaLibrary } from '@/lib/library-store';

type EditCategoryTarget =
  { type: 'category'; name: string } | { type: 'shelf'; status: ShelfStatus; label: string };

function CategoriesSettingsPanel() {
  const [activeKind, setActiveKind] = useState<ContentKind>(DEFAULT_CATEGORY_KIND);
  const [newName, setNewName] = useState('');
  const [editing, setEditing] = useState<EditCategoryTarget | null>(null);
  const [editName, setEditName] = useState('');
  const [deleting, setDeleting] = useState<CategoryDeleteTarget | null>(null);

  const settings = useAppState((s) => s.settings);
  const customCategories = useAppState((s) => categoriesForKind(s, activeKind));
  const categoryMembers = useAppState((s) => categoryMembersForKind(s, activeKind));
  const { manga: wholeLibrary } = useMangaLibrary();
  const { shelf } = useLibraryState();

  const kindOptions = useMemo(
    () =>
      CONTENT_KIND_VALUES.map((kind) => ({
        value: kind,
        label: KIND_META[kind].label,
        icon: KIND_META[kind].icon,
      })),
    [],
  );

  const kindLibrary = useMemo(
    () => wholeLibrary.filter((m) => kindOf(m) === activeKind),
    [wholeLibrary, activeKind],
  );

  const visibleShelves = useMemo(
    () => visibleShelvesForKind(activeKind, settings),
    [activeKind, settings],
  );
  const hiddenShelves = useMemo(
    () => hiddenShelvesForKind(activeKind, settings),
    [activeKind, settings],
  );

  const shelfIdsByStatus = useMemo(() => {
    const map = new Map<ShelfStatus, string[]>();
    for (const s of visibleShelves) {
      map.set(
        s.value,
        kindLibrary.filter((m) => resolveShelf(m, shelf) === s.value).map((m) => m.id),
      );
    }
    return map;
  }, [visibleShelves, kindLibrary, shelf]);

  const shelfLabels = useMemo(
    () => ['All', ...visibleShelves.map((s) => s.label)],
    [visibleShelves],
  );

  const newNameProblem = categoryNameProblem(newName, {
    shelves: shelfLabels,
    categories: customCategories,
    kind: activeKind,
  });

  const editProblem = editing
    ? editing.type === 'category'
      ? categoryNameProblem(editName, {
          shelves: shelfLabels,
          categories: customCategories,
          current: editing.name,
          kind: activeKind,
        })
      : categoryNameProblem(editName, {
          shelves: [
            'All',
            ...visibleShelves.filter((s) => s.value !== editing.status).map((s) => s.label),
          ],
          categories: customCategories,
          current: editing.label,
          kind: activeKind,
        })
    : null;

  const handleAddCategory = () => {
    const trimmed = newName.trim();
    if (!trimmed || newNameProblem) return;
    actions.addCategory(trimmed, activeKind);
    setNewName('');
  };

  const handleSubmitEdit = () => {
    if (!editing || editProblem) return;
    const trimmed = editName.trim();
    if (!trimmed) return;
    if (editing.type === 'category') {
      actions.renameCategory(editing.name, trimmed, activeKind);
    } else {
      renameBuiltInShelf(activeKind, editing.status, trimmed);
    }
    setEditing(null);
  };

  const affectedIds = useMemo(() => {
    if (!deleting) return [];
    if (deleting.type === 'category') return categoryMembers[deleting.name] ?? [];
    return shelfIdsByStatus.get(deleting.status) ?? [];
  }, [deleting, categoryMembers, shelfIdsByStatus]);

  const availableShelvesForDelete = useMemo(
    () =>
      visibleShelves
        .filter((s) => deleting?.type !== 'shelf' || s.value !== deleting.status)
        .map(({ value, label }) => ({ value, label })),
    [visibleShelves, deleting],
  );

  const availableCategoriesForDelete = useMemo(
    () => customCategories.filter((c) => deleting?.type !== 'category' || c !== deleting.name),
    [customCategories, deleting],
  );

  return (
    <Panel title="Categories" subtitle="Manage your default shelves and custom categories">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedTabs
          label="Category media kind"
          options={kindOptions}
          value={activeKind}
          onChange={setActiveKind}
          size="sm"
        />
        {hiddenShelves.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => restoreBuiltInShelves(activeKind)}
          >
            Restore hidden default shelves
          </Button>
        )}
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          handleAddCategory();
        }}
        className="space-y-1.5"
      >
        <div className="flex items-center gap-2">
          <Input
            aria-label="New category name"
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            maxLength={MAX_CATEGORY_NAME}
            aria-invalid={newNameProblem ? true : undefined}
            aria-describedby={newNameProblem ? 'settings-new-category-problem' : undefined}
            placeholder="New category name"
            className="h-9 max-w-xs text-sm"
          />
          <Button type="submit" size="sm" disabled={!newName.trim() || !!newNameProblem}>
            Add category
          </Button>
        </div>
        {newNameProblem && (
          <p id="settings-new-category-problem" role="alert" className="text-xs text-destructive">
            {newNameProblem}
          </p>
        )}
      </form>

      <div className="divide-y divide-border/50 border-t border-border/50">
        {visibleShelves.map((s) => {
          const count = shelfIdsByStatus.get(s.value)?.length ?? 0;
          return (
            <div
              key={s.value}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-sm font-medium text-foreground">{s.label}</span>
                <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                  Default
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {count} {count === 1 ? 'title' : 'titles'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={`Edit ${s.label}`}
                  onClick={() => {
                    setEditing({ type: 'shelf', status: s.value, label: s.label });
                    setEditName(s.label);
                  }}
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={`Delete ${s.label}`}
                  className="text-destructive hover:text-destructive"
                  onClick={() => setDeleting({ type: 'shelf', status: s.value, label: s.label })}
                >
                  Delete
                </Button>
              </div>
            </div>
          );
        })}

        {customCategories.map((category) => {
          const count = categoryMembers[category]?.length ?? 0;
          return (
            <div
              key={category}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-sm font-medium text-foreground">{category}</span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {count} {count === 1 ? 'title' : 'titles'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={`Edit ${category}`}
                  onClick={() => {
                    setEditing({ type: 'category', name: category });
                    setEditName(category);
                  }}
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={`Delete ${category}`}
                  className="text-destructive hover:text-destructive"
                  onClick={() => setDeleting({ type: 'category', name: category })}
                >
                  Delete
                </Button>
              </div>
            </div>
          );
        })}

        {visibleShelves.length === 0 && customCategories.length === 0 && (
          <p className="px-4 py-4 text-xs text-muted-foreground">
            No visible categories. Add a custom category or restore hidden default shelves.
          </p>
        )}
      </div>

      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>
              {editing?.type === 'shelf' ? 'Rename shelf' : 'Rename category'}
            </DialogTitle>
            <DialogDescription className="sr-only">
              Enter a new name and save your changes.
            </DialogDescription>
          </DialogHeader>
          <Input
            autoFocus
            aria-label={editing?.type === 'shelf' ? 'Shelf name' : 'Category name'}
            value={editName}
            onChange={(event) => setEditName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') handleSubmitEdit();
            }}
            maxLength={MAX_CATEGORY_NAME}
            aria-invalid={editProblem ? true : undefined}
            aria-describedby={editProblem ? 'settings-rename-category-problem' : undefined}
            placeholder={editing?.type === 'shelf' ? 'Shelf name' : 'Category name'}
          />
          {editProblem && (
            <p
              id="settings-rename-category-problem"
              role="alert"
              className="text-xs text-destructive"
            >
              {editProblem}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              onClick={handleSubmitEdit}
              disabled={!editName.trim() || !!editProblem}
            >
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <CategoryDeleteDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        kind={activeKind}
        target={deleting}
        affectedIds={affectedIds}
        availableShelves={availableShelvesForDelete}
        availableCategories={availableCategoriesForDelete}
        onDeleted={() => setDeleting(null)}
      />
    </Panel>
  );
}

/**
 * Settings › Library: the library page, where new titles go, and keeping it up to date
 * (what Update Library checks, scheduled checks, and per-source alerts).
 */
export function LibraryPanel() {
  const automaticUpdates = useSetting('automaticLibraryUpdates', true) as boolean;
  const intervalHours = useNumberSetting('automaticLibraryUpdateIntervalHours', 12);

  return (
    <div className="space-y-6">
      <Panel title="Library" subtitle="The library page, and where new titles go">
        <Field
          label="Show Recently Updated"
          hint="The column of the latest chapters and episodes beside your library, on wide screens"
        >
          <Toggle settingKey={SHOW_RECENTLY_UPDATED} />
        </Field>
        <Field label="Default shelf" hint="Where titles added from Discover go">
          <OptionSelect settingKey="defaultShelf" options={SHELF_OPTIONS} defaultValue="reading" />
        </Field>
      </Panel>

      <CategoriesSettingsPanel />

      <SyncPanel show="library" />

      <Panel
        title="Scheduled checks"
        subtitle="Looking for new chapters and episodes on your behalf"
      >
        <Group label="Automatic updates" />
        <Field
          label="Check for new chapters and episodes automatically"
          hint="Checks for new chapters and episodes while the app is open or in the tray"
        >
          <Toggle settingKey="automaticLibraryUpdates" defaultOn />
        </Field>
        <Field
          label="Check interval"
          hint="Longer intervals send fewer requests to sources"
          nested
          disabled={!automaticUpdates}
        >
          <NumberSelect
            settingKey="automaticLibraryUpdateIntervalHours"
            options={[6, 12, 24, 48, 72]}
            defaultValue={12}
            format={(hours) => `${hours} hours`}
          />
        </Field>
        <Field
          label="Current cadence"
          hint="Takes effect after the next check"
          nested
          disabled={!automaticUpdates}
        >
          <span className="text-xs text-muted-foreground">Every {intervalHours} hours</span>
        </Field>
        <SourceAlerts />
      </Panel>
    </div>
  );
}
