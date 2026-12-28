import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import axios from 'axios';
import { spawnSandboxedSource } from '@projekt-manga/extensions/sandbox';
import type { Source } from '@projekt-manga/types';
import { SUWAYOMI_PREFIX } from './suwayomi/source.js';
import { syncEngineRepositoriesQuietly } from './engineRepositorySync.service.js';
import { normalizeRepositoryDisplayName, repositoryNameFromUrl } from '../utils/repositoryName.js';
import extensionRepositoryRepository, {
  type RepositoryMetadataInput,
} from '../repositories/extensionRepository.repository.js';
import {
  assertPublicHttpUrl,
  isDisallowedRedirectHost,
  guardedHttpAgent,
  guardedHttpsAgent,
  UnsafeUrlError,
} from '../utils/ssrfGuard.js';
import { guardedFetch } from '../utils/guardedFetch.js';
import {
  extensionRepositoryIndexSchema,
  parseApkRepositoryIndex,
  type ExtensionRepositoryFormat,
  SUPPORTED_EXTENSION_API_VERSION,
  SUPPORTED_INDEX_FORMAT_VERSION,
  UNSIGNED_REPOSITORY_ERROR,
  type ExtensionListingEntry,
} from '@projekt-manga/schemas';
import {
  AppError,
  DuplicateResourceError,
  NotFoundError,
  ValidationError,
  UpstreamError,
} from '../utils/customErrors.js';
import { resolveSharedDataDir } from '../configs/env.js';
import {
  isTrustedRepository,
  parseTrustedExtensionSigningKeys,
  verifyTrustedExtensionListing,
} from '../utils/extensionSignature.js';

const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 10 * 1024 * 1024;

function resolveBundlesDir(): string {
  return (
    process.env.EXTENSION_BUNDLES_DIR || path.join(resolveSharedDataDir(), 'installed-extensions')
  );
}

const INSTALLED_EXTENSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Resolves the bundle directory for an extension ID, guarding against path traversal. */
export function bundleDirPath(installedExtensionId: string): string {
  const root = path.resolve(resolveBundlesDir());
  const dir = path.resolve(root, installedExtensionId);
  if (!INSTALLED_EXTENSION_ID.test(installedExtensionId) || !dir.startsWith(root + path.sep)) {
    throw new ValidationError('Invalid installed extension id');
  }
  return dir;
}

async function fetchWithSizeCap(url: string, maxBytes: number): Promise<Buffer> {
  await assertPublicHttpUrl(url);
  const response = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: 20000,
    maxContentLength: maxBytes,
    maxBodyLength: maxBytes,
    // Validate every hop's resolved IP (guards against redirects and DNS rebinding).
    proxy: false,
    httpAgent: guardedHttpAgent,
    httpsAgent: guardedHttpsAgent,
    beforeRedirect: (options) => {
      if (isDisallowedRedirectHost(String(options.hostname))) {
        throw new Error('Redirect target is disallowed');
      }
    },
  });
  const buffer = Buffer.from(response.data as ArrayBuffer);
  if (buffer.byteLength > maxBytes) {
    throw new ValidationError(`Response exceeded the ${maxBytes}-byte limit`);
  }
  return buffer;
}

const isApkRepository = (repository: { format?: string | null }) =>
  repository.format === 'mihon' || repository.format === 'aniyomi';

interface FetchedIndex {
  resolvedUrl: string;
  format: ExtensionRepositoryFormat;
  repository: RepositoryMetadataInput;
  sources: ExtensionListingEntry[];
}

/**
 * Normalizes common repository URLs users paste from Mihon/Aniyomi/Keiyoushi:
 * - Unwraps `tachiyomi://`, `mihon://`, `aniyomi://` `?url=...` deep links
 * - Rewrites `github.com/<owner>/<repo>/(raw|blob)/<ref>/<path>` to `raw.githubusercontent.com`
 */
export function normalizeRepositoryUrl(raw: string): string {
  let trimmed = raw.trim();
  if (/^(?:tachiyomi|mihon|aniyomi):\/\//i.test(trimmed)) {
    try {
      const inner = new URL(trimmed).searchParams.get('url')?.trim();
      if (inner) trimmed = inner;
    } catch {
      // Leave invalid URL to fail validation cleanly below.
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.hostname.toLowerCase() === 'github.com') {
      const segs = parsed.pathname.split('/').filter(Boolean);
      if (
        segs.length >= 5 &&
        (segs[2].toLowerCase() === 'raw' || segs[2].toLowerCase() === 'blob')
      ) {
        return `https://raw.githubusercontent.com/${segs[0]}/${segs[1]}/${segs.slice(3).join('/')}`;
      }
    }
  } catch {
    // Keep original trimmed text.
  }
  return trimmed;
}

