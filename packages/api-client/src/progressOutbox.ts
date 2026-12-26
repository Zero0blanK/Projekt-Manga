import { ApiError, request } from './client.js';
import type { MangaChapterRecord } from './manga.js';

export interface PendingWrite {
  key: string;
  path: string;
  body: Record<string, unknown>;
  /** Monotonic timestamp for ordering queued writes. */
  at: number;
  /** Account id (`"anonymous"` when signed out); entries are only flushed for the matching owner. */
  owner: string;
  chapter?: {
    source: string;
    mangaSlug: string;
    sourceChapterKey: string;
    lastPageRead?: number;
    isRead?: boolean;
  };
}

export interface ProgressOutboxStore {
  read(): PendingWrite[];
  write(entries: PendingWrite[]): boolean | void;
  /** Current account id (`"anonymous"` when signed out), or null if unknown. */
  owner(): string | null;
}

let store: ProgressOutboxStore | null = null;
const listeners = new Set<() => void>();

export function setProgressOutboxStore(next: ProgressOutboxStore | null): void {
  store = next;
}

export function onProgressOutboxChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function changed() {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // A listener must never stop a write.
    }
  }
}

/** True for network/timeout errors or 502–504 gateway responses. */
export function isUnreachable(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.kind === 'network' || error.kind === 'timeout') return true;
  return error.kind === 'http' && error.status >= 502 && error.status <= 504;
}

/** True for transient/auth failures where queued progress should stay in the outbox and retry later. */
function isRetryableFlushError(error: unknown): boolean {
  if (isUnreachable(error)) return true;
  if (!(error instanceof ApiError) || error.kind !== 'http') return false;
  return (
    error.status === 401 || error.status === 408 || error.status === 429 || error.status >= 500
  );
}

export function pendingProgressWrites(): PendingWrite[] {
  return store?.read() ?? [];
}

let lastTimestamp = 0;
function nextTimestamp(): number {
  const now = Date.now();
  lastTimestamp = now > lastTimestamp ? now : lastTimestamp + 1;
  return lastTimestamp;
}

const keyLocks = new Map<string, Promise<void>>();
async function withKeyLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prior = keyLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prior.then(() => next);
  keyLocks.set(key, tail);
  await prior;
  try {
    return await work();
  } finally {
    release();
    if (keyLocks.get(key) === tail) {
      keyLocks.delete(key);
    }
  }
}

function save(entry: Omit<PendingWrite, 'owner' | 'at'>, expectedOwner: string | null): boolean {
  if (!store || expectedOwner === null) return false;
  if (store.owner() !== expectedOwner) return false;
  const owner = expectedOwner;
  const entries = store.read();
  const prior = entries.find((e) => e.key === entry.key && e.owner === owner);
  const body = { ...entry.body };
  if (prior && typeof prior.body.time_read === 'number') {
    body.time_read = (Number(body.time_read) || 0) + prior.body.time_read;
  }
  const next = entries.filter((e) => !(e.key === entry.key && e.owner === owner));
  next.push({ ...entry, body, owner, at: nextTimestamp() });
  const written = store.write(next);
  if (written === false) return false;
  changed();
  return true;
}

function superseded(key: string, owner: string | null, sentAt: number) {
  if (!store || owner === null) return;
  const entries = store.read();
  const next = entries.filter((e) => !(e.key === key && e.owner === owner && e.at <= sentAt));
  if (next.length !== entries.length) {
    store.write(next);
    changed();
  }
}

/** Sends a write or queues it if the server is unreachable, returning `queued` when deferred. */
export async function sendOrKeep<T>(
  entry: Omit<PendingWrite, 'owner' | 'at'>,
  queued: T,
): Promise<T> {
  return withKeyLock(entry.key, async () => {
    const owner = store?.owner() ?? null;
    const sentAt = nextTimestamp();
    // If a prior cumulative `time_read` write is queued for this key, fold its pending
    // seconds into this online request so superseding the queue never loses offline watch/read time.
    let body = entry.body;
    if (store && owner !== null && typeof entry.body.time_read === 'number') {
      const prior = store
        .read()
        .find((e) => e.key === entry.key && e.owner === owner && e.at <= sentAt);
      if (prior && typeof prior.body.time_read === 'number' && prior.body.time_read > 0) {
        body = { ...entry.body, time_read: entry.body.time_read + prior.body.time_read };
      }
    }
    try {
      const result = await request<T>(entry.path, { method: 'POST', body });
      superseded(entry.key, owner, sentAt);
      return result;
    } catch (error) {
      if (isUnreachable(error) && save(entry, owner)) return queued;
      throw error;
    }
  });
}

let flushing: Promise<{ sent: number; remaining: number }> | null = null;

/** Flushes queued writes for the active owner oldest-first; stops on unreachable/401, drops other 4xx. */
export function flushProgressOutbox(): Promise<{ sent: number; remaining: number }> {
  flushing ??= (async () => {
    let sent = 0;
    try {
      const owner = store?.owner() ?? null;
      if (!store || owner === null) return { sent, remaining: pendingProgressWrites().length };
      const mine = store
        .read()
        .filter((e) => e.owner === owner)
        .sort((a, b) => a.at - b.at);
      for (const entry of mine) {
        const outcome = await withKeyLock(entry.key, async () => {
          // Abort immediately if the store was unmounted or the signed-in account changed.
          if (!store || store.owner() !== owner) return 'stop' as const;
          // Re-check the live store right before sending: if a newer online write already
          // superseded or updated this key while an earlier entry was flushing, skip it so
          // stale progress can never overwrite newer server state.
          const stillCurrent = store
            .read()
            .some((e) => e.key === entry.key && e.owner === owner && e.at === entry.at);
          if (!stillCurrent) return 'skip' as const;
          try {
            await request(entry.path, { method: 'POST', body: entry.body });
            sent++;
          } catch (error) {
            if (isRetryableFlushError(error)) {
              return 'stop' as const;
            }
          }
          if (!store || store.owner() !== owner) return 'stop' as const;
          // Sent or refused (permanent 4xx): either way it leaves, unless a newer write replaced it meanwhile.
          const now = store.read();
          store.write(
            now.filter((e) => !(e.key === entry.key && e.owner === owner && e.at === entry.at)),
          );
          changed();
          return 'continue' as const;
        });
        if (outcome === 'stop') break;
      }
      return {
        sent,
        remaining: store ? store.read().filter((e) => e.owner === owner).length : 0,
      };
    } finally {
      flushing = null;
    }
  })();
  return flushing;
}

/** Overlays queued offline progress onto chapter records for display. */
export function withPendingProgress(
  records: MangaChapterRecord[],
  mangaSlug: string,
  source?: string,
): MangaChapterRecord[] {
  const owner = store?.owner() ?? null;
  if (!store || owner === null) return records;
  const pending = new Map<string, NonNullable<PendingWrite['chapter']>>();
  for (const entry of store.read().sort((a, b) => a.at - b.at)) {
    const chapter = entry.chapter;
    if (entry.owner !== owner || !chapter || chapter.mangaSlug !== mangaSlug) continue;
    if (source && chapter.source !== source) continue;
    pending.set(chapter.sourceChapterKey, { ...pending.get(chapter.sourceChapterKey), ...chapter });
  }
  if (pending.size === 0) return records;
  return records.map((record) => {
    const chapter = pending.get(record.source_chapter_key);
    if (!chapter) return record;
    return {
      ...record,
      ...(chapter.lastPageRead !== undefined ? { last_page_read: chapter.lastPageRead } : {}),
      ...(chapter.isRead !== undefined ? { is_read: chapter.isRead } : {}),
    };
  });
}
