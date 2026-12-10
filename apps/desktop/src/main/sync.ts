import { halve, pushableRows, splitIntoBatches } from './sync-rows';
import type { PendingSyncPush } from './db/local-store';
import type { SyncConflictCode } from '@projekt-manga/api-client' with {
  'resolution-mode': 'import',
};
import { session as electronSession } from 'electron';
import { localStore } from './db/local-store';
import { getCachedSession, clearCachedSession } from './auth-cache';
import { SESSION_COOKIE_NAME, resolveWebUrl } from '../shared/config';
import { sessionCookieOrigins } from './session-cookie-origins';
import { requireSecureAccountTransport } from './secure-transport';

export interface DomainPushResult {
  applied: number;
  /** Row IDs rejected by the server; non-empty prevents advancing the push cursor. */
  failed: string[];
}

export interface PushCounts {
  library: DomainPushResult;
  manga_state: DomainPushResult;
  chapter_state: DomainPushResult;
  manga_category: DomainPushResult;
  history: DomainPushResult;
}

export interface PullCounts {
  library: number;
  manga_state: number;
  chapter_state: number;
  manga_category: number;
  history: number;
}

export interface SyncResult {
  pushed: PushCounts | null;
  pulled: PullCounts;
}

interface ResponseEnvelope<T> {
  success: boolean;
  message?: string;
  code?: string;
  data?: T;
}

class SyncHttpError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'SyncHttpError';
    this.status = status;
    this.code = code;
  }
}

const SYNC_RESET_REQUIRED: SyncConflictCode = 'SYNC_RESET_REQUIRED';

const isSyncResetRequired = (error: unknown): boolean =>
  error instanceof SyncHttpError &&
  error.status === 409 &&
  (error.code === SYNC_RESET_REQUIRED ||
    (error.code === undefined && error.message === 'Sync reset required after a library restore'));

async function callJson<T>(
  url: string,
  headers: Record<string, string>,
  init?: RequestInit,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { ...headers, ...init?.headers },
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000),
    redirect: 'error',
  });
  const envelope = (await res.json().catch(() => null)) as ResponseEnvelope<T> | null;
  if (!res.ok || !envelope?.success) {
    throw new SyncHttpError(
      envelope?.message || `Sync request failed with status ${res.status}`,
      res.status,
      typeof envelope?.code === 'string' ? envelope.code : undefined,
    );
  }
  return envelope.data as T;
}

const MAX_PULL_PAGES = 50;

let activeSync: {
  sessionId: string;
  controller: AbortController;
  promise: Promise<SyncResult | null>;
} | null = null;

/** Aborts any in-flight sync so concurrent windows or account switches cannot race the cursor. */
export function cancelActiveSync(): void {
  activeSync?.controller.abort();
}

export function runSync(apiBaseUrl: string): Promise<SyncResult | null> {
  const session = getCachedSession();
  if (!session) return Promise.resolve(null);
  if (activeSync?.sessionId === session.session_id) return activeSync.promise;
  cancelActiveSync();

  const controller = new AbortController();
  const promise = runSyncOnce(apiBaseUrl, false, controller.signal);
  activeSync = { sessionId: session.session_id, controller, promise };
  void promise
    .finally(() => {
      if (activeSync?.promise === promise) activeSync = null;
    })
    .catch(() => {
      // The original promise carries the rejection to each renderer caller.
    });
  return promise;
}

function addPushCounts(total: PushCounts | null, next: PushCounts): PushCounts {
  if (!total) return next;
  const sum = (a: DomainPushResult, b: DomainPushResult): DomainPushResult => ({
    applied: a.applied + b.applied,
    failed: [...a.failed, ...b.failed],
  });
  return {
    library: sum(total.library, next.library),
    manga_state: sum(total.manga_state, next.manga_state),
    chapter_state: sum(total.chapter_state, next.chapter_state),
    manga_category: sum(total.manga_category, next.manga_category),
    history: sum(total.history, next.history),
  };
}

