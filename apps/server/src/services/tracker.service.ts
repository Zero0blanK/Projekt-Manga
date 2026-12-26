import crypto from 'crypto';
import {
  isContentKind,
  isTrackerService,
  type ContentKind,
  type ShelfStatus,
  type TrackerEntry,
  type TrackerService as TrackerServiceEnum,
} from '@projekt-manga/types';
import trackerAccountRepository from '../repositories/trackerAccount.repository.js';
import trackerLinkRepository from '../repositories/trackerLink.repository.js';
import chapterRepository from '../repositories/chapter.repository.js';
import mangaRepository from '../repositories/manga.repository.js';
import userChapterStateRepository from '../repositories/userChapterState.repository.js';
import userMangaStateRepository from '../repositories/userMangaState.repository.js';
import { getTrackerAdapter, listTrackerAvailability } from './trackers/index.js';
import type {
  TrackerAdapter,
  TrackerCredentials,
  TrackerProgress,
  TrackerTokens,
} from './trackers/index.js';
import { withLatestChapters } from './trackers/latestChapter.js';
import { encryptToken, decryptToken } from '../utils/tokenCrypto.js';
import {
  NotFoundError,
  RateLimitedError,
  ServiceUnavailableError,
  UnauthorizedError,
  ValidationError,
} from '../utils/customErrors.js';

// Single-server in-memory OAuth CSRF state + PKCE code_verifier (10 min TTL, single-use).
const PENDING_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 1000;
const MAX_PENDING_STATES_PER_USER = 20;
const TOKEN_EXPIRY_BUFFER_MS = 60_000;
const pendingStates = new Map<
  string,
  { user_id: string; tracker: TrackerServiceEnum; code_verifier: string; expires_at: number }
>();

function sweepExpiredStates() {
  const now = Date.now();
  for (const [state, entry] of pendingStates) {
    if (entry.expires_at < now) pendingStates.delete(state);
  }
}

function issueState(
  user_id: string,
  tracker: TrackerServiceEnum,
): { state: string; code_verifier: string } {
  sweepExpiredStates();
  // Cap pending states per user first so one user cannot evict other users' OAuth states.
  const userStates: string[] = [];
  for (const [key, entry] of pendingStates) {
    if (entry.user_id === user_id) userStates.push(key);
  }
  while (userStates.length >= MAX_PENDING_STATES_PER_USER) {
    const oldestUserState = userStates.shift();
    if (oldestUserState) pendingStates.delete(oldestUserState);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldestKey = pendingStates.keys().next().value;
    if (oldestKey === undefined) break;
    pendingStates.delete(oldestKey);
  }
  const state = crypto.randomBytes(24).toString('base64url');
  const code_verifier = crypto.randomBytes(48).toString('base64url'); // 64 chars, within PKCE's 43-128 range
  pendingStates.set(state, {
    user_id,
    tracker,
    code_verifier,
    expires_at: Date.now() + PENDING_STATE_TTL_MS,
  });
  return { state, code_verifier };
}

function consumeState(state: string, user_id: string, tracker: TrackerServiceEnum): string | null {
  const entry = pendingStates.get(state);
  if (!entry) return null;
  if (entry.expires_at < Date.now()) {
    pendingStates.delete(state);
    return null;
  }
  if (entry.user_id !== user_id || entry.tracker !== tracker) {
    return null;
  }
  pendingStates.delete(state);
  return entry.code_verifier;
}

const disconnectGenerations = new Map<string, number>();
const disconnectKey = (user_id: string, tracker: TrackerServiceEnum) => `${user_id}:${tracker}`;

function getConfiguredAdapter(tracker: TrackerServiceEnum): TrackerAdapter {
  const adapter = getTrackerAdapter(tracker);
  if (!adapter.isConfigured()) {
    throw new ServiceUnavailableError(`${adapter.label} isn't set up on this server`);
  }
  return adapter;
}

