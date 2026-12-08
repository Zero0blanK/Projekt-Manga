import {
  CookieJar,
  domainMatches,
  isPublicSuffix,
  type SandboxBrowserSession,
  type StoredCookie,
} from '@projekt-manga/extensions/sandbox';
import type { SourceBrowserSessionBody } from '@projekt-manga/schemas';
import type { SourceBrowserSessionStatus } from '@projekt-manga/types';
import sourceBrowserSessionRepository from '../repositories/sourceBrowserSession.repository.js';
import extensionRepositoryRepository from '../repositories/extensionRepository.repository.js';
import { encryptToken, decryptToken } from '../utils/tokenCrypto.js';
import { getSuwayomiSources, isSuwayomiSourceId } from './suwayomi/registry.js';
import {
  AppError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from '../utils/customErrors.js';

interface LoadedSession {
  jar: CookieJar;
  userAgent: string;
  allowedHosts: string[];
}

const sessions = new Map<string, Promise<LoadedSession | null>>();
const persistTimers = new Map<string, NodeJS.Timeout>();
// Serialize cookie writes so load/save/clear never race or clobber each other.
const pendingWrites = new Map<string, Promise<void>>();
const sessionGenerations = new Map<string, number>();

function bumpSessionGeneration(sourceKey: string): number {
  const next = (sessionGenerations.get(sourceKey) ?? 0) + 1;
  sessionGenerations.set(sourceKey, next);
  return next;
}

const PERSIST_DELAY_MS = 2000;

// Reject public-suffix domain cookies so they cannot leak across allowlisted sites.
function cookieServesAllowedHost(cookie: StoredCookie, allowedHosts: readonly string[]): boolean {
  if (!cookie.hostOnly && isPublicSuffix(cookie.domain)) return false;
  if (!cookie.domain.includes('.')) return false;
  return allowedHosts.some(
    (allowed) =>
      domainMatches(allowed, cookie) ||
      cookie.domain === allowed ||
      cookie.domain.endsWith(`.${allowed}`),
  );
}

function groupByDomain(cookies: StoredCookie[]): Map<string, StoredCookie[]> {
  const groups = new Map<string, StoredCookie[]>();
  for (const cookie of cookies) {
    const group = groups.get(cookie.domain) ?? [];
    group.push(cookie);
    groups.set(cookie.domain, group);
  }
  return groups;
}

function encryptCookies(cookies: StoredCookie[]): string {
  try {
    return encryptToken(JSON.stringify(cookies));
  } catch (error) {
    if (error instanceof AppError) {
      throw new ServiceUnavailableError(
        'This server has no TOKEN_ENCRYPTION_KEY, so it cannot store browser sessions for sources',
      );
    }
    throw error;
  }
}

async function getAllowedHosts(sourceKey: string): Promise<string[] | null> {
  if (isSuwayomiSourceId(sourceKey)) {
    const source = (await getSuwayomiSources().catch(() => [])).find(
      (item) => item.id === sourceKey,
    );
    try {
      return source?.base_url ? [new URL(source.base_url).hostname.toLowerCase()] : null;
    } catch {
      return null;
    }
  }
  const rows = await extensionRepositoryRepository.getInstalledExtensions();
  const row = rows.find((candidate) => candidate.source_key === sourceKey && candidate.enabled);
  if (!row) return null;
  return Array.isArray(row.allowed_hosts) ? (row.allowed_hosts as string[]) : [];
}

async function loadSession(sourceKey: string): Promise<LoadedSession | null> {
  const rows = await sourceBrowserSessionRepository.getForSource(sourceKey);
  if (rows.length === 0) return null;
  const allowedHosts = await getAllowedHosts(sourceKey);
  if (!allowedHosts) return null;

  const cookies: StoredCookie[] = [];
  for (const row of rows) {
    try {
      cookies.push(...(JSON.parse(decryptToken(row.cookies_encrypted)) as StoredCookie[]));
    } catch {
      // Ignore rows unreadable due to a changed or missing encryption key.
      console.warn(
        `[Source Browser] Could not decrypt the stored browser session for "${sourceKey}" (${row.host}); ignoring it`,
      );
    }
  }
  if (cookies.length === 0) return null;
  return {
    jar: new CookieJar(cookies.filter((cookie) => cookieServesAllowedHost(cookie, allowedHosts))),
    userAgent: rows[0].user_agent,
    allowedHosts,
  };
}

function getSession(sourceKey: string): Promise<LoadedSession | null> {
  let session = sessions.get(sourceKey);
  if (!session) {
    const loading = async () => {
      await pendingWrites.get(sourceKey);
      return loadSession(sourceKey);
    };
    session = loading().catch((error: unknown) => {
      sessions.delete(sourceKey);
      console.warn(
        `[Source Browser] Could not load the browser session for "${sourceKey}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    });
    sessions.set(sourceKey, session);
  }
  return session;
}

async function writeSession(sourceKey: string, session: LoadedSession): Promise<void> {
  const cookies = session.jar
    .toJSON()
    .filter((cookie) => cookieServesAllowedHost(cookie, session.allowedHosts));
  const rows = [...groupByDomain(cookies)].map(([host, group]) => ({
    host,
    cookies_encrypted: encryptCookies(group),
    user_agent: session.userAgent,
  }));
  await sourceBrowserSessionRepository.replaceForSource(sourceKey, rows);
}

function schedulePersist(sourceKey: string, session: LoadedSession): void {
  if (persistTimers.has(sourceKey)) return;
  const generation = sessionGenerations.get(sourceKey) ?? 0;
  const timer = setTimeout(() => {
    persistTimers.delete(sourceKey);
    const prev = pendingWrites.get(sourceKey) ?? Promise.resolve();
    const write = prev
      .catch(() => undefined)
      .then(async () => {
        // Only if the session is still current and no save/clear superseded this generation.
        if ((sessionGenerations.get(sourceKey) ?? 0) !== generation) return;
        const current = await sessions.get(sourceKey);
        if (current !== session || (sessionGenerations.get(sourceKey) ?? 0) !== generation) return;
        try {
          await writeSession(sourceKey, session);
        } catch (error) {
          console.warn(
            `[Source Browser] Could not save refreshed cookies for "${sourceKey}": ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      })
      .finally(() => {
        if (pendingWrites.get(sourceKey) === write) {
          pendingWrites.delete(sourceKey);
        }
      });
    pendingWrites.set(sourceKey, write);
  }, PERSIST_DELAY_MS);
  timer.unref?.();
  persistTimers.set(sourceKey, timer);
}

/** Returns the sandbox's `SandboxBrowserSession` adapter for `sourceKey`. */
export function browserSessionFor(sourceKey: string): SandboxBrowserSession {
  return {
    async headersFor(url) {
      const session = await getSession(sourceKey);
      if (!session) return null;
      return { cookie: session.jar.cookieHeader(url), userAgent: session.userAgent };
    },
    async receiveSetCookies(url, setCookies) {
      const session = await getSession(sourceKey);
      if (!session) return;
      if (session.jar.setCookies(url, setCookies)) schedulePersist(sourceKey, session);
    },
  };
}

/** Returns saved session Cookie and User-Agent headers for an image on an allowed host. */
export async function imageSessionHeaders(
  sourceKey: string,
  url: URL,
): Promise<Record<string, string>> {
  const session = await getSession(sourceKey);
  if (
    !session ||
    !session.allowedHosts.some(
      (allowed) => url.hostname === allowed || url.hostname.endsWith(`.${allowed}`),
    )
  )
    return {};
  const headers: Record<string, string> = { 'User-Agent': session.userAgent };
  const cookie = session.jar.cookieHeader(url);
  if (cookie) headers.Cookie = cookie;
  return headers;
}

function cancelPendingPersist(sourceKey: string): void {
  const timer = persistTimers.get(sourceKey);
  if (timer) clearTimeout(timer);
  persistTimers.delete(sourceKey);
}

function flushPendingPersist(sourceKey: string): void {
  if (!persistTimers.has(sourceKey)) return;
  cancelPendingPersist(sourceKey);
  const current = sessions.get(sourceKey);
  if (!current) return;
  const write = current
    .then((session) => (session ? writeSession(sourceKey, session) : undefined))
    .catch((error: unknown) => {
      console.warn(
        `[Source Browser] Could not save refreshed cookies for "${sourceKey}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    })
    .finally(() => {
      if (pendingWrites.get(sourceKey) === write) pendingWrites.delete(sourceKey);
    });
  pendingWrites.set(sourceKey, write);
}

async function getStatus(sourceKey: string): Promise<SourceBrowserSessionStatus> {
  const rows = await sourceBrowserSessionRepository.getForSource(sourceKey);
  const updatedAt = rows.reduce<Date | null>(
    (latest, row) => (!latest || row.updated_at > latest ? row.updated_at : latest),
    null,
  );
  const session = await getSession(sourceKey);
  return {
    sourceId: sourceKey,
    hosts: rows.map((row) => row.host).sort(),
    updatedAt: updatedAt ? updatedAt.toISOString() : null,
    userAgent: session?.userAgent ?? null,
    cookies: (session?.jar.toJSON() ?? []).map((cookie) => ({
      name: cookie.name,
      domain: cookie.domain,
      expires: cookie.expires ?? null,
    })),
  };
}

/** Replaces a source's browser session, filtering cookies to the source's allowed hosts. */
async function saveSession(
  sourceKey: string,
  body: SourceBrowserSessionBody,
): Promise<SourceBrowserSessionStatus> {
  const allowedHosts = await getAllowedHosts(sourceKey);
  if (!allowedHosts) {
    throw new NotFoundError(`Source not found: ${sourceKey}`);
  }

  const kept = body.cookies ? null : await getSession(sourceKey);
  if (!body.cookies && !kept) {
    throw new ValidationError('There is no saved session to change; paste the cookie too');
  }
  const jar = new CookieJar(
    (body.cookies ?? [])
      .map((cookie): StoredCookie => ({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain.replace(/^\.+/, '').toLowerCase(),
        hostOnly: cookie.hostOnly,
        path: cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        ...(cookie.expires !== undefined ? { expires: Math.floor(cookie.expires) } : {}),
      }))
      .filter((cookie) => cookieServesAllowedHost(cookie, allowedHosts))
      .concat(kept?.jar.toJSON() ?? []),
  );
  const session: LoadedSession = { jar, userAgent: body.userAgent, allowedHosts };

  cancelPendingPersist(sourceKey);
  bumpSessionGeneration(sourceKey);
  await pendingWrites.get(sourceKey);
  await writeSession(sourceKey, session);
  sessions.set(sourceKey, Promise.resolve(jar.toJSON().length > 0 ? session : null));
  return getStatus(sourceKey);
}

async function clearSession(sourceKey: string): Promise<void> {
  cancelPendingPersist(sourceKey);
  bumpSessionGeneration(sourceKey);
  sessions.set(sourceKey, Promise.resolve(null));
  await pendingWrites.get(sourceKey);
  await sourceBrowserSessionRepository.deleteForSource(sourceKey);
}

/** Flushes pending cookie writes and clears cached sessions so they reload from DB. */
export function forgetBrowserSessions(sourceKey?: string): void {
  for (const key of sourceKey === undefined ? [...persistTimers.keys()] : [sourceKey])
    flushPendingPersist(key);
  if (sourceKey !== undefined) sessions.delete(sourceKey);
  else sessions.clear();
}

/** Returns unexpired `cf_clearance` session cookies and User-Agent for an engine site URL, or null. */
export async function clearanceForSite(
  url: string,
): Promise<{ cookies: StoredCookie[]; userAgent: string } | null> {
  const host = new URL(url).hostname.toLowerCase();
  const bare = (name: string) => name.replace(/^www\./, '');
  const now = Date.now() / 1000;
  for (const source of await getSuwayomiSources()) {
    let site: string;
    try {
      site = new URL(source.base_url).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (bare(site) !== bare(host)) continue;
    const session = await getSession(source.id);
    if (!session) continue;
    const cookies = session.jar
      .toJSON()
      .filter(
        (cookie) =>
          cookieServesAllowedHost(cookie, [host]) &&
          (cookie.expires === undefined || cookie.expires > now),
      );
    if (cookies.some((cookie) => cookie.name === 'cf_clearance')) {
      return { cookies, userAgent: session.userAgent };
    }
  }
  return null;
}

const sourceBrowserSessionService = {
  getStatus,
  saveSession,
  clearSession,
};

export default sourceBrowserSessionService;