async function runSyncOnce(
  apiBaseUrl: string,
  resetRetried = false,
  signal: AbortSignal,
): Promise<SyncResult | null> {
  const session = getCachedSession();
  if (!session) {
    return null;
  }

  requireSecureAccountTransport(apiBaseUrl);
  const headers = { Cookie: `${SESSION_COOKIE_NAME}=${session.session_id}` };
  const assertSameAccount = () => {
    if (signal?.aborted) throw new Error('Sync cancelled because the account changed');
    const current = getCachedSession();
    if (current?.user_id !== session.user_id || current.session_id !== session.session_id) {
      throw new Error('Account changed during sync; retry for the current account');
    }
  };

  try {
    assertSameAccount();
    const serverGeneration = await callJson<{ generation: number }>(
      `${apiBaseUrl}/sync/generation`,
      headers,
      undefined,
      signal,
    );
    assertSameAccount();
    if (!Number.isSafeInteger(serverGeneration.generation) || serverGeneration.generation < 0)
      throw new Error('Invalid server sync generation');
    const localGeneration = localStore.getSyncGeneration();
    if (localGeneration !== null && localGeneration > serverGeneration.generation)
      throw new Error('Server sync generation is older than this device; check server data');
    if (serverGeneration.generation > (localGeneration ?? 0)) {
      await localStore.reconcileRestoreFromServer(apiBaseUrl);
      assertSameAccount();
    } else if (localGeneration === null) {
      localStore.setSyncGeneration(serverGeneration.generation);
    }
    const pending = localStore.getPendingChanges();
    const hasPending = Object.values(pending).some((rows) => rows.length > 0);

    let pushed: PushCounts | null = null;
    if (hasPending) {
      // Captured before the request so concurrent local writes during push are picked up next time.
      const pushStartedAt = new Date().toISOString();
      const { rows, rejected } = pushableRows(pending);
      if (rejected > 0) console.warn(`[sync] Skipped ${rejected} local rows the server can't take`);

      // Halve on 400 so a single bad row doesn't block valid rows in the same batch.
      const pushBatch = async (batch: PendingSyncPush): Promise<void> => {
        try {
          const counts = await callJson<PushCounts>(
            `${apiBaseUrl}/sync/push`,
            headers,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...batch, generation: serverGeneration.generation }),
            },
            signal,
          );
          assertSameAccount();
          pushed = addPushCounts(pushed, counts);
        } catch (error) {
          if (!(error instanceof SyncHttpError) || error.status !== 400) throw error;
          const halves = halve(batch);
          if (!halves) {
            console.warn('[sync] Skipped a local row the server refused');
            return;
          }
          await pushBatch(halves[0]);
          await pushBatch(halves[1]);
        }
      };

      for (const batch of splitIntoBatches(rows)) await pushBatch(batch);
      if (
        Object.values((pushed ?? {}) as Partial<PushCounts>).every(
          (domain) => domain.failed.length === 0,
        )
      ) {
        localStore.setSyncCursor({ last_pushed_at: pushStartedAt });
      } else {
        // Skip pull when rows failed so the server's older copy doesn't overwrite them.
        return {
          pushed,
          pulled: { library: 0, manga_state: 0, chapter_state: 0, manga_category: 0, history: 0 },
        };
      }
    }

    const totals: PullCounts = {
      library: 0,
      manga_state: 0,
      chapter_state: 0,
      manga_category: 0,
      history: 0,
    };

    for (let page = 0; page < MAX_PULL_PAGES; page++) {
      const pullCursor = localStore.getSyncCursor().last_pulled_at;
      const pullUrl = pullCursor
        ? `${apiBaseUrl}/sync/pull?since=${encodeURIComponent(pullCursor)}`
        : `${apiBaseUrl}/sync/pull`;
      const pulled = await callJson<{
        server_time: string;
        next_since?: string;
        has_more?: boolean;
        library: unknown[];
        manga_state: unknown[];
        chapter_state: unknown[];
        manga_category: unknown[];
        history: unknown[];
        categories: unknown[];
      }>(pullUrl, headers, undefined, signal);
      assertSameAccount();

      const { minSkippedUpdatedAt } = localStore.applyPulledChanges(
        pulled as unknown as Parameters<typeof localStore.applyPulledChanges>[0],
      );

      totals.library += pulled.library.length;
      totals.manga_state += pulled.manga_state.length;
      totals.chapter_state += pulled.chapter_state.length;
      totals.manga_category += pulled.manga_category.length;
      totals.history += pulled.history.length;

      // Don't advance past skipped rows (missing local catalog) so future delta pulls still see them.
      const serverCursor = pulled.next_since ?? pulled.server_time;
      const { nextCursor, clamped } = clampPullCursor(
        serverCursor,
        minSkippedUpdatedAt,
        pullCursor,
      );
      localStore.setSyncCursor({ last_pulled_at: nextCursor });

      if (!pulled.has_more || clamped) {
        break;
      }
    }

    return { pushed, pulled: totals };
  } catch (error) {
    if (isSyncResetRequired(error) && !resetRetried) {
      assertSameAccount();
      await localStore.reconcileRestoreFromServer(apiBaseUrl);
      return runSyncOnce(apiBaseUrl, true, signal);
    }
    if (
      error instanceof SyncHttpError &&
      error.status === 401 &&
      getCachedSession()?.session_id === session.session_id
    ) {
      // Clear revoked/expired cached session and its cookie so future syncs don't loop on 401.
      cancelActiveSync();
      clearCachedSession();
      for (const origin of sessionCookieOrigins(apiBaseUrl, resolveWebUrl())) {
        await electronSession.defaultSession.cookies.remove(origin, SESSION_COOKIE_NAME);
      }
    }
    throw error;
  }
}

