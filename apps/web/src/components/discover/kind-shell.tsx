'use client';

import type { ReactNode } from 'react';
import { Compass, Puzzle } from 'lucide-react';
import { CONTENT_KIND_VALUES, isContentKind, type ContentKind } from '@projekt-manga/types';
import { KIND_META } from '@/lib/content-kinds';
import { PAGE_FRAME, PageHeader } from '@/components/page-shell';
import { SegmentedTabs, type SegmentedTabOption } from '@/components/media';

export type DiscoverView = 'browse' | 'extensions';

export const DISCOVER_KIND_STORAGE_KEY = 'discover-kind';
export const DISCOVER_KIND_EVENT = 'projekt-manga:discover-kind';

/** Reads the last-used Discover kind from localStorage, falling back to manga. */
export function readRememberedDiscoverKind(): ContentKind {
  if (typeof window === 'undefined') return 'manga';
  try {
    const stored = window.localStorage.getItem(DISCOVER_KIND_STORAGE_KEY);
    return isContentKind(stored) ? stored : 'manga';
  } catch {
    return 'manga';
  }
}

export function rememberDiscoverKind(kind: ContentKind): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DISCOVER_KIND_STORAGE_KEY, kind);
  } catch {
    // Storage may be unavailable in private browsing.
  }
  window.dispatchEvent(new CustomEvent<ContentKind>(DISCOVER_KIND_EVENT, { detail: kind }));
}

/**
 * Shared shell for Discover across all media kinds:
 * 1. Kind switch (`Manga · Anime · ...`)
 * 2. Section switch (`Browse · Extensions`)
 */
export function DiscoverKindShell({
  kind,
  onKindChange,
  view,
  onViewChange,
  sourceCount,
  headerAction,
  description,
  children,
}: {
  kind: ContentKind;
  onKindChange: (next: ContentKind) => void;
  view: DiscoverView;
  onViewChange: (next: DiscoverView) => void;
  sourceCount?: number;
  headerAction?: ReactNode;
  description?: ReactNode;
  children: ReactNode;
}) {
  const kindOptions: SegmentedTabOption<ContentKind>[] = CONTENT_KIND_VALUES.map((value) => ({
    value,
    label: KIND_META[value].label,
    icon: KIND_META[value].icon,
  }));

  const viewOptions: SegmentedTabOption<DiscoverView>[] = [
    {
      value: 'browse',
      label: 'Browse',
      icon: Compass,
      count: sourceCount && sourceCount > 0 ? sourceCount : undefined,
    },
    {
      value: 'extensions',
      label: 'Extensions',
      icon: Puzzle,
    },
  ];

  return (
    <div className={PAGE_FRAME}>
      <PageHeader
        title={`Discover ${KIND_META[kind].label}`}
        description={description}
        actions={headerAction}
      >
        <div className="flex flex-wrap items-center gap-3">
          <SegmentedTabs
            label="Media kind"
            options={kindOptions}
            value={kind}
            onChange={onKindChange}
          />
          <SegmentedTabs
            label={`${KIND_META[kind].label} discover view`}
            options={viewOptions}
            value={view}
            onChange={onViewChange}
          />
        </div>
      </PageHeader>
      <div className="mt-6">{children}</div>
    </div>
  );
}