/** Candidate JSON URLs to try; automatically resolves sibling `index.min.json`/`index.json` for `index.pb`. */
export function repositoryIndexCandidates(raw: string): string[] {
  const normalized = normalizeRepositoryUrl(raw);
  if (/\/index\.pb$/i.test(normalized)) {
    const base = normalized.slice(0, -'/index.pb'.length);
    return [`${base}/index.min.json`, `${base}/index.json`];
  }
  return [normalized];
}

// Query-string cache buster bypasses CDN max-age caches on explicit refresh.
function withCacheBuster(url: string): string {
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}_=${Date.now()}`;
}

const fetchSingleRepositoryIndex = async (
  url: string,
  options: { bustCache?: boolean } = {},
): Promise<FetchedIndex> => {
  let raw: Buffer;
  try {
    raw = await fetchWithSizeCap(options.bustCache ? withCacheBuster(url) : url, MAX_INDEX_BYTES);
  } catch (error) {
    // Avoid leaking resolved IPs or local paths from underlying error messages.
    throw new UpstreamError(
      error instanceof UnsafeUrlError
        ? 'That repository address is not allowed'
        : 'Could not fetch the repository index',
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw.toString('utf-8'));
  } catch {
    throw new ValidationError('Repository index is not valid JSON');
  }

  const apkRepo = parseApkRepositoryIndex(parsedJson);
  if (apkRepo) {
    return {
      resolvedUrl: url,
      format: apkRepo.format,
      repository: {
        name: apkRepo.repository.name ?? repositoryNameFromUrl(url),
        badge_label: apkRepo.repository.badge_label,
        description: apkRepo.repository.description,
        website: apkRepo.repository.website,
      },
      sources: [],
    };
  }
  if (Array.isArray(parsedJson)) {
    throw new ValidationError(
      "This doesn't look like an extension repository: its list has no extension packages",
    );
  }

  const result = extensionRepositoryIndexSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new ValidationError(
      `Repository index does not match the expected shape: ${result.error.message}`,
    );
  }

  const formatVersion = result.data.format_version ?? 1;
  if (formatVersion > SUPPORTED_INDEX_FORMAT_VERSION) {
    throw new ValidationError(
      `This repository uses index format ${formatVersion}, but this version of the app only understands up to ${SUPPORTED_INDEX_FORMAT_VERSION}. Update the app to add it.`,
    );
  }

  const published = result.data.repository;
  return {
    resolvedUrl: url,
    format: 'projekt',
    repository: {
      name: published?.name ?? null,
      badge_label: published?.badge_label ?? null,
      description: published?.description ?? null,
      website: published?.website ?? null,
    },
    sources: result.data.sources,
  };
};

const fetchRepositoryIndex = async (
  url: string,
  options: { bustCache?: boolean } = {},
): Promise<FetchedIndex> => {
  const candidates = repositoryIndexCandidates(url);
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return await fetchSingleRepositoryIndex(candidate, options);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new ValidationError('Invalid repository index');
};

/** Fetches and validates a Mihon or Aniyomi APK repository index. */
export const fetchApkIndex = async (url: string) => {
  const candidates = repositoryIndexCandidates(url);
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const raw = await fetchWithSizeCap(candidate, MAX_INDEX_BYTES);
      const parsed = parseApkRepositoryIndex(
        (() => {
          try {
            return JSON.parse(raw.toString('utf-8'));
          } catch {
            return null;
          }
        })(),
      );
      if (parsed) return parsed.entries;
      lastError = new ValidationError('The repository index is not an APK index');
    } catch (error) {
      lastError =
        error instanceof ValidationError
          ? error
          : new UpstreamError('Could not fetch the repository index');
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new ValidationError('The repository index is not an APK index');
};

const addRepository = async (url: string) => {
  const existing = await extensionRepositoryRepository.getRepositoryByUrl(url);
  if (existing) {
    throw new DuplicateResourceError('This repository has already been added');
  }

  const { resolvedUrl, repository, format } = await fetchRepositoryIndex(url);
  if (resolvedUrl !== url) {
    const existingResolved = await extensionRepositoryRepository.getRepositoryByUrl(resolvedUrl);
    if (existingResolved) {
      throw new DuplicateResourceError('This repository has already been added');
    }
  }

  const created = await extensionRepositoryRepository.createRepository(
    resolvedUrl,
    repository,
    format,
  );
  if (format === 'mihon') await syncEngineRepositoriesQuietly();
  return created;
};

async function syncIcons(repositoryId: string, sources: ExtensionListingEntry[]) {
  try {
    const installed =
      await extensionRepositoryRepository.getInstalledExtensionsForRepository(repositoryId);
    const listed = new Map(sources.map((entry) => [entry.source_key, entry.icon_url]));
    await Promise.all(
      installed
        .filter((row) => listed.get(row.source_key) && row.icon_url !== listed.get(row.source_key))
        .map((row) =>
          extensionRepositoryRepository.syncIcon(
            repositoryId,
            row.source_key,
            listed.get(row.source_key)!,
          ),
        ),
    );
  } catch (error) {
    console.warn('[extensions] Could not update source icons:', error);
  }
}

const listRepositoriesWithListings = async () => {
  const stored = await extensionRepositoryRepository.getAllRepositories();
  const repositories = stored.map((repository) => ({
    ...repository,
    name: normalizeRepositoryDisplayName(repository.name, repository.url),
  }));
  return await Promise.all(
    repositories.map(async (repository) => {
      if (isApkRepository(repository)) {
        return { ...repository, sources: [] as ExtensionListingEntry[], fetchError: null };
      }
      try {
        const { sources } = await fetchRepositoryIndex(repository.url);
        await syncIcons(repository.id, sources);
        return { ...repository, sources, fetchError: null as string | null };
      } catch (error) {
        return {
          ...repository,
          sources: [] as ExtensionListingEntry[],
          fetchError: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );
};

const refreshRepository = async (id: string) => {
  const repository = await extensionRepositoryRepository.getRepositoryById(id);
  if (!repository) {
    throw new NotFoundError('Repository not found');
  }
  const { repository: metadata, sources } = await fetchRepositoryIndex(repository.url, {
    bustCache: true,
  });
  const updated = await extensionRepositoryRepository.touchRepositoryFetchedAt(id, metadata);
  await syncIcons(id, sources);
  if (repository.format === 'mihon') await syncEngineRepositoriesQuietly();
  return { ...updated, sources };
};

const deleteRepository = async (id: string) => {
  const repository = await extensionRepositoryRepository.getRepositoryById(id);
  if (!repository) {
    throw new NotFoundError('Repository not found');
  }
  const installed = await extensionRepositoryRepository.getInstalledExtensionsForRepository(id);
  // Delete DB rows (cascading installed_extensions) before files so a failed delete leaves no dangling rows.
  await extensionRepositoryRepository.deleteRepository(id);
  for (const extension of installed) {
    await removeBundleFile(extension.id);
    failedUpdateVersions.delete(extension.id);
  }
  if (repository.format === 'mihon') await syncEngineRepositoriesQuietly();
};

async function bundleDirFor(installedExtensionId: string): Promise<string> {
  const dir = bundleDirPath(installedExtensionId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

const MAX_ICON_BYTES = 512 * 1024;
const ICON_FILE = 'icon.json';

export interface StoredIcon {
  url: string;
  type: string;
  data: Buffer;
}

/** Sniffs image MIME type from magic bytes rather than trusting upstream Content-Type. */
export function sniffIconType(bytes: Buffer): string | null {
  const head = bytes.subarray(0, 12);
  if (head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image/png';
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (head.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (
    head.subarray(0, 4).toString('latin1') === 'RIFF' &&
    head.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'image/webp';
  if (head.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0]))) return 'image/x-icon';
  if (!bytes.includes(0)) {
    const text = bytes.toString('utf8').trimStart();
    if (text.startsWith('<') && /<svg[\s>]/i.test(text)) return 'image/svg+xml';
  }
  return null;
}

async function readStoredIcon(installedExtensionId: string): Promise<StoredIcon | null> {
  try {
    const raw = await fs.readFile(path.join(bundleDirPath(installedExtensionId), ICON_FILE));
    const parsed = JSON.parse(raw.toString('utf8')) as { url: string; type: string; data: string };
    return { url: parsed.url, type: parsed.type, data: Buffer.from(parsed.data, 'base64') };
  } catch {
    return null;
  }
}

const inFlightIcons = new Map<string, Promise<StoredIcon>>();

async function storeIcon(installedExtensionId: string, url: string): Promise<StoredIcon> {
  const key = `${installedExtensionId}:${url}`;
  const existing = inFlightIcons.get(key);
  if (existing) return existing;

  const work = (async () => {
    const data = await fetchWithSizeCap(url, MAX_ICON_BYTES);
    const type = sniffIconType(data);
    if (!type) throw new ValidationError('The source icon is not an image');
    const dir = await bundleDirFor(installedExtensionId);
    const target = path.join(dir, ICON_FILE);
    const temp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
    // Atomic write via unique temp file so concurrent icon requests don't collide.
    try {
      await fs.writeFile(temp, JSON.stringify({ url, type, data: data.toString('base64') }));
      await fs.rename(temp, target);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    return { url, type, data };
  })();

  inFlightIcons.set(key, work);
  try {
    return await work;
  } finally {
    if (inFlightIcons.get(key) === work) {
      inFlightIcons.delete(key);
    }
  }
}

async function storeIconQuietly(installedExtensionId: string, url: string | null | undefined) {
  if (!url) return;
  await storeIcon(installedExtensionId, url).catch((error) => {
    console.warn('[extensions] Could not store the icon for %s:', installedExtensionId, error);
  });
}

/** Returns the cached extension icon from disk, fetching on demand and falling back to stale copy. */
const getInstalledIcon = async (id: string): Promise<StoredIcon> => {
  const installed = await extensionRepositoryRepository.getInstalledExtensionById(id);
  if (!installed) throw new NotFoundError('Installed extension not found');
  const stored = await readStoredIcon(id);
  if (stored && (!installed.icon_url || stored.url === installed.icon_url)) return stored;
  if (!installed.icon_url) throw new NotFoundError('This source has no icon');
  try {
    return await storeIcon(id, installed.icon_url);
  } catch (error) {
    if (stored) return stored;
    throw error instanceof AppError
      ? error
      : new UpstreamError('The source icon could not be fetched');
  }
};

async function removeBundleFile(installedExtensionId: string): Promise<void> {
  const dir = bundleDirPath(installedExtensionId);
  await fs.rm(dir, { recursive: true, force: true });
}

function findListingEntry(
  sources: ExtensionListingEntry[],
  source_key: string,
): ExtensionListingEntry {
  const entry = sources.find((s) => s.source_key === source_key);
  if (!entry) {
    throw new NotFoundError(`Repository listing has no source with key "${source_key}"`);
  }
  return entry;
}

function listingMetadata(entry: ExtensionListingEntry) {
  return {
    api_version: entry.api_version ?? 1,
    kind: entry.kind ?? 'manga',
    content_rating: entry.content_rating ?? null,
    version_code: entry.version_code ?? null,
    description: entry.description ?? null,
    homepage: entry.homepage ?? null,
    icon_url: entry.icon_url ?? null,
  };
}

function assertSupportedApiVersion(entry: ExtensionListingEntry): void {
  const apiVersion = entry.api_version ?? 1;
  if (apiVersion > SUPPORTED_EXTENSION_API_VERSION) {
    throw new ValidationError(
      `"${entry.source_key}" needs extension API version ${apiVersion}, but this version of the app supports up to ${SUPPORTED_EXTENSION_API_VERSION}. Update the app to install it.`,
    );
  }
}

function verifyBundleAgainstListing(entry: ExtensionListingEntry, bundle: Buffer): string {
  const actual = crypto.createHash('sha256').update(bundle).digest('hex');
  if (!entry.bundle) return actual;

  if (bundle.byteLength !== entry.bundle.size) {
    throw new ValidationError(
      `The bundle for "${entry.source_key}" is ${bundle.byteLength} bytes but its listing declares ${entry.bundle.size}. The repository may have been rebuilt without updating its index, or a cache is serving an older copy.`,
    );
  }

  if (actual !== entry.bundle.sha256) {
    throw new ValidationError(
      `The bundle for "${entry.source_key}" does not match the checksum in its listing. Refusing to install it.`,
    );
  }

  return actual;
}

function compareToInstalledVersion(
  entry: ExtensionListingEntry,
  installed: { version: string; version_code: number | null },
): number {
  const parse = (value: string): number | null => {
    const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value.trim());
    if (!match) return null;
    return Number(match[1]) * 1_000_000 + Number(match[2]) * 1_000 + Number(match[3]);
  };

  // Never mix version_code (arbitrary int) with major.minor.patch semver scale.
  if (entry.version_code != null && installed.version_code != null) {
    return entry.version_code - installed.version_code;
  }

  const installedParsed = parse(installed.version);
  if (installedParsed === null) return 0;

  const candidate = parse(entry.version);
  if (candidate === null) return 0;

  return candidate - installedParsed;
}

const failedUpdateVersions = new Map<string, string>();

// Probe getFilters (static data) in a real sandbox and always dispose the child process.
async function smokeTestBundle(
  bundlePath: string,
  entry: ExtensionListingEntry,
): Promise<string | null> {
  let candidate: (Source & { dispose(): void }) | null = null;
  try {
    candidate = spawnSandboxedSource(
      {
        id: entry.source_key,
        name: entry.name,
        lang: entry.lang,
        base_url: entry.base_url,
        isNSFW: entry.isNSFW,
        kind: entry.kind,
      },
      {
        bundlePath,
        allowedNetHosts: entry.allowed_hosts,
        fetchImpl: guardedFetch,
        validateOutboundUrl: async (url: URL) => {
          try {
            await assertPublicHttpUrl(url.href);
            return true;
          } catch {
            return false;
          }
        },
      },
    );

    await candidate.getFilters();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    candidate?.dispose();
  }
}

const installExtension = async (
  repository_id: string,
  source_key: string,
  acknowledgeUnsigned = false,
) => {
  const repository = await extensionRepositoryRepository.getRepositoryById(repository_id);
  if (!repository) {
    throw new NotFoundError('Repository not found');
  }
  if (isApkRepository(repository)) {
    throw new ValidationError(
      repository.format === 'mihon'
        ? "This repository's extensions are installed through the extension engine."
        : 'Anime extensions from Aniyomi repositories need the anime engine, which is not available yet.',
    );
  }

  // Require explicit opt-in for repositories without an operator-trusted signing key.
  const trustedKeys = parseTrustedExtensionSigningKeys(
    process.env.EXTENSION_REPOSITORY_TRUST_KEYS ?? '{}',
  );
  if (!isTrustedRepository(trustedKeys, repository.url) && !acknowledgeUnsigned) {
    throw new AppError(
      `${UNSIGNED_REPOSITORY_ERROR}: this repository does not sign its sources, so nothing verifies who wrote "${source_key}". Confirm to install it anyway.`,
      409,
      'UnsignedRepositoryError',
    );
  }

  // Reserved for built-in/engine-backed source namespaces (Suwayomi, Aniyomi, Torrent, Local).
  const lowerKey = source_key.toLowerCase();
  const reservedPrefixes = [SUWAYOMI_PREFIX, 'aniyomi-', 'torrent-', 'local-'];
  const matchedReserved = reservedPrefixes.find((prefix) => lowerKey.startsWith(prefix));
  if (matchedReserved) {
    throw new ValidationError(`Source keys starting "${matchedReserved}" are reserved`);
  }

  const existing = await extensionRepositoryRepository.getInstalledExtensionByKey(
    repository_id,
    source_key,
  );
  if (existing) {
    throw new DuplicateResourceError('This source is already installed from this repository');
  }

  // Enforce cross-repository uniqueness of source_key (DB constraint is per-repository).
  const allInstalled = await extensionRepositoryRepository.getInstalledExtensions();
  const conflicting = allInstalled.find(
    (row) => row.source_key === source_key && row.repository_id !== repository_id,
  );
  if (conflicting) {
    throw new DuplicateResourceError(
      `Another installed source already provides "${source_key}". Uninstall that one first.`,
    );
  }

  const { sources } = await fetchRepositoryIndex(repository.url);
  const entry = findListingEntry(sources, source_key);
  assertSupportedApiVersion(entry);

  const bundleBuffer = await fetchWithSizeCap(entry.entry_url, MAX_BUNDLE_BYTES);
  const hash = verifyBundleAgainstListing(entry, bundleBuffer);
  verifyTrustedExtensionListing(
    repository.url,
    entry,
    hash,
    bundleBuffer.byteLength,
    parseTrustedExtensionSigningKeys(process.env.EXTENSION_REPOSITORY_TRUST_KEYS ?? '{}'),
  );

  const created = await extensionRepositoryRepository.createInstalledExtension({
    repository_id,
    source_key: entry.source_key,
    name: entry.name,
    lang: entry.lang,
    base_url: entry.base_url,
    is_nsfw: entry.isNSFW,
    allowed_hosts: entry.allowed_hosts,
    version: entry.version,
    entry_url: entry.entry_url,
    source_code_hash: hash,
    ...listingMetadata(entry),
  });

  // Roll back DB row if writing bundle.js fails so no broken extension is left.
  try {
    const dir = await bundleDirFor(created.id);
    await fs.writeFile(path.join(dir, 'bundle.js'), bundleBuffer);
  } catch {
    await extensionRepositoryRepository.deleteInstalledExtension(created.id).catch(() => {});
    await removeBundleFile(created.id);
    throw new UpstreamError(`Could not store the bundle for "${entry.source_key}"`);
  }
  await storeIconQuietly(created.id, entry.icon_url);

  return created;
};

const updateExtension = async (id: string) => {
  const installed = await extensionRepositoryRepository.getInstalledExtensionById(id);
  if (!installed) {
    throw new NotFoundError('Installed extension not found');
  }
  const dir = await bundleDirFor(installed.id);
  const livePath = path.join(dir, 'bundle.js');
  const dirEntries = await fs.readdir(dir).catch(() => [] as string[]);
  const backupNames = dirEntries.filter(
    (name) => name === 'bundle.previous.js' || /^bundle\.prev\.[^/\\]+\.js$/.test(name),
  );
  if (backupNames.length > 0) {
    const live = await fs.readFile(livePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const liveMatches =
      live !== null &&
      crypto.createHash('sha256').update(live).digest('hex') === installed.source_code_hash;

    if (liveMatches) {
      for (const name of backupNames) {
        await fs.rm(path.join(dir, name), { force: true }).catch(() => undefined);
      }
    } else {
      let restored = false;
      for (const name of backupNames) {
        const candidatePath = path.join(dir, name);
        const backup = await fs.readFile(candidatePath).catch(() => null);
        if (
          backup &&
          crypto.createHash('sha256').update(backup).digest('hex') === installed.source_code_hash
        ) {
          await fs.copyFile(candidatePath, livePath);
          restored = true;
          break;
        }
      }
      if (!restored) {
        throw new UpstreamError('Installed extension has an unrecoverable bundle/hash mismatch');
      }
      for (const name of backupNames) {
        await fs.rm(path.join(dir, name), { force: true }).catch(() => undefined);
      }
    }
  }
  const repository = await extensionRepositoryRepository.getRepositoryById(installed.repository_id);
  if (!repository) {
    throw new NotFoundError('Repository not found');
  }

  const { sources } = await fetchRepositoryIndex(repository.url);
  const entry = findListingEntry(sources, installed.source_key);
  assertSupportedApiVersion(entry);

  // Skip versions that already failed verification this run to avoid re-downloading 10MB every cycle.
  if (failedUpdateVersions.get(id) === entry.version) {
    return { installed, changed: false };
  }

  // Never downgrade when a cached/rolled-back index reports an older version.
  if (compareToInstalledVersion(entry, installed) < 0) {
    return { installed, changed: false };
  }

  const bundleBuffer = await fetchWithSizeCap(entry.entry_url, MAX_BUNDLE_BYTES);
  let hash: string;
  try {
    hash = verifyBundleAgainstListing(entry, bundleBuffer);
    verifyTrustedExtensionListing(
      repository.url,
      entry,
      hash,
      bundleBuffer.byteLength,
      parseTrustedExtensionSigningKeys(process.env.EXTENSION_REPOSITORY_TRUST_KEYS ?? '{}'),
    );
  } catch (error) {
    failedUpdateVersions.set(id, entry.version);
    throw error;
  }

  const installedAllowedHosts = installed.allowed_hosts as string[];
  const metadataChanged =
    entry.lang !== installed.lang ||
    entry.base_url !== installed.base_url ||
    entry.isNSFW !== installed.is_nsfw ||
    JSON.stringify(entry.allowed_hosts) !== JSON.stringify(installedAllowedHosts) ||
    (entry.content_rating ?? null) !== (installed.content_rating ?? null) ||
    (entry.kind ?? 'manga') !== (installed.kind ?? 'manga');
  const changed =
    hash !== installed.source_code_hash || entry.version !== installed.version || metadataChanged;
  if (!changed) {
    return { installed, changed: false };
  }

  const runId = crypto.randomBytes(6).toString('hex');
  const stagedPath = path.join(dir, `bundle.next.${runId}.js`);
  const uniqueBackupPath = path.join(dir, `bundle.prev.${runId}.js`);

  // Stage and smoke-test new bundle before swapping over live bundle.js.
  await fs.writeFile(stagedPath, bundleBuffer);

  const smokeTestError = await smokeTestBundle(stagedPath, entry);
  if (smokeTestError) {
    await fs.rm(stagedPath, { force: true });
    failedUpdateVersions.set(id, entry.version);
    throw new UpstreamError(
      `Update for "${installed.source_key}" v${entry.version} failed its load check and was discarded; the installed version is still active. (${smokeTestError})`,
    );
  }

  // Keep backup until DB metadata update commits so bundle/hash never desync.
  let promoted = false;
  let keepBackup = false;
  let updated;
  try {
    await fs.copyFile(livePath, uniqueBackupPath);
    await fs.rename(stagedPath, livePath);
    promoted = true;
    updated = await extensionRepositoryRepository.updateInstalledExtension(id, {
      lang: entry.lang,
      base_url: entry.base_url,
      is_nsfw: entry.isNSFW,
      allowed_hosts: entry.allowed_hosts,
      version: entry.version,
      entry_url: entry.entry_url,
      source_code_hash: hash,
      ...listingMetadata(entry),
    });
  } catch (error) {
    if (promoted) {
      try {
        await fs.copyFile(uniqueBackupPath, livePath);
      } catch (rollbackError) {
        keepBackup = true;
        throw new Error(
          'Extension metadata update failed and the previous bundle could not be restored',
          { cause: rollbackError },
        );
      }
    }
    throw error;
  } finally {
    await fs.rm(stagedPath, { force: true });
    if (!keepBackup) await fs.rm(uniqueBackupPath, { force: true });
  }
  failedUpdateVersions.delete(id);
  if (entry.icon_url && entry.icon_url !== installed.icon_url) {
    await storeIconQuietly(id, entry.icon_url);
  }

  return { installed: updated, changed: true };
};

export interface UpdateCheckResult {
  checked: number;
  updated: string[];
  failed: { source_key: string; reason: string }[];
}

/** Sequentially checks enabled extensions for updates, collecting per-extension failures. */
const checkForUpdates = async (): Promise<UpdateCheckResult> => {
  const installed = await extensionRepositoryRepository.getInstalledExtensions();
  const result: UpdateCheckResult = { checked: 0, updated: [], failed: [] };

  for (const extension of installed) {
    if (!extension.enabled) continue;
    result.checked += 1;

    try {
      const { changed } = await updateExtension(extension.id);
      if (changed) result.updated.push(extension.source_key);
    } catch (error) {
      result.failed.push({
        source_key: extension.source_key,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return result;
};

const deleteInstalledExtension = async (id: string) => {
  const installed = await extensionRepositoryRepository.getInstalledExtensionById(id);
  if (!installed) {
    throw new NotFoundError('Installed extension not found');
  }
  // Delete DB row before files so a failed delete never leaves a dangling row.
  await extensionRepositoryRepository.deleteInstalledExtension(id);
  await removeBundleFile(id);
  failedUpdateVersions.delete(id);
};

const getBundlePath = (installedExtensionId: string): string => {
  return path.join(bundleDirPath(installedExtensionId), 'bundle.js');
};

const extensionRepositoryService = {
  fetchRepositoryIndex,
  addRepository,
  listRepositoriesWithListings,
  refreshRepository,
  deleteRepository,
  installExtension,
  updateExtension,
  checkForUpdates,
  deleteInstalledExtension,
  getBundlePath,
  getInstalledIcon,
  getAllInstalledExtensions: extensionRepositoryRepository.getInstalledExtensions,
};

export default extensionRepositoryService;
