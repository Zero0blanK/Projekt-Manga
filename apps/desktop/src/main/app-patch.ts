/**
 * Incremental app-code patch layer for the packaged desktop app.
 *
 * A full installer carries Electron, a Node 25 binary, native/runtime `node_modules` and
 * ~24 MB of static OCR assets — almost none of which change on typical UI or API releases.
 * When a release's `patch-manifest.json` matches this install's `runtime-manifest.json`
 * (same `runtimeFingerprint`, `platform`, and `arch`), this module downloads ONLY the small
 * verified app-code ZIP into `userData/app-patches/`, wires the shared runtime directories
 * with zero-privilege directory junctions, and activates the patch on restart or quit.
 *
 * Electron-free so the entire flow (ZIP extraction, zip-slip protection, SHA-256 verification,
 * junction linking, activation, and rollback) runs under `node --test`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import yauzl from 'yauzl';

export const PATCH_REPOSITORY = 'Zero0blanK/Projekt-Manga';
export const PATCH_SCHEMA_VERSION = 1;

const PATCH_MANIFEST_TIMEOUT_MS = 10_000;
const PATCH_DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_PATCH_BYTES = 150 * 1024 * 1024;
const MAX_PATCH_ENTRIES = 15_000;
const MAX_PATCH_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ASSET_PATTERN = /^projekt-manga-patch-[0-9A-Za-z._-]+\.zip$/;

/** Compares two SemVer strings (`major.minor.patch[-pre]`). Returns >0 if a > b. */
export function compareSemver(a: string, b: string): number {
  const split = (v: string) => {
    const [core, pre = ''] = v.split('-', 2);
    const nums = core.split('.').map((n) => Number.parseInt(n, 10));
    return { nums, pre };
  };
  const left = split(a);
  const right = split(b);
  for (let i = 0; i < 3; i++) {
    const diff = (left.nums[i] ?? 0) - (right.nums[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre.localeCompare(right.pre);
}

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export interface RuntimeManifest {
  schemaVersion: number;
  version: string;
  runtimeFingerprint: string;
  platform: string;
  arch: string;
  /** Build-time pinned Ed25519 public key (PEM) used to verify patch manifests and startup integrity. */
  patchPublicKeyPem?: string;
}

export interface PatchManifest {
  schemaVersion: number;
  version: string;
  runtimeFingerprint: string;
  platform: string;
  arch: string;
  asset: string;
  sha256: string;
  size: number;
  /** Deterministic SHA-256 over all unpacked regular files (excluding runtime junctions). */
  filesSha256: string;
  /** Base64 Ed25519 signature over the canonical manifest core fields. */
  signature?: string;
}

export interface ActivePatchRecord {
  version: string;
  baseVersion: string;
  runtimeFingerprint: string;
  sha256: string;
  filesSha256: string;
  asset: string;
  size: number;
  signature?: string;
  installedAt: string;
}

function canonicalManifestBytes(
  manifest: Pick<
    PatchManifest,
    | 'schemaVersion'
    | 'version'
    | 'runtimeFingerprint'
    | 'platform'
    | 'arch'
    | 'asset'
    | 'sha256'
    | 'size'
    | 'filesSha256'
  >,
): Buffer {
  return Buffer.from(
    JSON.stringify({
      schemaVersion: manifest.schemaVersion,
      version: manifest.version,
      runtimeFingerprint: manifest.runtimeFingerprint,
      platform: manifest.platform,
      arch: manifest.arch,
      asset: manifest.asset,
      sha256: manifest.sha256,
      size: manifest.size,
      filesSha256: manifest.filesSha256,
    }),
    'utf8',
  );
}

/** Verifies the Ed25519 signature of a patch manifest against the build-time public key.
 * Fails closed whenever no public key is embedded (unsigned builds fall back to full installers). */
export function verifyPatchManifestSignature(
  manifest: Pick<
    PatchManifest,
    | 'schemaVersion'
    | 'version'
    | 'runtimeFingerprint'
    | 'platform'
    | 'arch'
    | 'asset'
    | 'sha256'
    | 'size'
    | 'filesSha256'
    | 'signature'
  >,
  publicKeyPem: string | undefined,
): boolean {
  if (!publicKeyPem || typeof manifest.signature !== 'string' || !manifest.signature) {
    return false;
  }
  try {
    const sigBytes = Buffer.from(manifest.signature, 'base64');
    if (sigBytes.length === 0) return false;
    return crypto.verify(null, canonicalManifestBytes(manifest), publicKeyPem, sigBytes);
  } catch {
    return false;
  }
}

/** Paths wired from the base install by `wireRuntimeLinks` (via junction or fallback copy).
 * Excluded from patch-file hashing so integrity checks match both junction and copy fallback. */
function isRuntimeLinkedRelPath(rel: string): boolean {
  if (
    rel === 'web/node_modules' ||
    rel === 'web/apps/web/node_modules' ||
    rel === 'web/apps/web/public/ocr'
  ) {
    return true;
  }
  if (rel.startsWith('server/node_modules/')) {
    const rest = rel.slice('server/node_modules/'.length);
    const top = rest.split('/')[0];
    return top !== '.prisma' && top !== '@projekt-manga';
  }
  return false;
}

/** Computes the deterministic SHA-256 digest of all regular (non-symlink/non-junction) files
 * under a patch version directory so boot-time integrity checks detect local tampering. */
export function computeInstalledPatchFilesSha256(patchDir: string): string {
  const lines: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(patchDir, full).split(path.sep).join('/');
      if (isRuntimeLinkedRelPath(rel)) continue;
      // Skip symlinks/junctions wired into read-only base resources (node_modules, public/ocr).
      if (entry.isSymbolicLink() || fs.lstatSync(full).isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const digest = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        lines.push(`${rel}\0${digest}\n`);
      }
    }
  };
  walk(patchDir);
  lines.sort();
  const hash = crypto.createHash('sha256');
  for (const line of lines) hash.update(line);
  return hash.digest('hex');
}

export function patchRoot(userDataDir: string): string {
  return path.join(userDataDir, 'app-patches');
}

export function activeRecordPath(userDataDir: string): string {
  return path.join(patchRoot(userDataDir), 'active.json');
}

export function patchVersionDir(userDataDir: string, version: string): string {
  if (!VERSION_PATTERN.test(version)) {
    throw new Error(`Invalid patch version: ${version}`);
  }
  return path.join(patchRoot(userDataDir), 'versions', version);
}

/** Reads `resources/runtime-manifest.json`, or returns null for unpackaged / legacy builds. */
export function readRuntimeManifest(resourcesPath: string): RuntimeManifest | null {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(resourcesPath, 'runtime-manifest.json'), 'utf8'),
    ) as Partial<RuntimeManifest>;
    if (
      raw.schemaVersion !== PATCH_SCHEMA_VERSION ||
      typeof raw.version !== 'string' ||
      !VERSION_PATTERN.test(raw.version) ||
      typeof raw.runtimeFingerprint !== 'string' ||
      !SHA256_PATTERN.test(raw.runtimeFingerprint) ||
      typeof raw.platform !== 'string' ||
      typeof raw.arch !== 'string'
    ) {
      return null;
    }
    return {
      schemaVersion: raw.schemaVersion,
      version: raw.version,
      runtimeFingerprint: raw.runtimeFingerprint,
      platform: raw.platform,
      arch: raw.arch,
      ...(typeof raw.patchPublicKeyPem === 'string' && raw.patchPublicKeyPem.trim()
        ? { patchPublicKeyPem: raw.patchPublicKeyPem.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Returns the active patch record if it matches the currently installed base runtime,
 * satisfies SemVer upgrade & Ed25519 signature checks, and passes boot-time integrity
 * verification over its unpacked files. Automatically rolls back tampered/stale patches.
 */
export function readActivePatch(
  userDataDir: string,
  baseManifest: RuntimeManifest | null,
): ActivePatchRecord | null {
  const recordFile = activeRecordPath(userDataDir);
  if (!fs.existsSync(recordFile)) return null;

  let raw: Partial<ActivePatchRecord>;
  try {
    raw = JSON.parse(fs.readFileSync(recordFile, 'utf8')) as Partial<ActivePatchRecord>;
  } catch {
    rollbackActivePatch(userDataDir);
    return null;
  }

  if (
    !baseManifest ||
    typeof raw.version !== 'string' ||
    !VERSION_PATTERN.test(raw.version) ||
    compareSemver(raw.version, baseManifest.version) <= 0 ||
    raw.baseVersion !== baseManifest.version ||
    raw.runtimeFingerprint !== baseManifest.runtimeFingerprint ||
    typeof raw.sha256 !== 'string' ||
    !SHA256_PATTERN.test(raw.sha256) ||
    typeof raw.filesSha256 !== 'string' ||
    !SHA256_PATTERN.test(raw.filesSha256) ||
    typeof raw.asset !== 'string' ||
    !ASSET_PATTERN.test(raw.asset) ||
    typeof raw.size !== 'number' ||
    !Number.isInteger(raw.size) ||
    raw.size <= 0
  ) {
    // Base app changed (e.g. user ran a newer full installer) or record is invalid.
    rollbackActivePatch(userDataDir);
    pruneUnusedPatches(userDataDir, null);
    return null;
  }

  // Re-verify Ed25519 signature against the read-only signed runtime manifest on every boot.
  const signatureValid = verifyPatchManifestSignature(
    {
      schemaVersion: baseManifest.schemaVersion,
      version: raw.version,
      runtimeFingerprint: raw.runtimeFingerprint,
      platform: baseManifest.platform,
      arch: baseManifest.arch,
      asset: raw.asset,
      sha256: raw.sha256,
      size: raw.size,
      filesSha256: raw.filesSha256,
      signature: raw.signature,
    },
    baseManifest.patchPublicKeyPem,
  );
  if (!signatureValid) {
    rollbackActivePatch(userDataDir);
    return null;
  }

  const dir = patchVersionDir(userDataDir, raw.version);
  const apiEntry = path.join(dir, 'server', 'dist', 'server.js');
  const webEntry = path.join(dir, 'web', 'apps', 'web', 'server.js');
  if (!fs.existsSync(apiEntry) || !fs.existsSync(webEntry)) {
    rollbackActivePatch(userDataDir);
    return null;
  }

  // Re-hash every unpacked regular file on boot to detect local `%APPDATA%` tampering.
  try {
    if (computeInstalledPatchFilesSha256(dir) !== raw.filesSha256) {
      rollbackActivePatch(userDataDir);
      return null;
    }
  } catch {
    rollbackActivePatch(userDataDir);
    return null;
  }

  return {
    version: raw.version,
    baseVersion: raw.baseVersion,
    runtimeFingerprint: raw.runtimeFingerprint,
    sha256: raw.sha256,
    filesSha256: raw.filesSha256,
    asset: raw.asset,
    size: raw.size,
    ...(typeof raw.signature === 'string' ? { signature: raw.signature } : {}),
    installedAt: typeof raw.installedAt === 'string' ? raw.installedAt : '',
  };
}

/** Activates a staged patch atomically by updating `active.json`. */
export function activateStagedPatch(userDataDir: string, record: ActivePatchRecord): void {
  const root = patchRoot(userDataDir);
  fs.mkdirSync(root, { recursive: true });
  const target = activeRecordPath(userDataDir);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, target);
}

/** Disables the active patch so the app boots from its bundled base resources. */
export function rollbackActivePatch(userDataDir: string): void {
  try {
    fs.rmSync(activeRecordPath(userDataDir), { force: true });
  } catch {
    // Best-effort rollback.
  }
}

/** Removes unused patch version folders (best-effort; ignores locked handles). */
export function pruneUnusedPatches(userDataDir: string, keepVersion: string | null): void {
  const versionsDir = path.join(patchRoot(userDataDir), 'versions');
  if (!fs.existsSync(versionsDir)) return;
  try {
    for (const entry of fs.readdirSync(versionsDir, { withFileTypes: true })) {
      if (keepVersion && entry.name === keepVersion) continue;
      fs.rmSync(path.join(versionsDir, entry.name), { recursive: true, force: true });
    }
  } catch {
    // A still-running old process may hold a handle; next launch will clean it up.
  }
}

function patchManifestUrl(version: string): string {
  return `https://github.com/${PATCH_REPOSITORY}/releases/download/v${version}/patch-manifest.json`;
}

function patchAssetUrl(version: string, asset: string): string {
  return `https://github.com/${PATCH_REPOSITORY}/releases/download/v${version}/${asset}`;
}

async function fetchFollowAllowed(
  url: string,
  timeoutMs: number,
  fetchFn: typeof globalThis.fetch,
): Promise<Response> {
  let current = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (current.protocol !== 'https:' || !ALLOWED_DOWNLOAD_HOSTS.has(current.hostname)) {
      throw new Error(`Refusing patch download from disallowed host: ${current.hostname}`);
    }
    const response = await fetchFn(current.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error(`Redirect without location (HTTP ${response.status})`);
      current = new URL(location, current);
      continue;
    }
    return response;
  }
  throw new Error('Too many redirects while downloading patch');
}

/**
 * Fetches `patch-manifest.json` for `version` and returns it ONLY when it strictly matches
 * `baseManifest` (`runtimeFingerprint`, `platform`, `arch`). Returns null when unavailable
 * or incompatible so the updater falls back cleanly to the full installer.
 */
export async function fetchPatchManifest(
  version: string,
  baseManifest: RuntimeManifest,
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
): Promise<PatchManifest | null> {
  if (!VERSION_PATTERN.test(version)) return null;
  // SemVer downgrade protection: never apply a patch equal to or older than the base runtime.
  if (compareSemver(version, baseManifest.version) <= 0) return null;
  // Fail closed when no build-time Ed25519 signing key is embedded (fall back to full installer).
  if (!baseManifest.patchPublicKeyPem) return null;
  try {
    const response = await fetchFollowAllowed(
      patchManifestUrl(version),
      PATCH_MANIFEST_TIMEOUT_MS,
      fetchFn,
    );
    if (!response.ok) return null;
    const text = await response.text();
    if (text.length > MAX_MANIFEST_BYTES) return null;
    const raw = JSON.parse(text) as Partial<PatchManifest>;
    if (
      raw.schemaVersion !== PATCH_SCHEMA_VERSION ||
      raw.version !== version ||
      raw.runtimeFingerprint !== baseManifest.runtimeFingerprint ||
      raw.platform !== baseManifest.platform ||
      raw.arch !== baseManifest.arch ||
      typeof raw.asset !== 'string' ||
      !ASSET_PATTERN.test(raw.asset) ||
      typeof raw.sha256 !== 'string' ||
      !SHA256_PATTERN.test(raw.sha256.toLowerCase()) ||
      typeof raw.filesSha256 !== 'string' ||
      !SHA256_PATTERN.test(raw.filesSha256.toLowerCase()) ||
      typeof raw.size !== 'number' ||
      !Number.isInteger(raw.size) ||
      raw.size <= 0 ||
      raw.size > MAX_PATCH_BYTES ||
      typeof raw.signature !== 'string' ||
      !raw.signature
    ) {
      return null;
    }
    const parsed: PatchManifest = {
      schemaVersion: raw.schemaVersion,
      version: raw.version,
      runtimeFingerprint: raw.runtimeFingerprint,
      platform: raw.platform,
      arch: raw.arch,
      asset: raw.asset,
      sha256: raw.sha256.toLowerCase(),
      size: raw.size,
      filesSha256: raw.filesSha256.toLowerCase(),
      signature: raw.signature,
    };
    if (!verifyPatchManifestSignature(parsed, baseManifest.patchPublicKeyPem)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Maps ZIP entry paths into the unpacked patch directory, guarding against zip-slip. */
function resolveEntryDestination(unpackedRoot: string, entryName: string): string | null {
  if (!entryName || entryName.endsWith('/')) return null;
  if (entryName.includes('\\') || entryName.startsWith('/') || /^[a-zA-Z]:/.test(entryName)) {
    throw new Error(`Unsafe patch entry path: ${entryName}`);
  }
  const segments = entryName.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`Unsafe patch entry traversal: ${entryName}`);
  }

  let mapped = entryName;
  if (entryName.startsWith('server/prisma-client/')) {
    mapped = `server/node_modules/.prisma/client/${entryName.slice('server/prisma-client/'.length)}`;
  } else if (entryName.startsWith('server/extensions/')) {
    mapped = `server/node_modules/@projekt-manga/extensions/${entryName.slice('server/extensions/'.length)}`;
  }

  const rootResolved = path.resolve(unpackedRoot);
  const destination = path.resolve(rootResolved, mapped);
  if (!destination.startsWith(`${rootResolved}${path.sep}`)) {
    throw new Error(`Patch entry escapes destination: ${entryName}`);
  }
  return destination;
}

function extractPatchZip(zipPath: string, destinationRoot: string): Promise<void> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        reject(openErr ?? new Error('Could not open patch archive'));
        return;
      }

      let failed = false;
      const fail = (error: unknown) => {
        if (failed) return;
        failed = true;
        try {
          zipfile.close();
        } catch {
          // Ignore close errors.
        }
        reject(error);
      };

      zipfile.on('error', fail);
      zipfile.on('end', () => {
        if (!failed) resolve();
      });

      let entryCount = 0;
      let totalUncompressed = 0;

      zipfile.on('entry', (entry) => {
        if (failed) return;
        entryCount++;
        if (entryCount > MAX_PATCH_ENTRIES) {
          fail(new Error(`Patch archive exceeded maximum entry limit (${MAX_PATCH_ENTRIES})`));
          return;
        }
        // Reject UNIX symlinks and special device/FIFO/socket entries (allow only regular files, dirs, or 0/MS-DOS).
        const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000) {
          fail(new Error(`Special file entry not allowed in patch: ${entry.fileName}`));
          return;
        }

        let target: string | null;
        try {
          target = resolveEntryDestination(destinationRoot, entry.fileName);
        } catch (error) {
          fail(error);
          return;
        }
        if (!target) {
          zipfile.readEntry();
          return;
        }

        zipfile.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr || !readStream) {
            fail(streamErr ?? new Error(`Could not read patch entry ${entry.fileName}`));
            return;
          }
          fs.mkdirSync(path.dirname(target!), { recursive: true });
          const writeStream = fs.createWriteStream(target!, { flags: 'wx' });
          readStream.on('data', (chunk: Buffer) => {
            totalUncompressed += chunk.length;
            if (totalUncompressed > MAX_PATCH_UNCOMPRESSED_BYTES) {
              readStream.destroy();
              writeStream.destroy();
              fail(new Error('Patch archive exceeded maximum uncompressed size limit'));
            }
          });
          readStream.on('error', fail);
          writeStream.on('error', fail);
          writeStream.on('finish', () => {
            if (!failed) zipfile.readEntry();
          });
          readStream.pipe(writeStream);
        });
      });

      zipfile.readEntry();
    });
  });
}

