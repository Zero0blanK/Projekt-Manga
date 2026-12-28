'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import { sourceIconUrl } from '@/lib/source-url';
import { engineErrorText, type useSuwayomiExtensions } from '@/lib/engine-extensions';
import { ExtensionAvatar } from '@/components/media';

/**
 * The pieces Discover › Extensions draws the extension engine's rows with. Its data and
 * actions are in lib/engine-extensions.ts.
 */

export function ExtensionIcon({ url, name = '' }: { url: string | null; name?: string }) {
  return <ExtensionAvatar name={name || '?'} iconUrl={sourceIconUrl(url)} />;
}

/** Rows added at a time: the engine can list well over a thousand extensions. */
export const INITIAL_EXTENSION_BATCH = 30;
export const EXTENSION_BATCH_STEP = 30;
const ROW_STEP = EXTENSION_BATCH_STEP;

export interface ExtensionLanguageBucket<T> {
  languageKey: string;
  languageLabel: string;
  items: T[];
}

export interface ExtensionSectionGroup<T> {
  label: string;
  Icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;
  totalCount: number;
  languages: ExtensionLanguageBucket<T>[];
  /** Optional tone for the section header icon (e.g. destructive for Needs attention). */
  iconClassName?: string;
  /** Optional right-aligned header control (e.g. Update all button). */
  headerAction?: ReactNode;
}

/**
 * Renders grouped extension sections (Updates / Installed / Available → language groups → cards)
 * under a single global visible budget so large catalogs don't mount hundreds of cards and icon
 * requests at once. Automatically appends more items via IntersectionObserver as the reader
 * scrolls, with a fallback button for keyboard users and environments without IntersectionObserver.
 */
export function InfiniteGroupedExtensions<T>({
  sections,
  resetKey,
  cardGridClassName,
  renderItem,
  initialBatch = INITIAL_EXTENSION_BATCH,
  batchStep = EXTENSION_BATCH_STEP,
}: {
  sections: ExtensionSectionGroup<T>[];
  resetKey: string;
  cardGridClassName: string;
  renderItem: (item: T) => ReactNode;
  initialBatch?: number;
  batchStep?: number;
}) {
  const totalItems = useMemo(
    () => sections.reduce((sum, section) => sum + section.totalCount, 0),
    [sections],
  );
  const [paging, setPaging] = useState(() => ({ resetKey, visibleCount: initialBatch }));
  const visibleCount = paging.resetKey === resetKey ? paging.visibleCount : initialBatch;

  const loadMore = useCallback(() => {
    setPaging((current) => {
      const base = current.resetKey === resetKey ? current.visibleCount : initialBatch;
      return { resetKey, visibleCount: Math.min(totalItems, base + batchStep) };
    });
  }, [resetKey, initialBatch, batchStep, totalItems]);

  const { visibleSections, shownCount } = useMemo(() => {
    let remaining = visibleCount;
    let shown = 0;
    const sliced: ExtensionSectionGroup<T>[] = [];
    for (const section of sections) {
      if (remaining <= 0) break;
      const slicedLanguages: ExtensionLanguageBucket<T>[] = [];
      for (const bucket of section.languages) {
        if (remaining <= 0) break;
        if (bucket.items.length === 0) continue;
        const take = bucket.items.slice(0, remaining);
        slicedLanguages.push({ ...bucket, items: take });
        remaining -= take.length;
        shown += take.length;
      }
      if (slicedLanguages.length > 0) {
        sliced.push({ ...section, languages: slicedLanguages });
      }
    }
    return { visibleSections: sliced, shownCount: shown };
  }, [sections, visibleCount]);

  const hasMore = shownCount < totalItems;
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = sentinelRef.current;
    if (!hasMore || !element) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loadMore();
        }
      },
      { rootMargin: '600px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasMore, shownCount, loadMore]);

  if (visibleSections.length === 0) return null;

  const remainingCount = totalItems - shownCount;

  return (
    <div className="space-y-6">
      {visibleSections.map((section) => (
        <section
          key={section.label}
          aria-label={`${section.label} extensions`}
          className="space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-base font-semibold text-foreground">
              <section.Icon
                aria-hidden="true"
                className={section.iconClassName ?? 'size-4 text-primary'}
              />
              {section.label}
              <span className="text-xs font-normal text-muted-foreground">
                {section.totalCount}
              </span>
            </h3>
            {section.headerAction}
          </div>
          {section.languages.map((bucket) => (
            <section
              key={bucket.languageKey}
              aria-label={`${bucket.languageLabel} sources`}
              className="space-y-3"
            >
              <h4 className="text-sm font-semibold text-foreground">{bucket.languageLabel}</h4>
              <ul className={cardGridClassName}>{bucket.items.map(renderItem)}</ul>
            </section>
          ))}
        </section>
      ))}
      {hasMore && (
        <div
          ref={sentinelRef}
          className="flex flex-col items-center justify-center gap-2.5 pt-2 text-center"
        >
          <p className="text-xs text-muted-foreground">
            Showing {shownCount} of {totalItems}
          </p>
          <button
            type="button"
            onClick={loadMore}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border/60 bg-surface/40 px-4 py-1.5 text-xs font-medium text-foreground transition hover:border-primary/50 hover:text-primary"
          >
            Load more ({remainingCount} remaining)
          </button>
        </div>
      )}
    </div>
  );
}

/** Renders the first rows of a long list and adds more as the end nears the screen. */
export function GrowingList<T>({
  rows,
  render,
  className,
}: {
  rows: T[];
  render: (row: T) => ReactNode;
  className?: string;
}) {
  const [shown, setShown] = useState(ROW_STEP);
  const end = useRef<HTMLLIElement>(null);
  const more = shown < rows.length;
  useEffect(() => {
    const element = end.current;
    if (!more || !element) return;
    if (typeof IntersectionObserver === 'undefined') {
      setShown(rows.length);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setShown((current) => current + ROW_STEP);
        }
      },
      { rootMargin: '600px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [more, rows.length, shown]);
  return (
    <ul className={className}>
      {rows.slice(0, shown).map(render)}
      {more && (
        <li ref={end} className="col-span-full px-5 py-3 text-xs text-muted-foreground">
          {rows.length - shown} more…
        </li>
      )}
    </ul>
  );
}

/**
 * What the list says about the engine when it has nothing to list: still loading, not
 * reachable (with the way to start the built-in one), or no repository added yet.
 */
export function EngineStatusNotice({
  builtIn,
  list,
}: {
  builtIn: boolean;
  list: ReturnType<typeof useSuwayomiExtensions>['list'];
}) {
  if (list.isPending) {
    return <p className="text-sm text-muted-foreground">Loading the engine&apos;s extensions…</p>;
  }
  if (list.isError) {
    return (
      <div role="alert" className="space-y-1 text-sm">
        <p className="text-destructive">
          {engineErrorText(
            list.error,
            builtIn
              ? "Couldn't reach the extension engine."
              : "Couldn't reach the Suwayomi server.",
          )}
        </p>
        {builtIn && (
          <a href="/settings#extensions" className="text-xs text-primary hover:underline">
            Download or start it in Settings › Extensions › Extension engine
          </a>
        )}
      </div>
    );
  }
  if (!list.data?.length) {
    return (
      <p className="text-sm text-muted-foreground">
        {builtIn
          ? 'No engine extensions yet. Add an extension repository in Settings › Extensions › Extension engine, then refresh.'
          : 'No engine extensions yet. Add an extension repository on your Suwayomi server, then refresh.'}
      </p>
    );
  }
  return null;
}
