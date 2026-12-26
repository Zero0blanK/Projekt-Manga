import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
// The `/sandbox` subpath, not the package root: the root re-exports the anti-detection
// stack, which loads puppeteer and playwright. Nothing here needs them — a sandboxed source
// has no child-process permission and no network of its own, so it could not drive a browser
// even if one were present — and importing the root would make the desktop installer carry
// a browser stack it can never use.
import { spawnSandboxedSource, type SandboxedSource } from '@projekt-manga/extensions/sandbox';
import { isContentKind, type Source, type SourceCapabilities } from '@projekt-manga/types';
import extensionRepositoryRepository from '../repositories/extensionRepository.repository.js';
import extensionRepositoryService from './extensionRepository.service.js';
import { assertPublicHttpUrl } from '../utils/ssrfGuard.js';
import { guardedFetch } from '../utils/guardedFetch.js';
import { readSourceNetworkConfig } from '../utils/sourceNetworkConfig.js';
import { browserSessionFor, forgetBrowserSessions } from './sourceBrowserSession.service.js';

/**
 * Keeps one lazily-started sandboxed source wrapper per enabled installed_extension row,
 * capping simultaneously warm child processes (LRU eviction) and caching static
 * `getCapabilities()` results on disk by `source_code_hash` so listing capabilities on
 * `/discover` does not spawn a Node child process per installed extension.
 */
type ManagedSandboxedSource = Source &
  Partial<Pick<SandboxedSource, 'isRunning' | 'isIdle' | 'lastUsedAt' | 'sleep'>> & {
    dispose(): void;
  };

interface RegistryEntry {
  source: ManagedSandboxedSource;
  fingerprint: string;
}

const DEFAULT_MAX_WARM_SANDBOXES = 2;
const DEFAULT_SANDBOX_IDLE_MS = 60_000;
const CAPABILITIES_CACHE_FILE = 'capabilities-cache.json';

const registry = new Map<string, RegistryEntry>();
let refreshInFlight: Promise<Source[]> | null = null;

// Hash-keyed cache of SourceCapabilities persisted beside the installed-extension bundles.
let capabilitiesCachePath: string | null = null;
let capabilitiesCache: Map<string, SourceCapabilities> | null = null;
let capabilitiesLoadInFlight: Promise<Map<string, SourceCapabilities>> | null = null;
let capabilitiesWriteChain: Promise<void> = Promise.resolve();

function maxWarmSandboxes(): number {
  const raw = Number(process.env.PROJEKT_MANGA_MAX_WARM_SANDBOXES);
  return Number.isInteger(raw) && raw >= 1 ? raw : DEFAULT_MAX_WARM_SANDBOXES;
}

function sandboxIdleTimeoutMs(): number {
  const raw = Number(process.env.PROJEKT_MANGA_SANDBOX_IDLE_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_SANDBOX_IDLE_MS;
}

function isSourceCapabilities(value: unknown): value is SourceCapabilities {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.latest === 'boolean' &&
    typeof candidate.search === 'boolean' &&
    typeof candidate.filters === 'boolean' &&
    typeof candidate.languageFilter === 'boolean' &&
    typeof candidate.urlSearch === 'boolean' &&
    typeof candidate.nativePagination === 'boolean'
  );
}

function resolveCapabilitiesCacheFile(bundlePath: string): string {
  // bundlePath is `<bundlesRoot>/<installedExtensionId>/bundle.js`
  return path.join(path.dirname(path.dirname(bundlePath)), CAPABILITIES_CACHE_FILE);
}

async function loadCapabilitiesCache(filePath: string): Promise<Map<string, SourceCapabilities>> {
  if (capabilitiesCache && capabilitiesCachePath === filePath) {
    return capabilitiesCache;
  }
  if (capabilitiesLoadInFlight && capabilitiesCachePath === filePath) {
    return capabilitiesLoadInFlight;
  }
  capabilitiesCachePath = filePath;
  capabilitiesLoadInFlight = (async () => {
    const map = new Map<string, SourceCapabilities>();
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        for (const [hash, value] of Object.entries(parsed)) {
          if (isSourceCapabilities(value)) {
            map.set(hash, value);
          }
        }
      }
    } catch {
      // Missing or unreadable cache file simply populates lazily on first call.
    }
    capabilitiesCache = map;
    return map;
  })().finally(() => {
    capabilitiesLoadInFlight = null;
  });
  return capabilitiesLoadInFlight;
}

