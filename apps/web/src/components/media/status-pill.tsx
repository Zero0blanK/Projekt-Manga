import type { ContentKind } from '@projekt-manga/types';
import { KIND_META, type KnownStatus } from '@/lib/content-kinds';
import { cn } from '@/lib/utils';

const DOT_CLASSES: Record<KnownStatus, string> = {
  ONGOING: 'bg-emerald-500',
  COMPLETED: 'bg-muted-foreground',
  HIATUS: 'bg-amber-500',
  CANCELLED: 'bg-destructive',
};

/** Maps either raw enum values ('ONGOING') or UI display labels ('Ongoing') to a known status. */
export function normalizeStatus(status: string | null | undefined): KnownStatus | null {
  if (!status) return null;
  const upper = status.trim().toUpperCase().replace(/\s+/g, '_');
  // AniList says RELEASING; some sources say PUBLISHING.
  if (upper === 'ONGOING' || upper === 'AIRING' || upper === 'RELEASING' || upper === 'PUBLISHING')
    return 'ONGOING';
  if (upper === 'COMPLETED' || upper === 'FINISHED') return 'COMPLETED';
  if (upper === 'HIATUS' || upper === 'ON_HIATUS') return 'HIATUS';
  if (upper === 'CANCELLED' || upper === 'CANCELED') return 'CANCELLED';
  return null;
}

export function statusLabelFor(
  status: string | null | undefined,
  kind: ContentKind = 'manga',
): string | null {
  const key = normalizeStatus(status);
  return key ? KIND_META[kind].statusLabels[key] : null;
}

/** Dot + per-kind status label (e.g. Ongoing vs Airing, Completed vs Finished). */
export function StatusPill({
  status,
  kind = 'manga',
  className,
}: {
  status: string | null | undefined;
  kind?: ContentKind;
  className?: string;
}) {
  const key = normalizeStatus(status);
  if (!key) return null;
  const label = KIND_META[kind].statusLabels[key];
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 text-sm font-medium text-foreground',
        className,
      )}
    >
      <span aria-hidden className={cn('h-2 w-2 shrink-0 rounded-full', DOT_CLASSES[key])} />
      {label}
    </span>
  );
}
