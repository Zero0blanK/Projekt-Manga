'use client';

import {
  ApiError,
  getSourceBrowserSession,
  getSourceHealth,
  getSourceMangaPage,
  getSources,
} from '@projekt-manga/api-client';
import { getSetting } from '@/lib/app-store';
import { AUTO_OPEN_CHALLENGE_SETTING, CHALLENGE_REQUIRED } from '@/lib/source-browser';
import {
  canCheckSources,
  getSourceCheck,
  runningSourceCheck,
  startSourceCheck,
  type SourceCheckState,
} from '@/lib/source-check';

const RENEW_WITHIN_MS = 60 * 60_000;
const WAIT_FOR_CHECK_MS = 45_000;

interface Queued {
  sourceId: string;
  done: Promise<SourceCheckState | null>;
  resolve: (state: SourceCheckState | null) => void;
}

const queue: Queued[] = [];
const queued = new Map<string, Queued>();
let working = false;
let current: Queued | null = null;
let startup: Promise<void> | null = null;
let startupFound = false;

export const autoChecksEnabled = () =>
  canCheckSources() && getSetting(AUTO_OPEN_CHALLENGE_SETTING, true) !== false;

async function work(): Promise<void> {
  if (working) return;
  working = true;
  try {
    for (let next = queue.shift(); next; next = queue.shift()) {
      // Dequeue before running so new callers join the active check instead of the queue.
      queued.delete(next.sourceId);
      current = next;
      let state: SourceCheckState | null = null;
      try {
        state = await (startSourceCheck(next.sourceId, { auto: true }) ?? null);
      } catch {
        state = getSourceCheck(next.sourceId);
      }
      current = null;
      next.resolve(state);
    }
  } finally {
    working = false;
  }
}

/** Enqueues a background Cloudflare check for `sourceId`, or joins one already in flight. */
export function queueSourceCheck(sourceId: string): Promise<SourceCheckState | null> {
  const running = runningSourceCheck(sourceId);
  if (running) return current?.sourceId === sourceId ? current.done : running;
  const existing = queued.get(sourceId);
  if (existing) return existing.done;
  if (!autoChecksEnabled()) return Promise.resolve(null);
  let resolve!: Queued['resolve'];
  const done = new Promise<SourceCheckState | null>((r) => (resolve = r));
  const entry = { sourceId, done, resolve };
  queue.push(entry);
  queued.set(sourceId, entry);
  void work();
  return done;
}

function moveToFront(sourceId: string): void {
  const index = queue.findIndex((entry) => entry.sourceId === sourceId);
  if (index > 0) queue.unshift(...queue.splice(index, 1));
}

function within<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(null), ms);
    const onAbort = () => finish(null);
    function finish(value: T | null) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    }
    if (signal?.aborted) return finish(null);
    signal?.addEventListener('abort', onAbort);
    promise.then(finish, () => finish(null));
  });
}

/** Waits for an active/queued check for `sourceId` (moving it to front), or returns null. */
export function beforeCheckingSource(
  sourceId: string,
  signal?: AbortSignal,
): Promise<SourceCheckState | null> | null {
  if (startup && !startupFound) {
    return within(startup, WAIT_FOR_CHECK_MS, signal).then(() => waitForCheck(sourceId, signal));
  }
  return waitForCheck(sourceId, signal);
}

function waitForCheck(
  sourceId: string,
  signal?: AbortSignal,
): Promise<SourceCheckState | null> | null {
  const running = runningSourceCheck(sourceId);
  if (running) return within(running, WAIT_FOR_CHECK_MS, signal);
  const entry = queued.get(sourceId);
  if (!entry) return null;
  moveToFront(sourceId);
  return within(entry.done, WAIT_FOR_CHECK_MS, signal);
}

/** Runs or joins a source check mid-update and returns whether it passed. */
export async function passCheckForUpdate(sourceId: string, signal?: AbortSignal): Promise<boolean> {
  if (!autoChecksEnabled()) return false;
  const queuedCheck = queueSourceCheck(sourceId);
  moveToFront(sourceId);
  const state = await within(queuedCheck, WAIT_FOR_CHECK_MS, signal);
  return state?.status === 'passed';
}

export function clearanceRunningOut(
  cookies: readonly { name: string; expires: number | null }[],
  now = Date.now(),
): boolean {
  const clearance = cookies.filter((cookie) => cookie.name.toLowerCase() === 'cf_clearance');
  if (clearance.length === 0) return false;
  return clearance.every(
    (cookie) => cookie.expires !== null && cookie.expires * 1000 - now < RENEW_WITHIN_MS,
  );
}

/** Probes a source with a minimal catalog request to see if it returns a challenge. */
export async function asksForCheck(sourceId: string): Promise<boolean> {
  try {
    await getSourceMangaPage(sourceId, { category: 'popular', limit: 1 });
    return false;
  } catch (error) {
    return error instanceof ApiError && error.code === CHALLENGE_REQUIRED;
  }
}

/** Returns source IDs whose Cloudflare clearance is missing, expiring, or rejected. */
export async function sourcesNeedingCheck(
  probe: (sourceId: string) => Promise<boolean> = asksForCheck,
): Promise<string[]> {
  const [sources, health] = await Promise.all([getSources(), getSourceHealth().catch(() => [])]);
  const challenged = new Set(
    health
      .filter((entry) =>
        [entry.browse, entry.update].some((op) => op?.lastErrorCode === CHALLENGE_REQUIRED),
      )
      .map((entry) => entry.sourceId),
  );
  const sessions = await Promise.all(
    sources.map((source) =>
      getSourceBrowserSession(source.id).then(
        (session) => [source.id, session] as const,
        () => null,
      ),
    ),
  );
  const saved = sessions.filter(
    (entry): entry is NonNullable<typeof entry> => entry !== null && entry[1].cookies.length > 0,
  );
  const expiring = saved
    .filter(([, session]) => clearanceRunningOut(session.cookies))
    .map(([id]) => id);
  const installed = new Set(sources.map((source) => source.id));
  const engineSources = new Set(
    sources
      .filter((source) => source.provider === 'suwayomi' || source.provider === 'anime-engine')
      .map((source) => source.id),
  );
  const known = new Set([...expiring, ...[...challenged].filter((id) => installed.has(id))]);
  const turnedAway: string[] = [];
  for (const [id] of saved) {
    if (!known.has(id) && !engineSources.has(id) && (await probe(id))) turnedAway.push(id);
  }
  return [...known, ...turnedAway];
}

/** Queues startup source checks once per app session. */
export function checkSourcesOnStartup(
  report: (sourceId: string, check: Promise<SourceCheckState | null>) => void = () => undefined,
  find: () => Promise<string[]> = sourcesNeedingCheck,
): Promise<void> {
  if (!autoChecksEnabled()) return Promise.resolve();
  startup ??= find()
    .then((ids) => {
      for (const id of ids) report(id, queueSourceCheck(id));
      startupFound = true;
    })
    .catch(() => {
      startupFound = true;
    });
  return startup;
}

export function resetSourceCheckQueue(): void {
  queue.length = 0;
  queued.clear();
  working = false;
  current = null;
  startup = null;
  startupFound = false;
}
