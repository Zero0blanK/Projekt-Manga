import fs from 'fs/promises';
import path from 'path';
import { resolveSharedDataDir } from '../configs/env.js';
import { THUMBNAIL_WIDTHS } from './thumbnailResize.js';

const thumbnailsPath = () => path.join(resolveSharedDataDir(), 'thumbnails');
const legacyThumbnailsPath = path.resolve(process.cwd(), 'public', 'extension', 'thumbnails');
const PRIVATE_PREFIX = '/cache-assets/';
const LEGACY_PREFIX = '/extension/thumbnails/';

const fileFor = (key: string, root: string): string => {
  if (!/^[a-zA-Z0-9_-]+\.(?:jpg|png|gif|webp|avif)$/.test(key)) {
    throw new Error('Invalid thumbnail key');
  }
  return path.join(root, key);
};

export const ensureThumbnailsDir = async () => {
  const dir = thumbnailsPath();
  await fs.mkdir(dir, { recursive: true });
  return dir;
};

export const uploadBuffer = async (buf: Buffer, key: string): Promise<string> => {
  const dir = await ensureThumbnailsDir();
  const filePath = fileFor(key, dir);
  await fs.writeFile(filePath, buf, { flag: 'wx' });
  return `${PRIVATE_PREFIX}${key}`;
};

export const resolveCachedThumbnail = (url: string): string => {
  if (url.startsWith(PRIVATE_PREFIX)) {
    return fileFor(url.slice(PRIVATE_PREFIX.length), thumbnailsPath());
  }
  if (url.startsWith(LEGACY_PREFIX)) {
    return fileFor(url.slice(LEGACY_PREFIX.length), legacyThumbnailsPath);
  }
  throw new Error('Invalid cached thumbnail URL');
};

export const removeCachedThumbnail = async (url: string): Promise<void> => {
  // Existing legacy files may be tracked or shared; never delete them automatically.
  if (!url.startsWith(PRIVATE_PREFIX)) return;
  const file = resolveCachedThumbnail(url);
  await Promise.all(
    [file, ...THUMBNAIL_WIDTHS.map((width) => `${file}.w${width}.webp`)].map((target) =>
      fs.rm(target, { force: true }),
    ),
  );
};

/** Only private generated assets are eligible; the legacy public folder is untouched. */
export const pruneOrphanedThumbnails = async (referencedUrls: Set<string>): Promise<number> => {
  const dir = thumbnailsPath();
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  let removed = 0;
  const oldestSafeTime = Date.now() - 24 * 60 * 60 * 1000;
  for (const entry of entries) {
    // A resized copy ("<cover>.w400.webp") lives and dies with the cover it came from.
    const name = /^([a-zA-Z0-9_-]+\.(?:jpg|png|gif|webp|avif))(?:\.w\d+\.webp)?$/.exec(entry.name);
    if (!entry.isFile() || !name) continue;
    if (referencedUrls.has(`${PRIVATE_PREFIX}${name[1]}`)) continue;
    const file = path.join(dir, entry.name);
    const stat = await fs.stat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat && stat.mtimeMs < oldestSafeTime) {
      await fs.rm(file, { force: true });
      removed++;
    }
  }
  return removed;
};

export default {
  uploadBuffer,
  resolveCachedThumbnail,
  removeCachedThumbnail,
  pruneOrphanedThumbnails,
};