const getAuthUrl = (user_id: string, tracker: TrackerServiceEnum): string => {
  const adapter = getConfiguredAdapter(tracker);
  if (!adapter.getAuthUrl) {
    throw new ValidationError(`${adapter.label} connects with credentials, not a redirect`);
  }
  const { state, code_verifier } = issueState(user_id, tracker);
  return adapter.getAuthUrl(state, code_verifier);
};

function saveAccount(user_id: string, tracker: TrackerServiceEnum, tokens: TrackerTokens) {
  return trackerAccountRepository.upsert(user_id, tracker, {
    access_token: encryptToken(tokens.access_token),
    refresh_token: tokens.refresh_token ? encryptToken(tokens.refresh_token) : null,
    expires_at: tokens.expires_at,
    tracker_user_id: tokens.tracker_user_id,
    tracker_username: tokens.tracker_username,
  });
}

/** Connects a password/api_key tracker, encrypting the returned token without storing raw credentials. */
const connectWithCredentials = async (
  user_id: string,
  tracker: TrackerServiceEnum,
  credentials: TrackerCredentials,
) => {
  const adapter = getConfiguredAdapter(tracker);
  if (!adapter.connectWithCredentials) {
    throw new ValidationError(`${adapter.label} connects through its own sign-in page`);
  }
  const tokens = await adapter.connectWithCredentials(credentials);
  const account = await saveAccount(user_id, tracker, tokens);
  return {
    tracker: account.tracker,
    tracker_username: account.tracker_username,
    connected_at: account.created_at,
  };
};

const getAvailableTrackers = () => listTrackerAvailability();

const handleCallback = async (
  user_id: string,
  tracker: TrackerServiceEnum,
  code: string,
  state: string,
) => {
  const code_verifier = consumeState(state, user_id, tracker);
  if (code_verifier === null) {
    throw new UnauthorizedError('Invalid or expired OAuth state');
  }
  const adapter = getConfiguredAdapter(tracker);
  if (!adapter.exchangeCode) {
    throw new ValidationError(`${adapter.label} connects with credentials, not a redirect`);
  }
  const genBefore = disconnectGenerations.get(disconnectKey(user_id, tracker)) ?? 0;
  const tokens = await adapter.exchangeCode(code, code_verifier);
  if ((disconnectGenerations.get(disconnectKey(user_id, tracker)) ?? 0) !== genBefore) {
    throw new UnauthorizedError('Tracker was disconnected while signing in');
  }

  return await saveAccount(user_id, tracker, tokens);
};

const getConnectedTrackers = async (user_id: string) => {
  const accounts = await trackerAccountRepository.getAllForUser(user_id);
  // Strip encrypted tokens before returning accounts.
  return accounts.map((a) => ({
    tracker: a.tracker,
    tracker_username: a.tracker_username,
    connected_at: a.created_at,
  }));
};

const disconnect = async (user_id: string, tracker: TrackerServiceEnum) => {
  const key = disconnectKey(user_id, tracker);
  disconnectGenerations.set(key, (disconnectGenerations.get(key) ?? 0) + 1);
  await trackerAccountRepository.deleteByUserAndTracker(user_id, tracker);
  await trackerLinkRepository.deleteAllForUserAndTracker(user_id, tracker);
};

type TrackerAccountRow = Awaited<ReturnType<typeof trackerAccountRepository.getByUserAndTracker>>;

// Deduplicate concurrent token refreshes (MyAnimeList rotates refresh tokens on use).
const inFlightRefreshes = new Map<string, Promise<string>>();

