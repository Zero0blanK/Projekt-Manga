import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import axios from 'axios';
// The `/sandbox` subpath — see the note in sandboxedSourceRegistry.service.ts.
import { spawnSandboxedSource } from '@projekt-manga/extensions/sandbox';
import type { Source } from '@projekt-manga/types';
import { SUWAYOMI_PREFIX } from './suwayomi/source.js';
import { syncEngineRepositoriesQuietly } from './engineRepositorySync.service.js';
import { repositoryNameFromUrl } from '../utils/repositoryName.js';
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
  apkRepositoryIndexSchema,
  apkIndexFormat,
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
import {
  isTrustedRepository,
  parseTrustedExtensionSigningKeys,
  verifyTrustedExtensionListing,
} from '../utils/extensionSignature.js';

/** Repo indexes and source bundles are both fetched from a URL the user typed in — same
 * SSRF exposure as the existing image-proxy/thumbnail-sync code, guarded the same way. */
// A listing is metadata, not a payload; 8MB still fits the largest Mihon indexes (over a
// thousand packages) that the one repository list now accepts.
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 10 * 1024 * 1024; // 10MB — generous for a bundled scraper, not for a full app

function resolveBundlesDir(): string {
  return (
    process.env.EXTENSION_BUNDLES_DIR || path.join(process.cwd(), 'data', 'installed-extensions')
  );
}

/** Installed extension ids are cuids the server generates. */
const INSTALLED_EXTENSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The folder for one installed extension's bundle and icon. Ids come from the database, but
 * the check keeps a bad one from ever naming a path outside the bundles folder.
 */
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
    // Validates the address every hop actually connects to, which beforeRedirect
    // (hostname only) and a pre-flight DNS check (TOCTOU) both miss.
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

/** Whether a repository lists Android packages for an engine, not the app's own sources. */
const isApkRepository = (repository: { format?: string | null }) =>
  repository.format === 'mihon' || repository.format === 'aniyomi';

interface FetchedIndex {
  /** Which runtime the listed extensions need; see extension_repository.format. */
  format: ExtensionRepositoryFormat;
  /** How the repository describes itself, flattened to what the columns hold. Every field
   * is null when it publishes no `repository` block, or omits that field. */
  repository: RepositoryMetadataInput;
  sources: ExtensionListingEntry[];
}

/**
 * Makes a URL the CDN in front of it has to treat as new.
 *
 * Repository indexes are static files behind a cache (GitHub's raw host uses
 * `max-age=300`), so a plain re-request can return a stale index. Passive listing tolerates
 * that; an explicit "Refresh" must not. A unique query string reliably reaches the origin,
 * whereas a client `Cache-Control: no-cache` is advisory and CDNs may ignore it.
 */