/** Clamps an ISO or composite `v1.<base64url>` pull cursor so it never passes skipped rows. */
export function clampPullCursor(
  serverCursor: string,
  minSkippedUpdatedAt: string | null | undefined,
  previousCursor?: string | null,
): { nextCursor: string; clamped: boolean } {
  if (!minSkippedUpdatedAt) {
    return { nextCursor: serverCursor, clamped: false };
  }
  const parsedSkipped = Date.parse(minSkippedUpdatedAt);
  if (!Number.isFinite(parsedSkipped)) {
    return { nextCursor: serverCursor, clamped: false };
  }
  const skippedIso = new Date(parsedSkipped).toISOString();

  if (!serverCursor.startsWith('v1.')) {
    const parsedServer = Date.parse(serverCursor);
    if (Number.isFinite(parsedServer) && parsedSkipped < parsedServer) {
      return { nextCursor: skippedIso, clamped: true };
    }
    return { nextCursor: serverCursor, clamped: false };
  }

  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(serverCursor.slice(3), 'base64url').toString('utf8'),
    );
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw new Error('Invalid composite cursor');
    }
    const entries = Object.entries(decoded as Record<string, unknown>);
    let clamped = false;
    const nextPositions: Record<string, { at: string; id: string }> = {};
    for (const [domain, value] of entries) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Invalid cursor domain entry');
      }
      const { at, id } = value as Record<string, unknown>;
      if (typeof at !== 'string' || typeof id !== 'string') {
        throw new Error('Invalid cursor domain fields');
      }
      const parsedAt = Date.parse(at);
      if (!Number.isFinite(parsedAt)) {
        throw new Error('Invalid cursor domain timestamp');
      }
      if (parsedAt > parsedSkipped || (parsedAt === parsedSkipped && id !== '')) {
        nextPositions[domain] = { at: skippedIso, id: '' };
        clamped = true;
      } else {
        nextPositions[domain] = { at, id };
      }
    }
    if (!clamped) {
      return { nextCursor: serverCursor, clamped: false };
    }
    return {
      nextCursor: `v1.${Buffer.from(JSON.stringify(nextPositions)).toString('base64url')}`,
      clamped: true,
    };
  } catch {
    // Unknown or malformed composite cursor: retain the previous cursor rather than
    // replacing it with a bare ISO string that could jump earlier domains forward.
    return { nextCursor: previousCursor || serverCursor, clamped: true };
  }
}