async function getValidAccessToken(
  user_id: string,
  tracker: TrackerServiceEnum,
  account: NonNullable<TrackerAccountRow>,
): Promise<string> {
  const adapter = getTrackerAdapter(tracker);
  const needsRefresh = (row: NonNullable<TrackerAccountRow>) =>
    row.expires_at != null && row.expires_at.getTime() <= Date.now() + TOKEN_EXPIRY_BUFFER_MS;
  if (!needsRefresh(account)) {
    return decryptToken(account.access_token);
  }

  if (!adapter.refreshTokens || !account.refresh_token) {
    throw new UnauthorizedError(
      `Your ${tracker} connection has expired — reconnect it in Settings.`,
    );
  }

  const key = `${user_id}:${tracker}`;
  const inFlight = inFlightRefreshes.get(key);
  if (inFlight) {
    return inFlight;
  }

  const refreshPromise = (async () => {
    // Re-read the row inside the deduplicated lock so a stale caller never re-submits an
    // already-rotated refresh token or resurrects an account disconnected mid-flight.
    const fresh = await trackerAccountRepository.getByUserAndTracker(user_id, tracker);
    if (!fresh) {
      throw new UnauthorizedError(`Your ${tracker} connection was disconnected.`);
    }
    if (!needsRefresh(fresh)) {
      return decryptToken(fresh.access_token);
    }
    if (!fresh.refresh_token) {
      throw new UnauthorizedError(
        `Your ${tracker} connection has expired — reconnect it in Settings.`,
      );
    }
    const refreshed = await adapter.refreshTokens!(decryptToken(fresh.refresh_token));
    const updated = await trackerAccountRepository.updateTokens(user_id, tracker, {
      access_token: encryptToken(refreshed.access_token),
      refresh_token: refreshed.refresh_token
        ? encryptToken(refreshed.refresh_token)
        : fresh.refresh_token,
      expires_at: refreshed.expires_at,
    });
    if (updated.count === 0) {
      throw new UnauthorizedError(`Your ${tracker} connection was disconnected.`);
    }
    return refreshed.access_token;
  })();

  inFlightRefreshes.set(key, refreshPromise);
  try {
    return await refreshPromise;
  } finally {
    inFlightRefreshes.delete(key);
  }
}

function assertSupportsKind(adapter: TrackerAdapter, kind: ContentKind): void {
  if (!adapter.supportedKinds.includes(kind)) {
    throw new ValidationError(`${adapter.label} does not support tracking ${kind}`);
  }
}

async function resolveMangaKind(manga_id: string): Promise<ContentKind> {
  const kinds = await mangaRepository.getKindsByIds([manga_id]);
  return kinds.get(manga_id) ?? 'manga';
}

const searchMedia = async (
  user_id: string,
  tracker: TrackerServiceEnum,
  query: string,
  kind: ContentKind = 'manga',
) => {
  const account = await trackerAccountRepository.getByUserAndTracker(user_id, tracker);
  if (!account) {
    throw new UnauthorizedError("This tracker isn't connected");
  }
  const adapter = getTrackerAdapter(tracker);
  assertSupportsKind(adapter, kind);
  const accessToken = await getValidAccessToken(user_id, tracker, account);
  const results = await adapter.searchMedia(accessToken, query, kind);
  // A reader's own server (Komga, Kavita) lists what it holds, not what is out.
  if (kind !== 'manga' || adapter.authKind === 'api_key') return results;
  return withLatestChapters(results, query, tracker === 'MANGAUPDATES');
};

async function computeLocalProgress(user_id: string, manga_id: string): Promise<number> {
  const chapters = await chapterRepository.getChapter(manga_id);
  if (chapters.length === 0) {
    return 0;
  }
  const states = await userChapterStateRepository.getForChapters(
    user_id,
    chapters.map((c) => c.id),
  );
  const readChapterIds = new Set(states.filter((s) => s.is_read).map((s) => s.chapter_id));
  const readNumbers = chapters.filter((c) => readChapterIds.has(c.id)).map((c) => c.chapter_number);
  return readNumbers.length > 0 ? Math.floor(Math.max(...readNumbers)) : 0;
}

async function applyRemoteProgressLocally(
  user_id: string,
  manga_id: string,
  progress: number,
): Promise<void> {
  if (progress <= 0) {
    return;
  }
  const chapters = await chapterRepository.getChapter(manga_id);
  const toMark = chapters.filter((c) => Math.floor(c.chapter_number) <= progress);
  await userChapterStateRepository.markManyRead(
    user_id,
    toMark.map((c) => c.id),
  );
}

