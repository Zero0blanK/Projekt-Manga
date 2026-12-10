'use client';

import { useCallback, useRef } from 'react';
import type { BulkMarkResult } from '@projekt-manga/api-client';
import { toast } from '@/hooks/use-toast';
import { toastWithUndo } from '@/lib/undo-toast';

/** Adapter connecting optimistic single/bulk chapter read-marking to a chapter list. */
export interface ChapterMarkingAdapter<Row> {
  begin: () => (() => boolean) | null;
  rows: () => readonly Row[];
  id: (row: Row) => string;
  sourceKey: (row: Row) => string;
  chapterNumber: (row: Row) => number;
  isRead: (row: Row) => boolean;
  setRead: (changes: ReadonlyMap<string, boolean>) => void;
  mark: (row: Row, read: boolean) => Promise<unknown>;
  markMany: (rows: Row[], read: boolean) => Promise<BulkMarkResult | void>;
  onMarked?: (row: Row, read: boolean, still: () => boolean) => void;
  onManyMarked?: () => void;
  undoMany: (rows: Row[], read: boolean, still: () => boolean) => Promise<void>;
  labels?: {
    unit: string;
    units: string;
    pastVerb: string;
    unreadLabel: string;
  };
}

/** Optimistic single and bulk chapter read-marking with per-chapter version ownership. */
export function useChapterMarking<Row>(adapter: ChapterMarkingAdapter<Row>) {
  // Read latest adapter on invocation rather than capturing a stale render closure.
  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;

  // Per-chapter version prevents an older failed request from reverting a newer mark.
  const nextVersion = useRef(0);
  const latest = useRef(new Map<string, number>());
  const claim = (ids: string[]): Map<string, number> => {
    const versions = new Map<string, number>();
    for (const id of ids) {
      const version = ++nextVersion.current;
      versions.set(id, version);
      latest.current.set(id, version);
    }
    return versions;
  };
  const owned = (versions: Map<string, number>): string[] =>
    [...versions].filter(([id, version]) => latest.current.get(id) === version).map(([id]) => id);
  const release = (versions: Map<string, number>) => {
    for (const id of owned(versions)) latest.current.delete(id);
  };

  const reset = useCallback(() => latest.current.clear(), []);

  const toggleRead = (row: Row): Promise<boolean> | undefined => {
    const a = adapterRef.current;
    const still = a.begin();
    if (!still) return undefined;
    const id = a.id(row);
    const wasRead = a.isRead(row);
    const versions = claim([id]);
    a.setRead(new Map([[id, !wasRead]]));

    let saved = false;
    return a
      .mark(row, !wasRead)
      .then(() => {
        saved = still();
        a.onMarked?.(row, !wasRead, still);
      })
      .catch(() => {
        if (!still()) return;
        if (owned(versions).length > 0) a.setRead(new Map([[id, wasRead]]));
        const unit = a.labels?.unit ?? 'chapter';
        toast({ description: `Couldn't update ${unit} — try again` });
      })
      .finally(() => {
        if (still()) release(versions);
      })
      .then(() => saved);
  };

  const markPrevious = (row: Row, read: boolean, direction: 'older' | 'newer' = 'older'): void => {
    const a = adapterRef.current;
    const still = a.begin();
    if (!still) return;
    const from = a.chapterNumber(row);
    const targets = a
      .rows()
      .filter(
        (other) =>
          (direction === 'older'
            ? a.chapterNumber(other) <= from
            : a.chapterNumber(other) >= from) && a.isRead(other) !== read,
      );
    const unit = a.labels?.unit ?? 'chapter';
    const units = a.labels?.units ?? 'chapters';
    const pastVerb = a.labels?.pastVerb ?? 'read';
    const unreadLabel = a.labels?.unreadLabel ?? 'unread';
    if (targets.length === 0) {
      toast({
        description: `Everything ${direction === 'older' ? 'up to' : 'from'} here is already ${
          read ? pastVerb : unreadLabel
        }`,
      });
      return;
    }

    const versions = claim(targets.map(a.id));
    a.setRead(new Map(targets.map((target) => [a.id(target), read])));
    const putBack = (ids: string[]) => {
      if (ids.length > 0) a.setRead(new Map(ids.map((id) => [id, !read])));
    };

    void a
      .markMany(targets, read)
      .then((result) => {
        if (!still()) return;
        a.onManyMarked?.();
        const failedKeys = new Set(result?.failed_source_chapter_keys ?? []);
        if (failedKeys.size > 0) {
          const failedIds = new Set(
            targets.filter((target) => failedKeys.has(a.sourceKey(target))).map(a.id),
          );
          putBack(owned(versions).filter((id) => failedIds.has(id)));
          toast({
            description: `Updated ${result?.count ?? targets.length - failedKeys.size} ${units}; ${failedKeys.size} failed`,
          });
          return;
        }
        toastWithUndo(
          `Marked ${targets.length} ${targets.length === 1 ? unit : units} as ${
            read ? pastVerb : unreadLabel
          }`,
          () => a.undoMany(targets, read, still),
        );
      })
      .catch(() => {
        if (!still()) return;
        putBack(owned(versions));
        toast({ description: `Couldn't mark previous ${units} — try again` });
      })
      .finally(() => {
        if (still()) release(versions);
      });
  };

  return { toggleRead, markPrevious, reset };
}
