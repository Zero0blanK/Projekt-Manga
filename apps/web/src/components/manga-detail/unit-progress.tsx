import type { KindMeta } from '@/lib/content-kinds';

/** How far through a title the reader is, beside the chapter or episode count. Hidden until
 * something is read, so a fresh title isn't told it is at 0%. */
export function UnitProgress({
  done,
  total,
  meta,
}: {
  done: number;
  total: number;
  meta: KindMeta;
}) {
  if (done <= 0 || total <= 0) return null;
  const percent = Math.min(100, Math.round((done / total) * 100));
  return (
    <span className="flex items-center gap-2 text-xs text-muted-foreground">
      <span className="tabular-nums">
        {meta.pastVerb} {done} / {total}
      </span>
      <span
        role="progressbar"
        aria-label={`${meta.pastVerb} ${done} of ${total} ${meta.units.toLowerCase()}`}
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        className="h-1 w-16 overflow-hidden rounded-full bg-primary/15"
      >
        <span className="block h-full bg-primary" style={{ width: `${percent}%` }} />
      </span>
    </span>
  );
}
