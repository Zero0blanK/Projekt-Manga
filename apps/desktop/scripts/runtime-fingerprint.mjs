/**
 * Computes a deterministic fingerprint of the base desktop runtime layer — everything
 * that stays inside the installed app and is NOT replaced by an incremental app-code patch:
 *
 * - Platform and CPU architecture
 * - Electron shell version and compiled main/preload bundle (`apps/desktop/dist/**`)
 * - Bundled Node.js runtime binary (`staging/node/node[.exe]`)
 * - Runtime `node_modules` dependencies for the API server and standalone web server
 *   (excluding `.prisma` and `@projekt-manga`, which are refreshed by app-code patches)
 * - Static OCR assets (`staging/web/apps/web/public/ocr/**`), which are ~24 MB and
 *   linked from the base install instead of re-downloaded on every small update.
 *
 * If any of these change between releases, the fingerprint changes and clients cleanly
 * fall back to the full installer (with electron-builder's differential blockmap).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const RUNTIME_MANIFEST_SCHEMA_VERSION = 1;

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function listFilesSorted(dir, rootDir = dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesSorted(full, rootDir));
    } else if (entry.isFile()) {
      results.push(path.relative(rootDir, full).split(path.sep).join('/'));
    }
  }
  return results.sort();
}

function hashDirectoryFiles(hash, label, dir) {
  hash.update(`dir:${label}\n`);
  for (const rel of listFilesSorted(dir)) {
    hash.update(`file:${rel}:${sha256File(path.join(dir, rel))}\n`);
  }
}

function readInstalledPackages(nodeModulesDir, excludedTopLevel = new Set()) {
  if (!fs.existsSync(nodeModulesDir)) return [];
  const entries = [];
  for (const top of fs.readdirSync(nodeModulesDir, { withFileTypes: true })) {
    if (excludedTopLevel.has(top.name)) continue;
    if (!top.isDirectory()) continue;
    if (top.name.startsWith('@')) {
      const scopeDir = path.join(nodeModulesDir, top.name);
      for (const scoped of fs.readdirSync(scopeDir, { withFileTypes: true })) {
        if (!scoped.isDirectory()) continue;
        const pkgPath = path.join(scopeDir, scoped.name, 'package.json');
        const version = fs.existsSync(pkgPath)
          ? (JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version ?? 'unknown')
          : 'no-pkg';
        entries.push(`${top.name}/${scoped.name}@${version}`);
      }
    } else {
      const pkgPath = path.join(nodeModulesDir, top.name, 'package.json');
      const version = fs.existsSync(pkgPath)
        ? (JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version ?? 'unknown')
        : 'no-pkg';
      entries.push(`${top.name}@${version}`);
    }
  }
  return entries.sort();
}

/**
 * Computes the runtime manifest for a staged build.
 */
export function computeRuntimeManifest({
  desktopDir,
  stagingDir,
  platform = process.platform,
  arch = process.arch,
  patchPublicKeyPem = process.env.PATCH_SIGNING_PUBLIC_KEY?.trim() || undefined,
}) {
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8'));
  const serverPkgPath = path.join(stagingDir, 'server', 'package.json');
  const serverPkg = fs.existsSync(serverPkgPath)
    ? JSON.parse(fs.readFileSync(serverPkgPath, 'utf8'))
    : {};
  const nodeName = platform === 'win32' ? 'node.exe' : 'node';
  const nodeBinary = path.join(stagingDir, 'node', nodeName);

  const hash = crypto.createHash('sha256');
  hash.update(`schema:${RUNTIME_MANIFEST_SCHEMA_VERSION}\n`);
  hash.update(`platform:${platform}\n`);
  hash.update(`arch:${arch}\n`);
  hash.update(`electron:${desktopPkg.devDependencies?.electron ?? 'unknown'}\n`);
  hash.update(
    `desktop-deps:${JSON.stringify(Object.entries(desktopPkg.dependencies ?? {}).sort())}\n`,
  );

  // Main + preload compiled JS: any shell change requires a full update.
  hashDirectoryFiles(hash, 'desktop-dist', path.join(desktopDir, 'dist'));

  // Bundled Node.js binary used to supervise API + web servers.
  if (fs.existsSync(nodeBinary)) {
    hash.update(`node-bin:${sha256File(nodeBinary)}\n`);
  } else {
    hash.update('node-bin:missing\n');
  }

  // Server runtime dependencies (excluding patchable .prisma and @projekt-manga).
  hash.update(
    `server-deps:${JSON.stringify(Object.entries(serverPkg.dependencies ?? {}).sort())}\n`,
  );
  hash.update(
    `server-opt-deps:${JSON.stringify(Object.entries(serverPkg.optionalDependencies ?? {}).sort())}\n`,
  );
  const serverModules = readInstalledPackages(
    path.join(stagingDir, 'server', 'node_modules'),
    new Set(['.prisma', '@projekt-manga', '.bin']),
  );
  hash.update(`server-modules:${JSON.stringify(serverModules)}\n`);

  // Web standalone traced dependencies.
  const webModules = readInstalledPackages(
    path.join(stagingDir, 'web', 'node_modules'),
    new Set(['.bin']),
  );
  hash.update(`web-modules:${JSON.stringify(webModules)}\n`);
  const nestedWebModules = readInstalledPackages(
    path.join(stagingDir, 'web', 'apps', 'web', 'node_modules'),
    new Set(['.bin']),
  );
  hash.update(`web-nested-modules:${JSON.stringify(nestedWebModules)}\n`);

  // Static OCR models/WASM (~24 MB): junctioned from resources/ unless changed.
  hashDirectoryFiles(
    hash,
    'web-public-ocr',
    path.join(stagingDir, 'web', 'apps', 'web', 'public', 'ocr'),
  );

  return {
    schemaVersion: RUNTIME_MANIFEST_SCHEMA_VERSION,
    version: desktopPkg.version,
    runtimeFingerprint: hash.digest('hex'),
    platform,
    arch,
    ...(patchPublicKeyPem ? { patchPublicKeyPem } : {}),
  };
}