function linkDirectory(targetDir: string, linkPath: string): void {
  if (!fs.existsSync(targetDir)) return;
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  if (fs.existsSync(linkPath)) {
    fs.rmSync(linkPath, { recursive: true, force: true });
  }
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    fs.symlinkSync(path.resolve(targetDir), linkPath, type);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP' || code === 'EXDEV') {
      // Fallback for restricted tokens or filesystems without directory junctions (e.g. exFAT):
      // copy locally from the already-installed base app (still zero extra network bytes).
      fs.cpSync(path.resolve(targetDir), linkPath, { recursive: true });
      return;
    }
    throw error;
  }
}

/**
 * Wires the rarely-changing runtime `node_modules` and static OCR directory from the
 * installed base app into the unpacked patch tree via zero-privilege directory junctions.
 */
function wireRuntimeLinks(resourcesPath: string, unpackedRoot: string): void {
  const baseServerModules = path.join(resourcesPath, 'server', 'node_modules');
  const patchServerModules = path.join(unpackedRoot, 'server', 'node_modules');
  if (fs.existsSync(baseServerModules)) {
    fs.mkdirSync(patchServerModules, { recursive: true });
    for (const entry of fs.readdirSync(baseServerModules, { withFileTypes: true })) {
      // `.prisma` and `@projekt-manga` come fresh from the patch archive.
      if (entry.name === '.prisma' || entry.name === '@projekt-manga') continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      linkDirectory(
        path.join(baseServerModules, entry.name),
        path.join(patchServerModules, entry.name),
      );
    }
  }

  linkDirectory(
    path.join(resourcesPath, 'web', 'node_modules'),
    path.join(unpackedRoot, 'web', 'node_modules'),
  );
  linkDirectory(
    path.join(resourcesPath, 'web', 'apps', 'web', 'node_modules'),
    path.join(unpackedRoot, 'web', 'apps', 'web', 'node_modules'),
  );
  linkDirectory(
    path.join(resourcesPath, 'web', 'apps', 'web', 'public', 'ocr'),
    path.join(unpackedRoot, 'web', 'apps', 'web', 'public', 'ocr'),
  );
}