function withCacheBuster(url: string): string {
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}_=${Date.now()}`;
}

/** Fetches and validates a repository's index — never trusted as-is, always re-parsed
 * against the schema regardless of what a previous fetch returned. */
const fetchRepositoryIndex = async (
  url: string,
  options: { bustCache?: boolean } = {},
): Promise<FetchedIndex> => {
  let raw: Buffer;
  try {
    raw = await fetchWithSizeCap(options.bustCache ? withCacheBuster(url) : url, MAX_INDEX_BYTES);
  } catch (error) {
    // The underlying message can name resolved addresses or local paths; a client only
    // needs to tell "not allowed" from "didn't answer".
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

  // A bare array is a Mihon or Aniyomi index: Android packages for an engine to run. Only
  // its shape is checked here; the engine reads it properly when it gets the repository.
  if (Array.isArray(parsedJson)) {
    const apks = apkRepositoryIndexSchema.safeParse(parsedJson);
    if (!apks.success) {
      throw new ValidationError(
        "This doesn't look like an extension repository: its list has no extension packages",
      );
    }
    return {
      format: apkIndexFormat(apks.data),
      repository: {
        name: repositoryNameFromUrl(url),
        badge_label: null,
        description: null,
        website: null,
      },
      sources: [],
    };
  }

  const result = extensionRepositoryIndexSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new ValidationError(
      `Repository index does not match the expected shape: ${result.error.message}`,
    );
  }

  // Checked before anything reads a single entry: a newer format may have redefined the
  // fields below, so parsing them as though nothing changed is the one outcome the version
  // exists to prevent.
  const formatVersion = result.data.format_version ?? 1;
  if (formatVersion > SUPPORTED_INDEX_FORMAT_VERSION) {
    throw new ValidationError(
      `This repository uses index format ${formatVersion}, but this version of the app only understands up to ${SUPPORTED_INDEX_FORMAT_VERSION}. Update the app to add it.`,
    );
  }

  const published = result.data.repository;
  return {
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

/** A Mihon or Aniyomi repository's packages, read through the same guarded fetch. */
export const fetchApkIndex = async (url: string) => {
  let raw: Buffer;
  try {
    raw = await fetchWithSizeCap(url, MAX_INDEX_BYTES);
  } catch {
    throw new UpstreamError('Could not fetch the repository index');
  }
  const parsed = apkRepositoryIndexSchema.safeParse(
    (() => {
      try {
        return JSON.parse(raw.toString('utf-8'));
      } catch {
        return null;
      }
    })(),
  );
  if (!parsed.success) throw new ValidationError('The repository index is not an APK index');
  return parsed.data;
};

const addRepository = async (url: string) => {
  const existing = await extensionRepositoryRepository.getRepositoryByUrl(url);
  if (existing) {
    throw new DuplicateResourceError('This repository has already been added');
  }

  // Fetching now (rather than only when first listed) fails loudly at add-time if the
  // URL doesn't actually serve a valid index, instead of silently storing a dead repo.
  const { repository, format } = await fetchRepositoryIndex(url);

  // Stored so the UI can show the repository's own name rather than a raw githubusercontent
  // URL. Null when the repository publishes none; the panel already falls back to the URL.
  const created = await extensionRepositoryRepository.createRepository(url, repository, format);
  // Saved whether or not the engine is installed; it gets the repository once it runs.
  if (format === 'mihon') await syncEngineRepositoriesQuietly();
  return created;
};

/**
 * Gives installed sources the icon their repository now publishes.
 *
 * Install and update record the listing's icon, but a repository can add or replace one
 * (say a placeholder .svg with the site's logo as .png) without a new version, and then
 * nothing ever updates the source again, leaving it on a missing or dead link. Only the icon
 * changes, only from the source's own repository, and a listing without an icon never clears
 * one. Best effort: a listing is still shown if this fails.
 */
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
  // Rows added before names were derived (and any index that publishes none) get one here.
  const repositories = stored.map((repository) => ({
    ...repository,
    name: repository.name ?? repositoryNameFromUrl(repository.url),
  }));
  return await Promise.all(
    repositories.map(async (repository) => {
      // The engine lists an APK repository's extensions itself (Discover's engine
      // section), so its index isn't fetched on every listing.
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
  // A refresh is also when a repository that has been renamed — or that only started
  // publishing a name — gets picked up, so the stored metadata follows the listing.
  //
  // Cache-busted, unlike the passive listing: this is the explicit "check now" path, and
  // without it a publisher who just pushed keeps being shown the pre-push index for the
  // life of the CDN's cache no matter how many times they press it.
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
  // Cascades installed_extensions via the FK. Done before the bundles are removed for the
  // same reason as deleteInstalledExtension: a failure here would otherwise leave rows
  // whose bundles no longer exist, and a stranded directory is the cheaper of the two.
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

/** Matches the repository build's own cap: anything bigger is a mistake, not an icon. */
const MAX_ICON_BYTES = 512 * 1024;
const ICON_FILE = 'icon.json';

/** A source's icon as stored beside its bundle, so Discover shows it without a network. */
export interface StoredIcon {
  /** The listing's icon_url these bytes came from; a different one means they are stale. */
  url: string;
  type: string;
  data: Buffer;
}

/**
 * The image type of an icon, read from its bytes. The upstream Content-Type is whatever the
 * repository's host says, so it is never trusted; anything that is not an image is refused.
 */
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

/** Downloads an icon and stores it beside the bundle, replacing any earlier one. */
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
    // Written whole to a unique temp file and renamed into place so concurrent icon
    // requests never collide on a shared .tmp filename.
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

/** Best effort: a source still installs and updates when its icon cannot be fetched. */
async function storeIconQuietly(installedExtensionId: string, url: string | null | undefined) {
  if (!url) return;
  await storeIcon(installedExtensionId, url).catch((error) => {
    console.warn('[extensions] Could not store the icon for %s:', installedExtensionId, error);
  });
}

/**
 * The installed source's icon, from disk. Sources installed before icons were stored, or
 * whose repository has since changed the icon, get it downloaded here on first use; when
 * that fails (offline, say) an older stored copy is still better than none.
 */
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

/**
 * The listing fields a repository may or may not publish, flattened to what the columns
 * hold. Shared by install and update so the two can't capture different subsets — a source
 * that gained an icon on update should show one, not keep the null it installed with.
 */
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

/**
 * Refuses a source built against a contract this app cannot drive.
 *
 * Checked at install and update rather than filtered out of the listing, so the user gets
 * "this needs a newer app" instead of a source that silently isn't there.
 */
function assertSupportedApiVersion(entry: ExtensionListingEntry): void {
  const apiVersion = entry.api_version ?? 1;
  if (apiVersion > SUPPORTED_EXTENSION_API_VERSION) {
    throw new ValidationError(
      `"${entry.source_key}" needs extension API version ${apiVersion}, but this version of the app supports up to ${SUPPORTED_EXTENSION_API_VERSION}. Update the app to install it.`,
    );
  }
}

/**
 * Checks downloaded bytes against the hash and size the listing declared, and returns the
 * hash so the caller can store it without paying for a second pass over the same buffer.
 *
 * Without the check the app hashes whatever arrived and stores *that* as the source of
 * truth, so a stale CDN copy or a truncated download installs cleanly and its wrong hash
 * silently becomes the baseline every future update is compared against.
 *
 * The hash is computed even when the listing declares none, because it is stored either
 * way — there is nothing to save by skipping it.
 *
 * Size is checked first only because it gives the clearer message of the two; a mismatch in
 * either is refused the same way.
 */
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

/**
 * Orders two versions of the same source.
 *
 * Prefers `version_code` when *both* sides have one (the publisher's own ordering).
 * Otherwise compares `major.minor.patch` numerically; string inequality has no ordering and
 * would let an older listing read as an update.
 *
 * The two scales are never mixed, hence taking the installed row rather than its version
 * string: `version_code` is a publisher-chosen counter (any non-negative int), while a
 * parsed version sits on a major*1e6 + minor*1e3 + patch scale, so comparing across them
 * would misreport upgrades as downgrades.
 *
 * Returns a positive number when `entry` is newer than the installed row, 0 when they are the
 * same, negative when it is older, and 0 for anything unparseable so that an odd version
 * string falls through to the hash comparison rather than being treated as a downgrade.
 */
function compareToInstalledVersion(
  entry: ExtensionListingEntry,
  installed: { version: string; version_code: number | null },
): number {
  const parse = (value: string): number | null => {
    const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value.trim());
    if (!match) return null;
    return Number(match[1]) * 1_000_000 + Number(match[2]) * 1_000 + Number(match[3]);
  };

  // Both sides, or neither — a code on only one side says nothing about ordering.
  if (entry.version_code != null && installed.version_code != null) {
    return entry.version_code - installed.version_code;
  }

  const installedParsed = parse(installed.version);
  if (installedParsed === null) return 0;

  const candidate = parse(entry.version);
  if (candidate === null) return 0;

  return candidate - installedParsed;
}

/**
 * Versions that failed their smoke test, per installed extension.
 *
 * Kept in memory, not in a column: the periodic update check that would otherwise loop
 * runs in this same process. A restart retries a known-bad version once more.
 */
const failedUpdateVersions = new Map<string, string>();

/**
 * Loads a staged bundle in a real sandbox and calls one cheap method.
 *
 * Returns null when it works, or a short reason when it doesn't. `getFilters` is the probe
 * because it is in the runner's allowlist and is the one method sources answer from static
 * data — `fetchManga` would put an upstream site's availability in the path of our own
 * update check, so a site being down would look like a bad bundle.
 *
 * Merely loading is most of the value: the runner rejects a bundle that isn't an ES module
 * or doesn't default-export something with a `fetchManga` function.
 */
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
    // Always disposed: a probe process left running would leak one child per update check.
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

  // Without an operator-trusted key the bundle checksum comes from the same index that lists
  // the bundle, so it proves nothing about who wrote the code. Installing is still allowed,
  // but only on the caller's explicit say-so.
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

  // The unique constraint is on (repository_id, source_key), so the database is perfectly
  // happy to store the same key twice from two different repositories — and then
  // getInstalledSandboxedSources() has to drop one of them, leaving a source the user
  // installed, sees listed as installed, and that silently never loads. Discover disables
  // the button for this case (CatalogEntry.conflictsWithInstalled), but the two entries sit
  // under different per-repository busy keys, so a quick pair of clicks still gets here —
  // and a direct API call always could. Refusing with a reason beats installing something
  // inert.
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

  // The bundle directory is keyed by the row's id, so the row has to exist first. That
  // leaves a window where a failed write would strand a row pointing at a bundle that was
  // never written — an extension the app lists, spawns, and fails on every call. Undo the
  // row rather than leave it.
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

  // Checked before the bundle is fetched: a version that already failed its smoke test
  // this run is not retried at all. Without this the periodic check re-downloads (up to
  // 10MB) and re-spawns the same broken bundle every cycle.
  if (failedUpdateVersions.get(id) === entry.version) {
    return { installed, changed: false };
  }

  // An "update" that moves backwards is not one. The checks below treat any difference as a
  // change, so without this a repository that rolled its listing back — or briefly served an
  // older index from a cache — would quietly downgrade a working source, and the periodic
  // check would keep doing it. Staying put is always the safe read of a lower version.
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
    // Remembered for the same reason a failed smoke test is: a repository whose listing
    // disagrees with its own bundle stays that way until someone republishes it, so
    // without this the periodic check re-downloads up to 10MB of it on every cycle.
    failedUpdateVersions.set(id, entry.version);
    throw error;
  }

  // A repo widening this source's network allowlist without touching the bundle code at
  // all is exactly as worth surfacing as a code change — arguably more so, since it's
  // invisible in a hash diff. Any declared-metadata drift counts as "changed" here, not
  // just the bundle itself.
  const installedAllowedHosts = installed.allowed_hosts as string[];
  const metadataChanged =
    entry.lang !== installed.lang ||
    entry.base_url !== installed.base_url ||
    entry.isNSFW !== installed.is_nsfw ||
    JSON.stringify(entry.allowed_hosts) !== JSON.stringify(installedAllowedHosts) ||
    // A source moving between safe/mixed/nsfw changes how it is presented to the user, so
    // it belongs in the same "declared metadata drifted" bucket as the allowlist widening
    // above rather than waiting for a code change to carry it across.
    // Both sides normalised: the column is nullable, and a row written before it existed
    // reads back as null, so comparing an absent listing field against it directly would
    // report drift on every check forever.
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

  /**
   * Staged promotion rather than an in-place overwrite: the new bundle is written beside
   * the live one, loaded in a real sandbox, and only promoted once it answers, so a bad
   * upstream publish cannot break a working source.
   */
  await fs.writeFile(stagedPath, bundleBuffer);

  const smokeTestError = await smokeTestBundle(stagedPath, entry);
  if (smokeTestError) {
    // The live bundle was never touched, so the previously-working version keeps serving.
    await fs.rm(stagedPath, { force: true });
    failedUpdateVersions.set(id, entry.version);
    throw new UpstreamError(
      `Update for "${installed.source_key}" v${entry.version} failed its load check and was discarded; the installed version is still active. (${smokeTestError})`,
    );
  }

  // Keep the previous verified bundle until the metadata commit succeeds. Otherwise a
  // database failure leaves the new bytes paired with the old hash and disables a source.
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

/**
 * Checks every installed extension for a new version and applies what passes its smoke
 * test.
 *
 * Sequential, not parallel: each update may spawn a sandbox child for its smoke test, so
 * many sources must not mean many concurrent Node processes. Failures are collected rather
 * than thrown so one unreachable repository does not stop the others being checked.
 */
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
  // Row first, then the bytes. The other order leaves a row pointing at a bundle that is
  // already gone if the delete fails — an extension the app lists, spawns and fails on
  // every call, which is the same broken state install() goes out of its way to avoid. A
  // failure after this point only leaks a directory, which nothing reads.
  await extensionRepositoryRepository.deleteInstalledExtension(id);
  await removeBundleFile(id);
  // Otherwise this grows for the life of the process, and a reinstall that happened to be
  // handed the same row id would inherit a "this version is broken" verdict about a
  // bundle that is no longer installed.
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
