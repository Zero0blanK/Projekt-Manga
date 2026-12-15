import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Pinned Node >= 25 runtime required for `--allow-net` sandbox enforcement. */
export const NODE_VERSION = '25.9.0';

const BASE_URL = `https://nodejs.org/dist/v${NODE_VERSION}`;

function platformTriple(platform = process.platform, arch = process.arch) {
  const os = { win32: 'win', darwin: 'darwin', linux: 'linux' }[platform];
  if (!os) throw new Error(`No official Node build for platform "${platform}"`);

  const cpu = { x64: 'x64', arm64: 'arm64' }[arch];
  if (!cpu) throw new Error(`No official Node build for architecture "${arch}"`);

  return { name: `node-v${NODE_VERSION}-${os}-${cpu}`, ext: os === 'win' ? 'zip' : 'tar.gz' };
}

function binaryWithin(dir, platform = process.platform) {
  return platform === 'win32' ? path.join(dir, 'node.exe') : path.join(dir, 'bin', 'node');
}

// Use Windows' System32 bsdtar directly; Git Bash's GNU tar cannot extract .zip archives.
function tarBinary(platform) {
  if (platform !== 'win32') return 'tar';

  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  if (fs.existsSync(system)) return system;

  throw new Error(
    `Extracting the Node runtime needs ${system}, which this machine does not have. ` +
      'It ships with Windows 10 1803 and newer.',
  );
}

const DOWNLOAD_TIMEOUT_MS = 120_000;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`Downloading ${url} failed with HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Fetches and validates the expected SHA-256 digest for `fileName` from Node.js's
 * official HTTPS `SHASUMS256.txt` release manifest before archive extraction.
 */
async function publishedChecksum(fileName) {
  const text = (await download(`${BASE_URL}/SHASUMS256.txt`)).toString('utf-8');
  const line = text.split('\n').find((l) => l.trim().endsWith(` ${fileName}`));
  if (!line) {
    throw new Error(`SHASUMS256.txt for v${NODE_VERSION} has no entry for ${fileName}`);
  }
  const checksum = line.trim().split(/\s+/)[0].toLowerCase();
  if (!SHA256_PATTERN.test(checksum)) {
    throw new Error(`SHASUMS256.txt for v${NODE_VERSION} has an invalid SHA-256 for ${fileName}`);
  }
  return checksum;
}

/** Downloads and SHA-256 verifies the pinned Node binary into `cacheDir` if not already cached. */
export async function fetchNodeBinary(cacheDir, platform = process.platform, arch = process.arch) {
  const { name, ext } = platformTriple(platform, arch);
  const extracted = path.join(cacheDir, name);
  const cachedBinary = binaryWithin(extracted, platform);

  if (fs.existsSync(cachedBinary)) {
    console.log(`[stage] node runtime: using cached ${name}`);
    return cachedBinary;
  }

  const fileName = `${name}.${ext}`;
  console.log(`[stage] node runtime: downloading ${fileName}`);

  const [archive, expected] = await Promise.all([
    download(`${BASE_URL}/${fileName}`),
    publishedChecksum(fileName),
  ]);

  const actual = crypto.createHash('sha256').update(archive).digest('hex');
  if (actual !== expected) {
    throw new Error(
      `Checksum mismatch for ${fileName}\n  expected ${expected}\n  received ${actual}\n` +
        'Refusing to stage it.',
    );
  }
  console.log('[stage] node runtime: checksum verified');

  fs.mkdirSync(cacheDir, { recursive: true });
  const archivePath = path.join(cacheDir, fileName);
  fs.writeFileSync(archivePath, archive);

  // Run from cacheDir with a bare filename; tar treats `C:\...` as a remote `host:path`.
  execFileSync(tarBinary(platform), ['-xf', fileName], { cwd: cacheDir, stdio: 'inherit' });
  fs.rmSync(archivePath, { force: true });

  if (!fs.existsSync(cachedBinary)) {
    throw new Error(`Extracted ${fileName} but found no executable at ${cachedBinary}`);
  }
  return cachedBinary;
}

/** Copies only the Node executable into `stagingDir/node/`. */
export async function stageNodeRuntime(stagingDir, cacheDir) {
  const platform = process.env.PROJEKT_MANGA_TARGET_PLATFORM || process.platform;
  const arch = process.env.PROJEKT_MANGA_TARGET_ARCH || process.arch;

  const source = await fetchNodeBinary(cacheDir, platform, arch);
  const destDir = path.join(stagingDir, 'node');
  fs.mkdirSync(destDir, { recursive: true });

  const dest = path.join(destDir, path.basename(source));
  fs.copyFileSync(source, dest);
  if (platform !== 'win32') fs.chmodSync(dest, 0o755);

  console.log(`[stage] node runtime: staged v${NODE_VERSION} (${platform}-${arch}) -> ${dest}`);
  return dest;
}