function persistCapabilitiesCache(filePath: string, cache: Map<string, SourceCapabilities>): void {
  const snapshot = JSON.stringify(Object.fromEntries(cache), null, 2);
  capabilitiesWriteChain = capabilitiesWriteChain
    .then(async () => {
      const temp = `${filePath}.${process.pid}.tmp`;
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(temp, snapshot, 'utf8');
      await fs.rename(temp, filePath);
    })
    .catch(() => {
      // Best effort: an unwritable directory never breaks live source calls.
    });
}

function evictIdleSandboxesFor(incomingId: string): void {
  const limit = maxWarmSandboxes();
  let runningCount = 0;
  const idleCandidates: Array<{ id: string; lastUsed: number; source: ManagedSandboxedSource }> =
    [];

  for (const [id, entry] of registry) {
    if (id === incomingId) continue;
    if (!entry.source.isRunning?.()) continue;
    runningCount += 1;
    if (entry.source.isIdle?.()) {
      idleCandidates.push({
        id,
        lastUsed: entry.source.lastUsedAt?.() ?? 0,
        source: entry.source,
      });
    }
  }

  if (runningCount < limit) {
    return;
  }

  idleCandidates.sort((a, b) => a.lastUsed - b.lastUsed);
  for (const candidate of idleCandidates) {
    if (runningCount < limit) break;
    if (candidate.source.sleep?.()) {
      runningCount -= 1;
    }
  }
}

function entryFingerprint(row: {
  source_code_hash: string;
  base_url: string;
  allowed_hosts: unknown;
  lang: string;
  is_nsfw: boolean;
  kind: string | null;
}): string {
  return JSON.stringify([
    row.source_code_hash,
    row.base_url,
    row.allowed_hosts,
    row.lang,
    row.is_nsfw,
    row.kind ?? 'manga',
  ]);
}

async function validateOutboundUrl(url: URL): Promise<boolean> {
  try {
    await assertPublicHttpUrl(url.href);
    return true;
  } catch {
    return false;
  }
}

/**
 * Re-hashes the cached bundle and compares it to the hash recorded when it was installed.
 *
 * The install-time check proves the bytes matched the repository's listing at install;
 * this proves the file on disk is still those bytes. The hash comparison in
 * `getInstalledSandboxedSources` is database-against-memory, so it detects an upstream
 * update but not a local change to the file about to execute. Without this check a
 * truncated, partially copied or edited bundle would run as though it were the reviewed one.
 *
 * Runs only on spawn, where the process fork already dominates the cost.
 */