// Last-write-wins on status/score; skip if tracker exposes no updated_at to avoid clobbering local edits.
async function applyRemoteEntryIfNewer(
  user_id: string,
  manga_id: string,
  tracker: TrackerServiceEnum,
  remote: TrackerProgress,
  kind: ContentKind = 'manga',
): Promise<boolean> {
  if (!remote.updated_at) {
    return false;
  }
  const local = await userMangaStateRepository.getEntry(user_id, manga_id);
  if (local && (local.edited_at ?? local.updated_at) >= remote.updated_at) {
    return false;
  }

  const adapter = getTrackerAdapter(tracker);
  const patch: { shelf_status?: ShelfStatus; score?: number } = {};
  const mappedStatus = adapter.mapToShelfStatus(remote.status, kind);
  if (mappedStatus) {
    patch.shelf_status = mappedStatus;
  }
  if (remote.score !== null) {
    patch.score = remote.score;
  }
  if (Object.keys(patch).length === 0) {
    return false;
  }
  await userMangaStateRepository.upsert(user_id, manga_id, patch);
  return true;
}

const linkManga = async (
  user_id: string,
  manga_id: string,
  tracker: TrackerServiceEnum,
  tracker_media_id: string,
) => {
  const account = await trackerAccountRepository.getByUserAndTracker(user_id, tracker);
  if (!account) {
    throw new UnauthorizedError("This tracker isn't connected");
  }
  const adapter = getTrackerAdapter(tracker);
  const kind = await resolveMangaKind(manga_id);
  assertSupportsKind(adapter, kind);
  const accessToken = await getValidAccessToken(user_id, tracker, account);

  const remote = await adapter.getProgress(accessToken, tracker_media_id, kind);

  const link = await trackerLinkRepository.upsert(user_id, manga_id, tracker, {
    tracker_media_id,
    sync_enabled: true,
    last_synced_at: new Date(),
  });

  if (remote) {
    const local = await computeLocalProgress(user_id, manga_id);
    if (remote.progress > local) {
      await applyRemoteProgressLocally(user_id, manga_id, remote.progress);
    }
    await applyRemoteEntryIfNewer(user_id, manga_id, tracker, remote, kind);
  }

  return link;
};

const getLinksForManga = async (user_id: string, manga_id: string) => {
  return await trackerLinkRepository.getForUserAndManga(user_id, manga_id);
};

/** Fetches all connected trackers compatible with this title's kind in parallel, isolating per-tracker errors. */
const getEntriesForManga = async (user_id: string, manga_id: string): Promise<TrackerEntry[]> => {
  const [accounts, links, kind] = await Promise.all([
    trackerAccountRepository.getAllForUser(user_id),
    trackerLinkRepository.getForUserAndManga(user_id, manga_id),
    resolveMangaKind(manga_id),
  ]);
  const linkFor = new Map(links.map((link) => [link.tracker, link]));
  const entries = accounts.flatMap((account) => {
    const tracker = account.tracker as TrackerServiceEnum;
    let adapter: TrackerAdapter;
    try {
      adapter = getTrackerAdapter(tracker);
    } catch {
      return [];
    }
    if (!adapter.supportedKinds.includes(kind)) return [];
    return [{ account, tracker, adapter, link: linkFor.get(tracker) ?? null }];
  });
  return Promise.all(
    entries.map(async ({ account, tracker, adapter, link }): Promise<TrackerEntry> => {
      const entry: TrackerEntry = {
        tracker,
        label: adapter.label,
        linked: !!link,
        tracker_media_id: link?.tracker_media_id ?? null,
        shelf_status: null,
        progress: null,
        score: null,
        error: null,
      };
      if (!link) return entry;
      try {
        const accessToken = await getValidAccessToken(user_id, tracker, account);
        const remote = await adapter.getProgress(accessToken, link.tracker_media_id, kind);
        if (remote) {
          entry.shelf_status = adapter.mapToShelfStatus(remote.status, kind);
          entry.progress = remote.progress;
          entry.score = remote.score;
        }
      } catch (error) {
        entry.error = error instanceof Error ? error.message : `${adapter.label} is unreachable`;
      }
      return entry;
    }),
  );
};

