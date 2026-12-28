'use client';

import { useMemo, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import {
  CONTENT_KIND_VALUES,
  installedExtensionsByKey,
  type ContentKind,
} from '@projekt-manga/types';
import { KIND_META } from '@/lib/content-kinds';
import { useSources } from '@/lib/library-store';
import { useInstalledExtensions } from '@/lib/extensions-store';
import { toDisplaySource } from '@/lib/manga-data';
import { isAdultSource, useContentPrivacy } from '@/components/discover/content-privacy';
import { selectGlobalSearchSources, useGlobalSearchSources } from '@/lib/global-search-sources';
import { SourceOrderList } from '@/components/settings/source-order-list';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

type SourceOption = { id: string; name: string; lang: string };

/**
 * Dialog for picking which installed sources participate in global cross-source search
 * and dragging/ranking their order.
 */
export function GlobalSearchSourcesDialog({
  open,
  onOpenChange,
  kind,
  sources,
  value,
  onChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  kind: ContentKind;
  sources: SourceOption[];
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  const kindLabel = KIND_META[kind].label.toLowerCase();
  const visibleIds = useMemo(() => new Set(sources.map((source) => source.id)), [sources]);
  const validSelected = useMemo(
    () => value.filter((id, idx) => visibleIds.has(id) && value.indexOf(id) === idx),
    [value, visibleIds],
  );
  const allIncluded = validSelected.length === sources.length && sources.length > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] max-w-lg flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>Global search sources ({KIND_META[kind].label})</DialogTitle>
          <DialogDescription>
            Choose which {kindLabel} sources to include when searching across all sources, and drag
            (or press arrow keys) to rank them. Leave empty to search every installed source.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {validSelected.length > 0
              ? `Searching ${validSelected.length} of ${sources.length} sources in ranked order`
              : `Searching all ${sources.length} installed sources`}
          </span>
          <div className="flex items-center gap-1.5">
            {sources.length > 0 && !allIncluded && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                onClick={() => {
                  const rest = sources
                    .map((source) => source.id)
                    .filter((id) => !validSelected.includes(id));
                  onChange([...validSelected, ...rest]);
                }}
              >
                Add all ({sources.length})
              </Button>
            )}
            {value.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2.5 text-xs"
                onClick={() => onChange([])}
              >
                Reset to all
              </Button>
            )}
          </div>
        </div>

        <div className="-mx-3 min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-1.5">
          {sources.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              No {kindLabel} sources are installed yet.
            </p>
          ) : (
            <SourceOrderList
              sources={sources}
              value={validSelected}
              onChange={onChange}
              label={`Global search ${kindLabel} sources`}
            />
          )}
        </div>

        <DialogFooter>
          <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function GlobalSearchKindControl({ kind }: { kind: ContentKind }) {
  const [open, setOpen] = useState(false);
  const { sources: apiSources } = useSources(kind);
  const { installed } = useInstalledExtensions();
  const [privacy] = useContentPrivacy();
  const installedByKey = useMemo(() => installedExtensionsByKey(installed), [installed]);
  const visible = useMemo(
    () =>
      apiSources
        .map(toDisplaySource)
        .filter(
          (source) =>
            !privacy.hideAdult ||
            !isAdultSource(installedByKey.get(source.id)?.content_rating, source.isNSFW),
        )
        .sort((a, b) => a.name.localeCompare(b.name)),
    [apiSources, privacy.hideAdult, installedByKey],
  );
  const [selectedIds, setSelectedIds] = useGlobalSearchSources(kind);
  const { sources: activeSources, isCustom } = useMemo(
    () => selectGlobalSearchSources(visible, selectedIds),
    [visible, selectedIds],
  );

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-8 gap-1.5 text-xs"
        onClick={() => setOpen(true)}
      >
        <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden />
        {KIND_META[kind].label}:{' '}
        {isCustom ? `${activeSources.length}/${visible.length} ranked` : `All (${visible.length})`}
      </Button>
      <GlobalSearchSourcesDialog
        open={open}
        onOpenChange={setOpen}
        kind={kind}
        sources={visible}
        value={selectedIds}
        onChange={setSelectedIds}
      />
    </>
  );
}

/** Settings control for choosing & ranking global search sources per media kind. */
export function GlobalSearchSourcesSetting() {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {CONTENT_KIND_VALUES.map((kind) => (
        <GlobalSearchKindControl key={kind} kind={kind} />
      ))}
    </div>
  );
}
