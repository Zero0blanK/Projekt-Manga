import { useMemo, useRef, useState } from 'react';
import type { ContentKind } from '@projekt-manga/types';
import type { Manga } from '@/lib/manga-data';
import { kindOf } from '@/lib/content-kinds';
import { useMangaLibrary, useLibraryState } from '@/lib/library-store';
import { actions, useAppState, type ShelfStatus } from '@/lib/app-store';
import { shelfOf as resolveShelf } from '@/components/library/constants';
import {
  CategoryDeleteDialog,
  type CategoryDeleteTarget,
} from '@/components/library/category-delete-dialog';
import { renameBuiltInShelf, visibleShelvesForKind } from '@/lib/category-preferences';
import { Plus } from 'lucide-react';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import {
  DEFAULT_CATEGORY_KIND,
  MAX_CATEGORY_NAME,
  categoriesForKind,
  categoryMembersForKind,
  categoryNameProblem,
} from '@/lib/category-names';
import { toast } from '@/hooks/use-toast';

type EditTarget =
  { type: 'category'; name: string } | { type: 'shelf'; status: ShelfStatus; label: string };

export function FilterPills({
  filter,
  onChange,
  kind,
}: {
  filter: string;
  onChange: (value: string) => void;
  kind?: ContentKind;
}) {
  const resolvedKind = kind ?? DEFAULT_CATEGORY_KIND;
  const { manga: wholeLibrary, loading, filling } = useMangaLibrary();
  const mangaLibrary = useMemo(
    () => wholeLibrary.filter((m) => kindOf(m) === resolvedKind),
    [wholeLibrary, resolvedKind],
  );
  // No counts until the library has all arrived: 0, or a partial count, would mislead.
  const counting = (loading && wholeLibrary.length === 0) || filling;
  const { shelf } = useLibraryState();
  const settings = useAppState((s) => s.settings);
  const customCategories = useAppState((s) => categoriesForKind(s, resolvedKind));
  const categoryMembers = useAppState((s) => categoryMembersForKind(s, resolvedKind));
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<EditTarget | null>(null);
  const [editName, setEditName] = useState('');
  const [deleting, setDeleting] = useState<CategoryDeleteTarget | null>(null);
  const categoryTriggers = useRef(new Map<string, HTMLButtonElement>());
  const editFocusTarget = useRef<HTMLButtonElement | null>(null);
  const deleteFocusTarget = useRef<HTMLButtonElement | null>(null);
  const addCategoryTrigger = useRef<HTMLButtonElement | null>(null);

  const shelfOf = (m: Manga) => resolveShelf(m, shelf);

  const visibleShelves = useMemo(
    () => visibleShelvesForKind(resolvedKind, settings),
    [resolvedKind, settings],
  );
  const shelfLabels = useMemo(
    () => ['All', ...visibleShelves.map((s) => s.label)],
    [visibleShelves],
  );

  const nameProblem = categoryNameProblem(name, {
    shelves: shelfLabels,
    categories: customCategories,
    kind: resolvedKind,
  });

  const editProblem = editing
    ? editing.type === 'category'
      ? categoryNameProblem(editName, {
          shelves: shelfLabels,
          categories: customCategories,
          current: editing.name,
          kind: resolvedKind,
        })
      : categoryNameProblem(editName, {
          shelves: [
            'All',
            ...visibleShelves.filter((s) => s.value !== editing.status).map((s) => s.label),
          ],
          categories: customCategories,
          current: editing.label,
          kind: resolvedKind,
        })
    : null;

  /** `leaving`: the field lost focus, so a name that can't be used is dropped, and said so. */
  const submitCategory = (leaving = false) => {
    const trimmed = name.trim();
    if (nameProblem) {
      if (!leaving) return;
      toast({ description: `Category not added. ${nameProblem}` });
    } else if (trimmed) {
      if (kind !== undefined) actions.addCategory(trimmed, kind);
      else actions.addCategory(trimmed);
      onChange(trimmed);
    }
    setName('');
    setAdding(false);
  };

  const openEditCategory = (category: string) => {
    editFocusTarget.current = categoryTriggers.current.get(category) ?? null;
    setEditing({ type: 'category', name: category });
    setEditName(category);
  };

  const openEditShelf = (status: ShelfStatus, label: string) => {
    editFocusTarget.current = categoryTriggers.current.get(status) ?? null;
    setEditing({ type: 'shelf', status, label });
    setEditName(label);
  };

  const openDeleteCategory = (category: string) => {
    deleteFocusTarget.current = categoryTriggers.current.get(category) ?? null;
    setDeleting({ type: 'category', name: category });
  };

  const openDeleteShelf = (status: ShelfStatus, label: string) => {
    deleteFocusTarget.current = categoryTriggers.current.get(status) ?? null;
    setDeleting({ type: 'shelf', status, label });
  };

  const submitEdit = () => {
    if (!editing || editProblem) return;
    const trimmed = editName.trim();
    if (!trimmed) return;
    if (editing.type === 'category') {
      if (kind !== undefined) actions.renameCategory(editing.name, trimmed, kind);
      else actions.renameCategory(editing.name, trimmed);
      if (filter === editing.name) onChange(trimmed);
    } else {
      renameBuiltInShelf(resolvedKind, editing.status, trimmed);
    }
    setEditing(null);
  };

  const affectedIds = useMemo(() => {
    if (!deleting) return [];
    if (deleting.type === 'category') return categoryMembers[deleting.name] ?? [];
    return mangaLibrary.filter((m) => resolveShelf(m, shelf) === deleting.status).map((m) => m.id);
  }, [deleting, categoryMembers, mangaLibrary, shelf]);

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

  const activeShelf = visibleShelves.find((s) => s.value === filter);
  const activeCustomCategory = customCategories.includes(filter) ? filter : null;

  return (
    // One scrolling row on phones: wrapped, the shelves took two rows above the title.
    <div className="-mx-4 flex items-center gap-2 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 [&::-webkit-scrollbar]:hidden">
      <button
        type="button"
        onClick={() => onChange('all')}
        aria-pressed={filter === 'all'}
        className={`shrink-0 rounded-full px-3.5 pointer-coarse:min-h-9 py-1.5 text-xs font-medium transition ${
          filter === 'all'
            ? 'bg-primary text-primary-foreground shadow-glow'
            : 'border border-border/60 bg-surface/40 text-muted-foreground hover:border-border hover:text-foreground'
        }`}
      >
        All
        {!counting && mangaLibrary.length > 0 && (
          <span className="ml-1.5 tabular-nums">{mangaLibrary.length}</span>
        )}
      </button>

      {visibleShelves.map((s) => {
        const count = mangaLibrary.filter((m) => shelfOf(m) === s.value).length;
        const on = filter === s.value;
        return (
          <ContextMenu key={s.value}>
            <ContextMenuTrigger asChild>
              <button
                type="button"
                ref={(element) => {
                  if (element) categoryTriggers.current.set(s.value, element);
                  else categoryTriggers.current.delete(s.value);
                }}
                onClick={() => onChange(s.value)}
                aria-pressed={on}
                className={`shrink-0 rounded-full px-3.5 pointer-coarse:min-h-9 py-1.5 text-xs font-medium transition ${
                  on
                    ? 'bg-primary text-primary-foreground shadow-glow'
                    : 'border border-border/60 bg-surface/40 text-muted-foreground hover:border-border hover:text-foreground'
                }`}
              >
                {s.label}
                {/* An empty shelf shows no "0": a row of zeros is noise beside the one that counts. */}
                {!counting && count > 0 && <span className="ml-1.5 tabular-nums">{count}</span>}
              </button>
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem onSelect={() => openEditShelf(s.value, s.label)}>
                Edit
              </ContextMenuItem>
              <ContextMenuItem
                onSelect={() => openDeleteShelf(s.value, s.label)}
                className="text-destructive focus:text-destructive"
              >
                Delete
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        );
      })}

      {customCategories.map((c) => {
        const on = filter === c;
        const count = categoryMembers[c]?.length ?? 0;
        return (
          <ContextMenu key={c}>
            <ContextMenuTrigger asChild>
              <button
                type="button"
                ref={(element) => {
                  if (element) categoryTriggers.current.set(c, element);
                  else categoryTriggers.current.delete(c);
                }}
                onClick={() => onChange(c)}
                aria-pressed={on}
                className={`shrink-0 rounded-full px-3.5 pointer-coarse:min-h-9 py-1.5 text-xs font-medium transition ${
                  on
                    ? 'bg-primary text-primary-foreground shadow-glow'
                    : 'border border-border/60 bg-surface/40 text-muted-foreground hover:border-border hover:text-foreground'
                }`}
              >
                {c}
                {count > 0 && <span className="ml-1.5 tabular-nums">{count}</span>}
              </button>
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem onSelect={() => openEditCategory(c)}>Edit</ContextMenuItem>
              <ContextMenuItem
                onSelect={() => openDeleteCategory(c)}
                className="text-destructive focus:text-destructive"
              >
                Delete
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        );
      })}

      {adding ? (
        <div className="flex items-center rounded-full border border-primary/50 bg-surface/40 px-3 py-1.5">
          <input
            autoFocus
            // A placeholder is not an accessible name: it is not exposed as one by every
            // screen reader, and it disappears as soon as the field has a character in
            // it. This field is also focused on open, so it is the first thing announced.
            aria-label="New category name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitCategory();
              if (e.key === 'Escape') {
                setName('');
                setAdding(false);
              }
            }}
            onBlur={() => submitCategory(true)}
            maxLength={MAX_CATEGORY_NAME}
            aria-invalid={nameProblem ? true : undefined}
            aria-describedby={nameProblem ? 'new-category-problem' : undefined}
            placeholder="Category name"
            className="w-28 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
          />
          {nameProblem && (
            <span
              id="new-category-problem"
              role="alert"
              className="ml-2 text-[11px] text-destructive"
            >
              {nameProblem}
            </span>
          )}
        </div>
      ) : (
        <button
          type="button"
          ref={addCategoryTrigger}
          onClick={() => setAdding(true)}
          aria-label="Add category"
          className="flex shrink-0 items-center gap-1 rounded-full border border-dashed pointer-coarse:min-h-9 border-border/60 px-3 py-1.5 text-xs font-medium text-muted-foreground transition hover:border-border hover:text-foreground"
        >
          <Plus className="h-3.5 w-3.5" /> New category
        </button>
      )}

      {activeCustomCategory && (
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => openEditCategory(activeCustomCategory)}
          >
            Rename category
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => openDeleteCategory(activeCustomCategory)}
          >
            Delete category
          </Button>
        </div>
      )}

      {activeShelf && (
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => openEditShelf(activeShelf.value, activeShelf.label)}
          >
            Rename shelf
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => openDeleteShelf(activeShelf.value, activeShelf.label)}
          >
            Delete shelf
          </Button>
        </div>
      )}

      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent
          className="sm:max-w-sm"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const target = editFocusTarget.current;
            editFocusTarget.current = null;
            (target?.isConnected ? target : addCategoryTrigger.current)?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {editing?.type === 'shelf' ? 'Rename shelf' : 'Rename category'}
            </DialogTitle>
          </DialogHeader>
          <Input
            autoFocus
            value={editName}
            onChange={(e) => setEditName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitEdit();
            }}
            maxLength={MAX_CATEGORY_NAME}
            aria-invalid={editProblem ? true : undefined}
            aria-describedby={editProblem ? 'rename-category-problem' : undefined}
            placeholder={editing?.type === 'shelf' ? 'Shelf name' : 'Category name'}
          />
          {editProblem && (
            <p id="rename-category-problem" role="alert" className="text-xs text-destructive">
              {editProblem}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button type="button" onClick={submitEdit} disabled={!editName.trim() || !!editProblem}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <CategoryDeleteDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        kind={kind}
        target={deleting}
        affectedIds={affectedIds}
        availableShelves={availableShelvesForDelete}
        availableCategories={availableCategoriesForDelete}
        onDeleted={() => {
          if (
            (deleting?.type === 'category' && filter === deleting.name) ||
            (deleting?.type === 'shelf' && filter === deleting.status)
          ) {
            onChange('all');
          }
          setDeleting(null);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const target = deleteFocusTarget.current;
          deleteFocusTarget.current = null;
          (target?.isConnected ? target : addCategoryTrigger.current)?.focus();
        }}
      />
    </div>
  );
}