const unlinkManga = async (user_id: string, manga_id: string, tracker: TrackerServiceEnum) => {
  const result = await trackerLinkRepository.deleteLink(user_id, manga_id, tracker);
  if (result.count === 0) {
    throw new NotFoundError('No tracker link found for this manga');
  }
};

type RawEnabledLinks = Awaited<ReturnType<typeof trackerLinkRepository.getEnabledForUserAndManga>>;
type EnabledLinks = (Omit<RawEnabledLinks[number], 'tracker'> & {
  tracker: TrackerServiceEnum;
})[];
type LinkWithOptionalManga = EnabledLinks[number] & { manga?: { kind?: string | null } | null };

// Filter unrecognized tracker strings from SQLite text column rather than throwing mid-batch.
function narrowLinks(rows: RawEnabledLinks): EnabledLinks {
  const out: EnabledLinks = [];
  for (const row of rows) {
    if (isTrackerService(row.tracker)) {
      out.push({ ...row, tracker: row.tracker });
    } else {
      console.warn(`[tracker] Link ${row.id} has unknown tracker "${row.tracker}" — skipping`);
    }
  }
  return out;
}

async function resolveLinkKinds(links: EnabledLinks): Promise<Map<string, ContentKind>> {
  const kinds = new Map<string, ContentKind>();
  const missingIds: string[] = [];
  for (const link of links as LinkWithOptionalManga[]) {
    if (link.manga && isContentKind(link.manga.kind)) {
      kinds.set(link.manga_id, link.manga.kind);
    } else if (!kinds.has(link.manga_id)) {
      missingIds.push(link.manga_id);
    }
  }
  if (missingIds.length > 0) {
    const fetched = await mangaRepository.getKindsByIds([...new Set(missingIds)]);
    for (const [id, kind] of fetched) {
      kinds.set(id, kind);
    }
  }
  return kinds;
}

// Serialize concurrent pushes per (user, tracker, manga) so check-then-create adapters
// (Kitsu, Shikimori, MangaUpdates) never race two parallel POST creates on the same entry.
const pushQueues = new Map<string, Promise<unknown>>();

function serializePush<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = pushQueues.get(key) ?? Promise.resolve();
  const next = prev.then(work, work);
  const cleanup = next.finally(() => {
    if (pushQueues.get(key) === cleanup) pushQueues.delete(key);
  });
  pushQueues.set(key, cleanup);
  return next;
}

async function pushToLinks(
  links: EnabledLinks,
  user_id: string,
  manga_id: string,
  kind: ContentKind,
  label: string,
  apply: (
    adapter: TrackerAdapter,
    accessToken: string,
    tracker_media_id: string,
    kind: ContentKind,
  ) => Promise<void>,
): Promise<void> {
  for (const link of links) {
    await serializePush(`${user_id}:${link.tracker}:${manga_id}`, async () => {
      try {
        const adapter = getTrackerAdapter(link.tracker);
        if (!adapter.supportedKinds.includes(kind)) {
          return;
        }
        const account = await trackerAccountRepository.getByUserAndTracker(user_id, link.tracker);
        if (!account) {
          return;
        }
        const accessToken = await getValidAccessToken(user_id, link.tracker, account);
        await apply(adapter, accessToken, link.tracker_media_id, kind);
        await trackerLinkRepository.touchSyncedAt(link.id);
      } catch (error) {
        console.error(
          `[tracker] Failed to push ${label} for manga ${manga_id} to ${link.tracker}:`,
          error,
        );
      }
    });
  }
}