async function bundleMatchesRecordedHash(row: {
  id: string;
  source_key: string;
  source_code_hash: string;
}): Promise<boolean> {
  try {
    const bytes = await fs.readFile(extensionRepositoryService.getBundlePath(row.id));
    const actual = crypto.createHash('sha256').update(bytes).digest('hex');
    if (actual === row.source_code_hash) {
      return true;
    }
    console.warn(
      `[Extension Registry] Bundle for "${row.source_key}" does not match the hash recorded at install time — refusing to run it. Reinstall the source.`,
    );
    return false;
  } catch (error) {
    console.warn(
      `[Extension Registry] Could not read the bundle for "${row.source_key}": ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

function buildSource(row: {
  id: string;
  source_key: string;
  source_code_hash: string;
  name: string;
  lang: string;
  base_url: string;
  is_nsfw: boolean;
  kind: string;
  allowed_hosts: unknown;
}): ManagedSandboxedSource {
  // A respawn may follow an update that changed the allowlist the session is filtered by.
  forgetBrowserSessions(row.source_key);
  const bundlePath = extensionRepositoryService.getBundlePath(row.id);
  const cacheFile = resolveCapabilitiesCacheFile(bundlePath);
  const rawSource = spawnSandboxedSource(
    {
      id: row.source_key,
      name: row.name,
      lang: row.lang,
      base_url: row.base_url,
      isNSFW: row.is_nsfw,
      kind: isContentKind(row.kind) ? row.kind : 'manga',
    },
    {
      bundlePath,
      allowedNetHosts: Array.isArray(row.allowed_hosts) ? (row.allowed_hosts as string[]) : [],
      idleTimeoutMs: sandboxIdleTimeoutMs(),
      onSpawn: () => evictIdleSandboxesFor(row.id),
      validateOutboundUrl,
      fetchImpl: guardedFetch,
      browserSession: browserSessionFor(row.source_key),
      networkSettings: readSourceNetworkConfig,
    },
  ) as ManagedSandboxedSource;

  if (typeof rawSource.getCapabilities !== 'function') {
    return rawSource;
  }

  const uncachedGetCapabilities = rawSource.getCapabilities.bind(rawSource);
  return {
    ...rawSource,
    async getCapabilities(): Promise<SourceCapabilities> {
      const cache = await loadCapabilitiesCache(cacheFile);
      const cached = cache.get(row.source_code_hash);
      if (cached) {
        return cached;
      }
      const computed = await uncachedGetCapabilities();
      if (isSourceCapabilities(computed)) {
        cache.set(row.source_code_hash, computed);
        persistCapabilitiesCache(cacheFile, cache);
      }
      return computed;
    },
  };
}

/** Returns every enabled installed extension as a plain `Source`, respawning a process
 * only for a row that's new or whose bundle changed since it was last spawned (an
 * "update" always gets a fresh process — never reuses a stale one still running the old
 * code) and disposing anything removed, disabled, or superseded.
 *
 * Every source's identity is presented to the rest of the app as `source_key`
 * (`buildSource`, above), and `installed_extensions` is unique on
 * `(repository_id, source_key)`, not on `source_key` alone — two repositories can each
 * publish "mangadex", and both can be installed. An ambiguous id would make by-id lookups
 * downstream non-deterministic, and `manga.source` could no longer identify which source
 * a stored row came from. A colliding row is therefore skipped here for every caller;
 * first-installed wins, keeping the choice stable. */
async function refreshInstalledSandboxedSources(): Promise<Source[]> {
  const rows = await extensionRepositoryRepository.getInstalledExtensions();
  const rowById = new Map(rows.map((row) => [row.id, row]));

  for (const [id, entry] of registry) {
    const row = rowById.get(id);
    if (!row || !row.enabled || entryFingerprint(row) !== entry.fingerprint) {
      entry.source.dispose();
      registry.delete(id);
    }
  }

  const sources: Source[] = [];
  const seenIds = new Set<string>();
  for (const row of rows) {
    if (!row.enabled) {
      continue;
    }
    if (seenIds.has(row.source_key)) {
      console.warn(
        `[Extension Registry] Source id "${row.source_key}" is already provided by another installed source — ignoring the duplicate`,
      );
      continue;
    }

    let entry = registry.get(row.id);
    if (!entry) {
      // Skipped rather than thrown: one tampered or truncated bundle should cost the user
      // that source, not the whole source list.
      if (!(await bundleMatchesRecordedHash(row))) {
        continue;
      }
      entry = { source: buildSource(row), fingerprint: entryFingerprint(row) };
      registry.set(row.id, entry);
    }
    seenIds.add(row.source_key);
    sources.push(entry.source);
  }
  return sources;
}

export async function getInstalledSandboxedSources(): Promise<Source[]> {
  // Coalesce concurrent cold-start/refresh callers so two requests never race across
  // `bundleMatchesRecordedHash` and spawn duplicate child processes for the same source.
  if (!refreshInFlight) {
    refreshInFlight = refreshInstalledSandboxedSources().finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

/** The one enabled installed extension whose `source_key` matches, or `undefined`.
 *
 * A thin wrapper over `getInstalledSandboxedSources()` rather than a separate DB query:
 * the collision rule above has to run either way, since a second row could exist for the
 * same key even though only one may ever be returned. */
export async function getInstalledSandboxedSource(sourceKey: string): Promise<Source | undefined> {
  return (await getInstalledSandboxedSources()).find((source) => source.id === sourceKey);
}

/** Called on server shutdown so no sandboxed child process outlives the parent. */
export function disposeAllSandboxedSources(): void {
  for (const entry of registry.values()) {
    entry.source.dispose();
  }
  registry.clear();
  capabilitiesCache = null;
  capabilitiesCachePath = null;
  capabilitiesLoadInFlight = null;
}
