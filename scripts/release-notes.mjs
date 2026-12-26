/**
 * Writes a release's description and SHA256SUMS.txt from the built installer files and
 * apps/web/src/data/changelog.json, so neither is written by hand. The release workflow
 * uploads both to the draft.
 *
 *   node scripts/release-notes.mjs <folder holding the installer> [output folder]
 *
 * A changelog entry may carry `summary` (the opening paragraph) and `upgrade` (a section
 * shown only when a release needs one).
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPOSITORY = 'Zero0blanK/Projekt-Manga';
const BUNDLE_EXTS = ['.exe', '.msi', '.appimage', '.deb', '.dmg'];
const SECTIONS = [
  ['added', 'Added'],
  ['improved', 'Improved'],
  ['changed', 'Changed'],
  ['fixed', 'Fixed'],
  ['removed', 'Removed'],
];

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** The release description, in the layout every release uses. */
export function renderNotes(release, previousVersion, files) {
  const { version } = release;
  const winExe = files.find((file) => file.name.toLowerCase().endsWith('.exe'));
  const winMsi = files.find((file) => file.name.toLowerCase().endsWith('.msi'));
  const primaryWin = winExe ?? winMsi;
  if (!primaryWin) {
    const found = files.map((file) => file.name).join(', ') || '(none)';
    throw new Error(
      `Expected a Windows installer (.exe or .msi) in release files, found: ${found}`,
    );
  }
  const appImage = files.find((file) => file.name.toLowerCase().endsWith('.appimage'));
  const deb = files.find((file) => file.name.toLowerCase().endsWith('.deb'));
  const hasLinux = Boolean(appImage || deb);
  const rows = files.map((file) => {
    const label = `[\`${file.name}\`](https://github.com/${REPOSITORY}/releases/download/v${version}/${encodeURIComponent(file.name)})`;
    return `| ${label} | ${formatSize(file.size)} | \`${file.sha256}\` |`;
  });
  const changes = SECTIONS.flatMap(([type, title]) => {
    const items = release.changes.filter((change) => change.type === type);
    if (!items.length) return [];
    return [`### ${title}`, ...items.map((item) => `- ${item.text}`), ''];
  });
  return [
    ...(release.summary ? [release.summary, ''] : []),
    `**Released:** ${release.date} · **Version:** ${version} · **Platform:** Windows 10 and 11 (64-bit)${hasLinux ? ', Linux (x64 AppImage / deb)' : ''}`,
    '',
    '## Downloads',
    '',
    '| File | Size | SHA-256 |',
    '|---|---|---|',
    ...rows,
    '| `SHA256SUMS.txt` | | signed checksum manifest (verified by built-in updater with `SHA256SUMS.txt.sig`) |',
    '',
    hasLinux
      ? 'Download the `.exe` (or `.msi`) on Windows, or the `.AppImage` / `.deb` on Linux.'
      : 'Download the `.exe` (or `.msi`) installer on Windows.',
    '',
    '### Verify the download',
    '',
    'In PowerShell, from the folder you downloaded to:',
    '',
    '```powershell',
    `Get-FileHash .\\${primaryWin.name} -Algorithm SHA256`,
    '```',
    '',
    `The hash must match \`${primaryWin.sha256}\`. If it doesn't, don't run the file; download it again from this page.`,
    '',
    '## Install',
    '',
    `1. Run \`${primaryWin.name}\`. It installs over ${previousVersion} in place.`,
    '2. **This build isn\'t code-signed yet,** so Windows SmartScreen may say it "prevented an unrecognized app from starting". Choose **More info → Run anyway**. Verifying the checksum above confirms the file is the one published here.',
    '',
    'Your library, settings and downloads stay in `%APPDATA%\\@projekt-manga\\desktop`.',
    '',
    ...(appImage
      ? [
          '### Linux',
          '',
          '```sh',
          `echo "${appImage.sha256}  ${appImage.name}" | sha256sum -c -`,
          `chmod +x "${appImage.name}" && ./"${appImage.name}"`,
          '```',
          '',
          'The AppImage needs FUSE 2 (`libfuse2t64` on Ubuntu 24.04, `fuse2` on Arch, `fuse-libs` on Fedora); without it, start it with `--appimage-extract-and-run`. Your library, settings and downloads stay in `~/.config/@projekt-manga/desktop`.',
          '',
        ]
      : []),
    '## What changed',
    '',
    ...changes,
    ...(release.upgrade ? ['## Upgrading', '', release.upgrade, ''] : []),
    '## Updates',
    '',
    `${previousVersion} should offer this version itself with **Update now**, **Later** and **Skip this version**. If it doesn't, download ${version} from this page and install it over your current version.`,
    '',
  ].join('\n');
}

export function renderChecksums(files) {
  return files.map((file) => `${file.sha256} *${file.name}\n`).join('');
}

async function sha256(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function main() {
  const [releaseDir, outputDir = releaseDir] = process.argv.slice(2);
  if (!releaseDir) throw new Error('Usage: release-notes.mjs <release folder> [output folder]');
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const changelog = JSON.parse(
    await readFile(path.join(root, 'apps/web/src/data/changelog.json'), 'utf8'),
  );
  const [release, previous] = changelog.releases;
  const entries = (await readdir(releaseDir))
    .filter((name) => BUNDLE_EXTS.some((ext) => name.toLowerCase().endsWith(ext)))
    .sort((a, b) => a.localeCompare(b));
  const files = [];
  for (const name of entries) {
    const filePath = path.join(releaseDir, name);
    files.push({ name, size: (await stat(filePath)).size, sha256: await sha256(filePath) });
  }
  await writeFile(path.join(outputDir, 'SHA256SUMS.txt'), renderChecksums(files));
  await writeFile(
    path.join(outputDir, 'release-notes.md'),
    renderNotes(release, previous?.version ?? 'an earlier version', files),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