/** Pushes monotonic read progress to all linked trackers (never called on unread). */
const pushProgressIfLinked = async (user_id: string, manga_id: string): Promise<void> => {
  const links = narrowLinks(
    await trackerLinkRepository.getEnabledForUserAndManga(user_id, manga_id),
  );
  if (links.length === 0) {
    return;
  }
  const kinds = await resolveLinkKinds(links);
  const kind = kinds.get(manga_id) ?? 'manga';
  const progress = await computeLocalProgress(user_id, manga_id);
  await pushToLinks(
    links,
    user_id,
    manga_id,
    kind,
    'progress',
    (adapter, accessToken, mediaId, k) => adapter.updateProgress(accessToken, mediaId, progress, k),
  );
};

/** Pushes shelf status to linked trackers (skips null shelf status). */
const pushStatusIfLinked = async (
  user_id: string,
  manga_id: string,
  shelf_status: ShelfStatus | null,
): Promise<void> => {
  if (shelf_status === null) {
    return;
  }
  const links = narrowLinks(
    await trackerLinkRepository.getEnabledForUserAndManga(user_id, manga_id),
  );
  if (links.length === 0) {
    return;
  }
  const kinds = await resolveLinkKinds(links);
  const kind = kinds.get(manga_id) ?? 'manga';
  await pushToLinks(links, user_id, manga_id, kind, 'status', (adapter, accessToken, mediaId, k) =>
    adapter.updateStatus(accessToken, mediaId, adapter.mapFromShelfStatus(shelf_status, k), k),
  );
};

/** Pushes 0-100 score to linked trackers (skips cleared null scores). */
const pushScoreIfLinked = async (
  user_id: string,
  manga_id: string,
  score: number | null,
): Promise<void> => {
  if (score === null) {
    return;
  }
  const links = narrowLinks(
    await trackerLinkRepository.getEnabledForUserAndManga(user_id, manga_id),
  );
  if (links.length === 0) {
    return;
  }
  const kinds = await resolveLinkKinds(links);
  const kind = kinds.get(manga_id) ?? 'manga';
  await pushToLinks(links, user_id, manga_id, kind, 'score', (adapter, accessToken, mediaId, k) =>
    adapter.updateScore(accessToken, mediaId, score, k),
  );
};

async function reconcileLink(
  link: EnabledLinks[number],
  kind: ContentKind = 'manga',
): Promise<boolean> {
  const account = await trackerAccountRepository.getByUserAndTracker(link.user_id, link.tracker);
  if (!account) {
    // Rotate orphaned link to the back of last_synced_at so it doesn't starve other links.
    console.warn(`[tracker] Link ${link.id} has no ${link.tracker} account — skipping`);
    await trackerLinkRepository.touchSyncedAt(link.id);
    return false;
  }
  const adapter = getTrackerAdapter(link.tracker);
  if (!adapter.supportedKinds.includes(kind)) {
    console.warn(
      `[tracker] Link ${link.id} targets ${kind}, unsupported by ${link.tracker} — skipping`,
    );
    await trackerLinkRepository.touchSyncedAt(link.id);
    return false;
  }
  const accessToken = await getValidAccessToken(link.user_id, link.tracker, account);
  const remote = await adapter.getProgress(accessToken, link.tracker_media_id, kind);

  let changed = false;
  const local = await computeLocalProgress(link.user_id, link.manga_id);

  if (!remote) {
    if (local > 0) {
      await adapter.updateProgress(accessToken, link.tracker_media_id, local, kind);
      changed = true;
    }
    await trackerLinkRepository.touchSyncedAt(link.id);
    return changed;
  }

  if (remote.progress > local) {
    await applyRemoteProgressLocally(link.user_id, link.manga_id, remote.progress);
    changed = true;
  } else if (local > remote.progress) {
    await adapter.updateProgress(accessToken, link.tracker_media_id, local, kind);
    changed = true;
  }

  if (await applyRemoteEntryIfNewer(link.user_id, link.manga_id, link.tracker, remote, kind)) {
    changed = true;
  }

  await trackerLinkRepository.touchSyncedAt(link.id);
  return changed;
}

