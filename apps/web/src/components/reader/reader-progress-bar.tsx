'use client';

import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

/** Separators between pages are drawn up to this many pages; past it they'd be a blur. */
const MAX_TICKS = 60;

/**
 * The reader's footer: where you are in the chapter, and a scrubber to go anywhere in it.
 * Each page owns an equal stretch of the track, so the page under the pointer is the one
 * shown in its label and the one you land on. Dragging previews, letting go goes there;
 * the counter takes a typed page number.
 */
export function ReaderProgressBar({
  page,
  totalPages,
  onSeek,
}: {
  page: number;
  totalPages: number;
  onSeek: (page: number) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const [pointed, setPointed] = useState<{ page: number; x: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [typing, setTyping] = useState<string | null>(null);
  const total = Math.max(1, totalPages);
  const clamp = (value: number) => Math.min(total, Math.max(1, Math.round(value)));

  const pageAt = (clientX: number) => {
    const rect = track.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return null;
    const x = Math.min(rect.width, Math.max(0, clientX - rect.left));
    return { page: Math.min(total, Math.floor((x / rect.width) * total) + 1), x };
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
    setPointed(pageAt(event.clientX));
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    setDragging(false);
    const target = pageAt(event.clientX);
    if (target) onSeek(target.page);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = Math.max(1, Math.round(total / 10));
    const next =
      event.key === 'ArrowRight' || event.key === 'ArrowUp'
        ? page + 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowDown'
          ? page - 1
          : event.key === 'PageUp'
            ? page + step
            : event.key === 'PageDown'
              ? page - step
              : event.key === 'Home'
                ? 1
                : event.key === 'End'
                  ? total
                  : null;
    if (next === null) return;
    // The slider's keys: the reader's own arrow keys turn pages too.
    event.preventDefault();
    event.stopPropagation();
    onSeek(clamp(next));
  };
  const commitTyped = () => {
    const value = Number(typing);
    if (typing && Number.isFinite(value)) onSeek(clamp(value));
    setTyping(null);
  };

  // While dragging, the bar follows the pointer; otherwise it shows the page being read.
  const shown = dragging && pointed ? pointed.page : page;
  const filled = (shown / total) * 100;

  return (
    <div className="border-t border-white/10 bg-black/80 px-4 py-2 backdrop-blur-xl">
      <div className="flex items-center gap-4 text-xs text-white/60">
        {typing === null ? (
          <button
            type="button"
            onClick={() => setTyping(String(page))}
            title="Go to a page"
            aria-label={`Page ${page} of ${total}. Go to a page`}
            className="min-w-16 rounded-md px-2 py-1 text-left tabular-nums text-white/80 transition hover:bg-white/10 hover:text-white"
          >
            {page} <span className="text-white/40">/ {total}</span>
          </button>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              commitTyped();
            }}
            className="flex min-w-16 items-center gap-1 tabular-nums"
          >
            <input
              autoFocus
              type="number"
              inputMode="numeric"
              min={1}
              max={total}
              value={typing}
              aria-label={`Page, 1 to ${total}`}
              data-reader-keys-ignore
              onChange={(event) => setTyping(event.target.value)}
              onFocus={(event) => event.target.select()}
              onBlur={() => setTyping(null)}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === 'Escape') setTyping(null);
              }}
              className="w-12 rounded-md border border-white/20 bg-black/60 px-1.5 py-0.5 text-white outline-none [appearance:textfield] focus:border-primary [&::-webkit-inner-spin-button]:appearance-none"
            />
            <span className="text-white/40">/ {total}</span>
          </form>
        )}

        <div
          ref={track}
          role="slider"
          tabIndex={0}
          aria-label="Page"
          aria-valuemin={1}
          aria-valuemax={total}
          aria-valuenow={page}
          aria-valuetext={`Page ${page} of ${total}`}
          data-reader-keys-ignore
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={(event) => setPointed(pageAt(event.clientX))}
          onPointerUp={onPointerUp}
          onPointerCancel={() => setDragging(false)}
          onPointerLeave={() => !dragging && setPointed(null)}
          className="group relative flex h-7 flex-1 cursor-pointer touch-none items-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-primary/70"
        >
          <div className="relative h-1 w-full overflow-hidden rounded-full bg-white/15 transition-[height] group-hover:h-1.5">
            <div className="absolute inset-y-0 left-0 bg-primary" style={{ width: `${filled}%` }} />
            {total > 1 &&
              total <= MAX_TICKS &&
              Array.from({ length: total - 1 }, (_, i) => (
                <span
                  key={i}
                  aria-hidden
                  className="absolute inset-y-0 w-px bg-black/50"
                  style={{ left: `${((i + 1) / total) * 100}%` }}
                />
              ))}
          </div>
          <span
            aria-hidden
            className={`absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary shadow transition-opacity ${
              dragging
                ? 'opacity-100'
                : 'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100'
            }`}
            style={{ left: `${filled}%` }}
          />
          {pointed && (
            <span
              aria-hidden
              className="pointer-events-none absolute bottom-full mb-1.5 -translate-x-1/2 whitespace-nowrap rounded-md bg-black/90 px-2 py-1 text-[11px] tabular-nums text-white shadow-lg"
              style={{ left: pointed.x }}
            >
              Page {pointed.page}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