export interface StagePatchOptions {
  manifest: PatchManifest;
  resourcesPath: string;
  userDataDir: string;
  baseVersion: string;
  onProgress?: (percent: number) => void;
  fetchFn?: typeof globalThis.fetch;
}

/**
 * Downloads, SHA-256 verifies, unpacks, and runtime-links an incremental app-code patch
 * into `userData/app-patches/versions/<version>/` without activating it yet.
 */
export async function downloadAndStagePatch(
  options: StagePatchOptions,
): Promise<ActivePatchRecord> {
  const { manifest, resourcesPath, userDataDir, baseVersion, onProgress } = options;
  const fetchFn = options.fetchFn ?? globalThis.fetch;

  const stagingDir = path.join(
    patchRoot(userDataDir),
    'staging',
    `${manifest.version}-${Date.now()}`,
  );
  const zipPath = path.join(stagingDir, manifest.asset);
  const unpackedDir = path.join(stagingDir, 'unpacked');

  await fsp.mkdir(stagingDir, { recursive: true });
  try {
    const response = await fetchFollowAllowed(
      patchAssetUrl(manifest.version, manifest.asset),
      PATCH_DOWNLOAD_TIMEOUT_MS,
      fetchFn,
    );
    if (!response.ok || !response.body) {
      throw new Error(`Patch download failed (HTTP ${response.status})`);
    }

    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(zipPath, { flags: 'wx' });
    let writeError: Error | null = null;
    out.on('error', (err) => {
      writeError = err;
    });
    let received = 0;

    const reader = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
    for await (const chunk of reader) {
      if (writeError) throw writeError;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      received += buf.length;
      if (received > manifest.size) {
        out.destroy();
        throw new Error('Patch download exceeded expected size');
      }
      hash.update(buf);
      if (!out.write(buf)) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            out.off('error', onErr);
            resolve();
          };
          const onErr = (err: Error) => {
            out.off('drain', onDrain);
            reject(err);
          };
          out.once('drain', onDrain);
          out.once('error', onErr);
        });
      }
      onProgress?.(Math.min(99, Math.round((received / manifest.size) * 100)));
    }
    if (writeError) throw writeError;
    await new Promise<void>((resolve, reject) => {
      out.once('error', reject);
      out.end(() => resolve());
    });

    if (received !== manifest.size) {
      throw new Error(`Patch download truncated (${received} of ${manifest.size} bytes)`);
    }
    const actualSha = hash.digest('hex');
    if (actualSha !== manifest.sha256) {
      throw new Error('Patch checksum verification failed');
    }

    await extractPatchZip(zipPath, unpackedDir);
    if (computeInstalledPatchFilesSha256(unpackedDir) !== manifest.filesSha256) {
      throw new Error('Patch unpacked files integrity verification failed');
    }
    wireRuntimeLinks(resourcesPath, unpackedDir);

    const apiEntry = path.join(unpackedDir, 'server', 'dist', 'server.js');
    const webEntry = path.join(unpackedDir, 'web', 'apps', 'web', 'server.js');
    if (!fs.existsSync(apiEntry) || !fs.existsSync(webEntry)) {
      throw new Error('Patch archive is missing required server or web entrypoints');
    }

    const finalDir = patchVersionDir(userDataDir, manifest.version);
    await fsp.mkdir(path.dirname(finalDir), { recursive: true });
    await fsp.rm(finalDir, { recursive: true, force: true });
    await fsp.rename(unpackedDir, finalDir);
    onProgress?.(100);

    return {
      version: manifest.version,
      baseVersion,
      runtimeFingerprint: manifest.runtimeFingerprint,
      sha256: manifest.sha256,
      filesSha256: manifest.filesSha256,
      asset: manifest.asset,
      size: manifest.size,
      ...(manifest.signature ? { signature: manifest.signature } : {}),
      installedAt: new Date().toISOString(),
    };
  } finally {
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