const DEFAULT_MAX_LINKS_PER_CYCLE = 20;
const DEFAULT_LINK_SPACING_MS = 1_500;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function selectLinksToPoll(links: EnabledLinks, limit: number): EnabledLinks {
  return [...links]
    .sort((a, b) => (a.last_synced_at?.getTime() ?? 0) - (b.last_synced_at?.getTime() ?? 0))
    .slice(0, limit);
}

async function runSyncBatch(links: EnabledLinks): Promise<{ checked: number; updated: number }> {
  let checked = 0;
  let updated = 0;
  const spacing = linkSpacingMs();
  const kinds = links.length > 0 ? await resolveLinkKinds(links) : new Map<string, ContentKind>();

  for (const link of links) {
    if (checked > 0 && spacing > 0) {
      await sleep(spacing);
    }
    checked += 1;
    try {
      if (await reconcileLink(link, kinds.get(link.manga_id) ?? 'manga')) {
        updated += 1;
      }
    } catch (error) {
      if (error instanceof RateLimitedError) {
        console.warn(
          `[tracker] Rate limited on link ${link.id} — ending this cycle early: ${error.message}`,
        );
        break;
      }
      console.error(`[tracker] Sync failed for link ${link.id}:`, error);
    }
  }

  return { checked, updated };
}

function maxLinksPerCycle(): number {
  return Number(process.env.TRACKER_MAX_LINKS_PER_CYCLE) || DEFAULT_MAX_LINKS_PER_CYCLE;
}

function linkSpacingMs(): number {
  const configured = Number(process.env.TRACKER_LINK_SPACING_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_LINK_SPACING_MS;
}

/** Polls the oldest-synced links across all users and reconciles changes. */
const pollExternalChanges = async (): Promise<{ checked: number; updated: number }> => {
  const links = narrowLinks(await trackerLinkRepository.getAllEnabled());
  return await runSyncBatch(selectLinksToPoll(links, maxLinksPerCycle()));
};

/** Manually triggers a capped, ordered sync cycle for a single user's links. */
const syncNowForUser = async (user_id: string): Promise<{ checked: number; updated: number }> => {
  const links = narrowLinks(await trackerLinkRepository.getEnabledForUser(user_id));
  return await runSyncBatch(selectLinksToPoll(links, maxLinksPerCycle()));
};

const DEFAULT_POLL_INTERVAL_MS = 30 * 60 * 1000;

let pollTimer: ReturnType<typeof setInterval> | null = null;
/** Starts the periodic background tracker polling interval (no-op if no trackers are available). */
function initializeTrackerPolling(): void {
  if (pollTimer) {
    return;
  }
  if (!listTrackerAvailability().some((t) => t.available)) {
    return;
  }
  const intervalMs = Number(process.env.TRACKER_POLL_INTERVAL_MS) || DEFAULT_POLL_INTERVAL_MS;
  // Guard against overlapping poll cycles when a slow cycle outlasts intervalMs.
  let pollInFlight = false;
  pollTimer = setInterval(() => {
    if (pollInFlight) {
      console.warn('[tracker] Previous poll cycle is still running — skipping this tick');
      return;
    }
    pollInFlight = true;
    pollExternalChanges()
      .then(({ checked, updated }) => {
        if (checked > 0) {
          console.log(`[tracker] Polled ${checked} link(s), ${updated} advanced`);
        }
      })
      .catch((error) => console.error('[tracker] Poll cycle failed:', error))
      .finally(() => {
        pollInFlight = false;
      });
  }, intervalMs);
  pollTimer.unref?.();
}

const trackerService = {
  getAuthUrl,
  handleCallback,
  connectWithCredentials,
  getAvailableTrackers,
  getConnectedTrackers,
  disconnect,
  searchMedia,
  getLinksForManga,
  getEntriesForManga,
  linkManga,
  unlinkManga,
  pushProgressIfLinked,
  pushStatusIfLinked,
  pushScoreIfLinked,
  pollExternalChanges,
  syncNowForUser,
  initializeTrackerPolling,
};

export default trackerService;
