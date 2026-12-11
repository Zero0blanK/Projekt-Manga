'use client';

import { ApiError } from '@projekt-manga/api-client';
import { toast } from '@/hooks/use-toast';
import { recordClientError } from '@/lib/client-diagnostics';

/**
 * Tells the reader something failed, once, in words they can act on.
 *
 * Swallowing a failure leaves a screen that finishes loading and simply shows nothing,
 * which reads as "you have no history" or "this title has no chapters" rather than "that
 * request failed", and gives no hint that retrying might help.
 *
 * Not every failure belongs here. The rule this codebase follows:
 *
 * - **Primary content** — the thing the screen exists to show. Report it.
 * - **Decorative or secondary data** — download badges, folder paths, cover-cache
 *   refreshes. Stay silent; the screen is still useful without them, and a toast for
 *   each would train the reader to ignore toasts.
 * - **Cancelled requests** — never. Navigating away or changing a filter aborts the
 *   in-flight request every time; that is the app working correctly.
 */

const recentlyReported = new Map<string, number>();

/** Long enough to collapse the burst from one action (several components loading the same
 * data at once), short enough that a deliberate retry still gets an answer. */
const DEDUPE_MS = 8_000;

/** True for a request the app itself cancelled — an aborted fetch is not a failure. */
export function isAborted(error: unknown): boolean {
  return error instanceof ApiError && error.kind === 'aborted';
}

/** Why it failed, in a few words: a toast is read in passing. Full pages say more
 * (lib/load-error.ts). */
function shortReason(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  if (error.kind === 'timeout') return 'It took too long.';
  if (error.kind === 'network')
    return navigator.onLine === false ? "You're offline." : "The server can't be reached.";
  if (error.status === 401) return 'Sign in again in Settings › Profile.';
  // A crash's own words mean nothing to a reader; Copy has them.
  if (error.status === 500) return 'Server error.';
  if (/^Request failed with status \d+$/.test(error.message))
    return error.status >= 500 ? 'Server error.' : null;
  // The server's own words, up to the end of the first sentence.
  return error.message.split(/(?<=[.!?])\s/)[0] || null;
}

/** A crash in the app or the server, worth copying into a bug report. A source that is down
 * (502, 503) is not. */
const isSerious = (error: unknown) => !(error instanceof ApiError) || error.status === 500;

/**
 * @param error   what was thrown; an ApiError contributes its own message
 * @param message what the reader needs to know, in the app's own words
 */
export function reportError(error: unknown, message: string): void {
  if (isAborted(error)) return;

  const detail = shortReason(error);
  const description = detail ? `${message} ${detail}` : message;

  const full = error instanceof Error ? `${message} ${error.message}` : message;
  recordClientError('reported', full);

  const now = Date.now();
  for (const [key, at] of recentlyReported) {
    if (now - at >= DEDUPE_MS) recentlyReported.delete(key);
  }
  if (recentlyReported.has(description)) return;
  recentlyReported.set(description, now);

  toast({
    variant: 'destructive',
    description,
    copyText: isSerious(error) ? full : undefined,
  });
}
