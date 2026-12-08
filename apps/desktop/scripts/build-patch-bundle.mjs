import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '..');

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Writes a reproducible DEFLATE ZIP with sorted entries and a fixed 1980-01-01 timestamp. */
export function writeDeterministicZip(outputPath, files) {
  const sorted = [...files].sort((a, b) =>
    a.zipPath < b.zipPath ? -1 : a.zipPath > b.zipPath ? 1 : 0,
  );
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  const DOS_TIME = 0;
  const DOS_DATE = 0x0021;

  for (const item of sorted) {
    const nameBuf = Buffer.from(item.zipPath, 'utf8');
    const raw = fs.readFileSync(item.diskPath);
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = compressed.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const data = useDeflate ? compressed : raw;
    const crc = crc32(raw);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, data);
    centralParts.push(central);
    offset += local.length + data.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, Buffer.concat([...localParts, centralDir, eocd]));
}

function collectFiles(dir, zipPrefix, filter = () => true) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  const walk = (current, relBase) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const diskPath = path.join(current, entry.name);
      if (!filter(rel, entry)) continue;
      if (entry.isDirectory()) {
        walk(diskPath, rel);
      } else if (entry.isFile()) {
        results.push({ diskPath, zipPath: `${zipPrefix}/${rel}` });
      }
    }
  };
  walk(dir, '');
  return results;
}

export function buildPatchBundle({
  stagingDir = path.join(DESKTOP, 'staging'),
  releaseDir = path.join(DESKTOP, 'release'),
  signingKeyPem = process.env.PATCH_SIGNING_PRIVATE_KEY?.trim() || undefined,
} = {}) {
  const runtimeManifestPath = path.join(stagingDir, 'runtime-manifest.json');
  if (!fs.existsSync(runtimeManifestPath)) {
    throw new Error(
      `[patch] ${runtimeManifestPath} is missing — run "npm run stage" before building a patch bundle.`,
    );
  }
  const runtime = JSON.parse(fs.readFileSync(runtimeManifestPath, 'utf8'));

  const entries = [
    ...collectFiles(path.join(stagingDir, 'server', 'dist'), 'server/dist'),
    ...collectFiles(path.join(stagingDir, 'server', 'prisma'), 'server/prisma'),
    ...collectFiles(
      path.join(stagingDir, 'server', 'node_modules', '.prisma', 'client'),
      'server/prisma-client',
    ),
    ...collectFiles(
      path.join(stagingDir, 'server', 'node_modules', '@projekt-manga', 'extensions'),
      'server/extensions',
    ),
    ...collectFiles(
      path.join(stagingDir, 'web', 'apps', 'web'),
      'web/apps/web',
      (rel) =>
        rel !== 'node_modules' &&
        !rel.startsWith('node_modules/') &&
        rel !== 'public/ocr' &&
        !rel.startsWith('public/ocr/'),
    ),
  ];

  for (const single of ['package.json', 'openapi.yaml']) {
    const diskPath = path.join(stagingDir, 'server', single);
    if (fs.existsSync(diskPath)) {
      entries.push({ diskPath, zipPath: `server/${single}` });
    }
  }

  if (entries.length === 0) {
    throw new Error(`[patch] No app-code files found under ${stagingDir}`);
  }

  const asset = `projekt-manga-patch-${runtime.version}-${runtime.platform}-${runtime.arch}.zip`;
  const zipPath = path.join(releaseDir, asset);
  writeDeterministicZip(zipPath, entries);

  const zipBytes = fs.readFileSync(zipPath);
  const sha256 = crypto.createHash('sha256').update(zipBytes).digest('hex');

  const filesHash = crypto.createHash('sha256');
  const mappedFiles = entries
    .map(({ diskPath, zipPath: entryName }) => {
      let mapped = entryName;
      if (entryName.startsWith('server/prisma-client/')) {
        mapped = `server/node_modules/.prisma/client/${entryName.slice('server/prisma-client/'.length)}`;
      } else if (entryName.startsWith('server/extensions/')) {
        mapped = `server/node_modules/@projekt-manga/extensions/${entryName.slice('server/extensions/'.length)}`;
      }
      const digest = crypto.createHash('sha256').update(fs.readFileSync(diskPath)).digest('hex');
      return `${mapped}\0${digest}\n`;
    })
    .sort();
  for (const line of mappedFiles) filesHash.update(line);
  const filesSha256 = filesHash.digest('hex');

  const manifestCore = {
    schemaVersion: runtime.schemaVersion,
    version: runtime.version,
    runtimeFingerprint: runtime.runtimeFingerprint,
    platform: runtime.platform,
    arch: runtime.arch,
    asset,
    sha256,
    size: zipBytes.length,
    filesSha256,
  };
  const signature = signingKeyPem
    ? crypto
        .sign(null, Buffer.from(JSON.stringify(manifestCore), 'utf8'), signingKeyPem)
        .toString('base64')
    : undefined;
  const manifest = {
    ...manifestCore,
    ...(signature ? { signature } : {}),
  };
  const manifestPath = path.join(releaseDir, 'patch-manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  return { manifest, zipPath, manifestPath, fileCount: entries.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { manifest, zipPath, fileCount } = buildPatchBundle();
  const mb = (manifest.size / (1024 * 1024)).toFixed(2);
  console.log(
    `[patch] built ${manifest.asset} (${fileCount} files, ${mb} MB, sha256=${manifest.sha256.slice(0, 12)}…) -> ${zipPath}`,
  );
}
