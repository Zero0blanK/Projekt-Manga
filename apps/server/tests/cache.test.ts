import { describe, it, expect, vi, afterEach } from 'vitest';
import { Readable } from 'node:stream';
import crypto from 'node:crypto';
import request from 'supertest';
import app from '../src/app.js';
import { coverCacheControl } from '../src/controllers/cache.controller.js';
import { prismaMock } from './mocks/prismaMock.js';

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
  },
  lookup: vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
}));
vi.mock('axios', () => ({ default: { get: vi.fn() } }));
vi.mock('../src/utils/storage.js', () => ({
  default: {
    uploadBuffer: vi.fn().mockResolvedValue('/cache-assets/test.png'),
    removeCachedThumbnail: vi.fn().mockResolvedValue(undefined),
    resolveCachedThumbnail: vi.fn().mockReturnValue('C:/test/test.png'),
    findHistoryThumbnail: vi.fn().mockResolvedValue(null),
    saveHistoryThumbnail: vi.fn().mockResolvedValue('C:/test/history/cover.png'),
  },
}));
import axios from 'axios';
import storage from '../src/utils/storage.js';
import sourceService from '../src/services/source.service.js';
import cacheService from '../src/services/cache.service.js';
import thumbnailQueue from '../src/workers/thumbnailSync.js';

const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');

afterEach(() => {
  vi.mocked(axios.get).mockReset();
  vi.mocked(storage.uploadBuffer).mockClear();
  vi.mocked(storage.removeCachedThumbnail).mockClear();
  vi.mocked(storage.findHistoryThumbnail).mockReset().mockResolvedValue(null);
  vi.mocked(storage.saveHistoryThumbnail)
    .mockReset()
    .mockResolvedValue('C:/test/history/cover.png');
});

describe('POST /api/cache/sync/:manga_id', () => {
  it('404s when the manga does not exist', async () => {
    prismaMock.manga.findFirst.mockResolvedValueOnce(null);

    const res = await request(app).post('/api/cache/sync/missing');

    expect(res.status).toBe(404);
  });

  it('ignores a caller-supplied source_thumbnail_url and fetches only the stored cover (SSRF guard)', async () => {
    prismaMock.manga.findFirst.mockResolvedValueOnce({
      id: 'manga-1',
      thumbnail_url: 'https://example.com/x.jpg',
    });
    prismaMock.cache.findUnique.mockResolvedValueOnce(null);
    vi.mocked(axios.get).mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
      data: Readable.from([png]),
    });
    prismaMock.cache.upsert.mockResolvedValueOnce({});

    const res = await request(app)
      .post('/api/cache/sync/manga-1')
      .send({ source_thumbnail_url: 'http://169.254.169.254/latest/meta-data/' });

    expect(res.status).toBe(200);
    expect(axios.get).toHaveBeenCalledTimes(1);
    expect(vi.mocked(axios.get).mock.calls[0][0]).toBe('https://example.com/x.jpg');
  });

  it('caches the thumbnail but leaves manga.thumbnail_url pointing at the source', async () => {
    prismaMock.manga.findFirst.mockResolvedValueOnce({
      id: 'manga-1',
      thumbnail_url: 'https://example.com/x.jpg',
    });
    prismaMock.cache.findUnique.mockResolvedValueOnce(null);
    vi.mocked(axios.get).mockResolvedValueOnce({
      headers: { 'content-type': 'application/octet-stream' },
      data: Readable.from([png]),
    });
    prismaMock.cache.upsert.mockResolvedValueOnce({});

    const res = await request(app).post('/api/cache/sync/manga-1').send({});

    expect(res.status).toBe(200);
    expect(res.body.data.updated).toBe(true);
    // The cache row is written...
    expect(prismaMock.cache.upsert).toHaveBeenCalled();
    // ...but manga.thumbnail_url is NOT repointed at it. storage.uploadBuffer returns a
    // site-relative path under apps/server/public that nothing serves, and the image proxy
    // rejects anything that isn't absolute http(s) — repointing there replaced a working
    // cover with a permanently broken one. Revisit if the cache is ever served over http.
    expect(prismaMock.manga.update).not.toHaveBeenCalled();
  });

  it('does not rewrite an unchanged thumbnail during a forced refresh', async () => {
    prismaMock.manga.findFirst.mockResolvedValueOnce({
      id: 'manga-1',
      thumbnail_url: 'https://example.com/x.png',
    });
    prismaMock.cache.findUnique.mockResolvedValueOnce({
      manga_id: 'manga-1',
      thumbnail_url: '/cache-assets/old.png',
      sha256_url: crypto.createHash('sha256').update(png).digest('hex'),
    });
    vi.mocked(axios.get).mockResolvedValueOnce({ data: Readable.from([png]) });

    const res = await request(app).post('/api/cache/sync/manga-1').send({});

    expect(res.status).toBe(200);
    expect(res.body.data.updated).toBe(false);
    expect(storage.uploadBuffer).not.toHaveBeenCalled();
    expect(prismaMock.cache.upsert).not.toHaveBeenCalled();
  });

  it('removes the previous private file after a changed cover is persisted', async () => {
    prismaMock.manga.findFirst.mockResolvedValueOnce({
      id: 'manga-1',
      thumbnail_url: 'https://example.com/x.png',
    });
    prismaMock.cache.findUnique.mockResolvedValueOnce({
      manga_id: 'manga-1',
      thumbnail_url: '/cache-assets/old.png',
      sha256_url: 'old-hash',
    });
    vi.mocked(axios.get).mockResolvedValueOnce({ data: Readable.from([png]) });
    prismaMock.cache.upsert.mockResolvedValueOnce({});

    const res = await request(app).post('/api/cache/sync/manga-1').send({});

    expect(res.status).toBe(200);
    expect(res.body.data.updated).toBe(true);
    expect(storage.removeCachedThumbnail).toHaveBeenCalledWith('/cache-assets/old.png');
  });

  it('serializes simultaneous refreshes for one manga instead of creating duplicate files', async () => {
    prismaMock.manga.findFirst.mockResolvedValue({
      id: 'manga-1',
      thumbnail_url: 'https://example.com/x.png',
    });
    prismaMock.cache.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      manga_id: 'manga-1',
      thumbnail_url: '/cache-assets/test.png',
      sha256_url: crypto.createHash('sha256').update(png).digest('hex'),
    });
    vi.mocked(axios.get)
      .mockResolvedValueOnce({ data: Readable.from([png]) })
      .mockResolvedValueOnce({ data: Readable.from([png]) });
    prismaMock.cache.upsert.mockResolvedValueOnce({});

    const [first, second] = await Promise.all([
      request(app).post('/api/cache/sync/manga-1').send({}),
      request(app).post('/api/cache/sync/manga-1').send({}),
    ]);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(storage.uploadBuffer).toHaveBeenCalledTimes(1);
  });

  it('stops an oversized chunked image before buffering or storing it', async () => {
    prismaMock.manga.findFirst.mockResolvedValueOnce({
      id: 'manga-1',
      thumbnail_url: 'https://example.com/x.png',
    });
    prismaMock.cache.findUnique.mockResolvedValueOnce(null);
    vi.mocked(axios.get).mockResolvedValueOnce({
      headers: { 'content-type': 'image/png' },
      data: Readable.from([png, Buffer.alloc(10 * 1024 * 1024)]),
    });

    const res = await request(app).post('/api/cache/sync/manga-1').send({});

    expect(res.status).toBe(413);
    expect(storage.uploadBuffer).not.toHaveBeenCalled();
  });

  it('does not store a response whose image header disguises HTML', async () => {
    prismaMock.manga.findFirst.mockResolvedValueOnce({
      id: 'manga-1',
      thumbnail_url: 'https://example.com/x.png',
    });
    prismaMock.cache.findUnique.mockResolvedValueOnce(null);
    vi.mocked(axios.get).mockResolvedValueOnce({
      headers: { 'content-type': 'image/png' },
      data: Readable.from(['<script>alert(1)</script>']),
    });

    const res = await request(app).post('/api/cache/sync/manga-1').send({});

    expect(res.status).toBe(502);
    expect(storage.uploadBuffer).not.toHaveBeenCalled();
  });

  it('does not re-fetch a row whose thumbnail_url is already a local cache path', async () => {
    prismaMock.manga.findFirst.mockResolvedValueOnce({
      id: 'manga-1',
      thumbnail_url: '/extension/thumbnails/manga-1-123.jpg',
    });

    const res = await request(app).post('/api/cache/sync/manga-1').send({});

    expect(res.status).toBe(400);
    expect(axios.get).not.toHaveBeenCalled();
  });
});

describe('GET /api/cache/thumbnail/:manga_id', () => {
  it('falls back to the guarded image proxy when no cached file exists', async () => {
    prismaMock.cache.findUnique.mockResolvedValueOnce(null);
    prismaMock.manga.findFirst.mockResolvedValueOnce({
      id: 'manga-1',
      source: 'fixture',
      thumbnail_url: 'https://example.com/cover.png',
    });

    const res = await request(app).get('/api/cache/thumbnail/manga-1');

    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/api/source/image-proxy?');
  });

  it('falls back to the source when the cache row points to a missing file', async () => {
    prismaMock.cache.findUnique.mockResolvedValueOnce({
      manga_id: 'manga-1',
      thumbnail_url: '/cache-assets/missing.png',
    });
    prismaMock.manga.findFirst.mockResolvedValueOnce({
      id: 'manga-1',
      source: 'fixture',
      thumbnail_url: 'https://example.com/cover.png',
    });

    const res = await request(app).get('/api/cache/thumbnail/manga-1');

    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/api/source/image-proxy?');
  });

  it('recovers a legacy public-thumbnail reference through the installed source', async () => {
    prismaMock.cache.findUnique.mockResolvedValueOnce(null);
    prismaMock.manga.findFirst.mockResolvedValueOnce({
      id: 'manga-legacy',
      slug: 'legacy-slug',
      source: 'fixture',
      thumbnail_url: '/extension/thumbnails/legacy.jpg',
    });
    const lookup = vi
      .spyOn(sourceService, 'getMangaThumbnail')
      .mockResolvedValueOnce('https://covers.example/recovered.jpg');

    try {
      const res = await request(app).get('/api/cache/thumbnail/manga-legacy');

      expect(res.status).toBe(302);
      const destination = new URL(res.headers.location, 'http://localhost');
      const proxyQuery = new URLSearchParams(destination.search);
      expect(destination.pathname).toBe('/api/source/image-proxy');
      expect(proxyQuery.get('url')).toBe('https://covers.example/recovered.jpg');
      expect(lookup).toHaveBeenCalledWith('fixture', 'legacy-slug');
    } finally {
      lookup.mockRestore();
    }
  });
});

describe('GET /api/cache/legacy-thumbnail/:source_id/:manga_id', () => {
  it('redirects an old history cover through the guarded image proxy', async () => {
    const lookup = vi
      .spyOn(sourceService, 'getMangaThumbnail')
      .mockResolvedValueOnce('https://covers.example/legacy.jpg');
    try {
      const res = await request(app).get('/api/cache/legacy-thumbnail/fixture/legacy-slug');

      expect(res.status).toBe(302);
      const destination = new URL(res.headers.location, 'http://localhost');
      const query = new URLSearchParams(destination.search);
      expect(destination.pathname).toBe('/api/source/image-proxy');
      expect(query.get('url')).toBe('https://covers.example/legacy.jpg');
      expect(lookup).toHaveBeenCalledWith('fixture', 'legacy-slug');
    } finally {
      lookup.mockRestore();
    }
  });

  it('does not redirect a non-HTTP thumbnail returned by an extension', async () => {
    const lookup = vi
      .spyOn(sourceService, 'getMangaThumbnail')
      .mockResolvedValueOnce('file:///etc/passwd');
    try {
      const res = await request(app).get('/api/cache/legacy-thumbnail/fixture/legacy-slug');
      expect(res.status).toBe(404);
    } finally {
      lookup.mockRestore();
    }
  });
});

describe('cover caching', () => {
  const at = (v?: string) => ({ query: v === undefined ? {} : { v } });
  it('keeps a cover for good only under the URL version naming the image sent', () => {
    const kept = 'private, max-age=31536000, immutable';
    const custom = 'custom-2026-01-01T00:00:00.000Z';
    expect(coverCacheControl(at(custom), custom)).toBe(kept);
    expect(coverCacheControl(at('abc123'), 'abc123')).toBe(kept);
    // History and Recents ask without a version: a custom cover may change any time.
    expect(coverCacheControl(at(), custom)).toBe('private, no-cache');
    expect(coverCacheControl(at(), 'abc123')).toBe('private, no-cache');
    // A custom cover sent for a source-cover URL (or the reverse) is never kept.
    expect(coverCacheControl(at('abc123'), custom)).toBe('private, no-cache');
    expect(coverCacheControl(at(custom), 'abc123')).toBe('private, no-cache');
    // Nor is one whose version is stale: an older edit, or a cover since replaced.
    expect(coverCacheControl(at('custom-2025-01-01T00:00:00.000Z'), custom)).toBe(
      'private, no-cache',
    );
    expect(coverCacheControl(at('old-hash'), 'abc123')).toBe('private, no-cache');
    expect(coverCacheControl(at(''), '')).toBe('private, no-cache');
  });
});

describe('caching a library cover the first time it is shown', () => {
  it('caches a cover with no cached copy in the background, after sending it live', async () => {
    const cacheWhenShown = vi.spyOn(thumbnailQueue, 'cacheWhenShown').mockImplementation(() => {});
    prismaMock.cache.findUnique.mockResolvedValueOnce(null);
    prismaMock.manga.findFirst.mockResolvedValueOnce({
      id: 'manga-1',
      source: 'fixture',
      thumbnail_url: 'https://example.com/cover.png',
    });
    try {
      const res = await request(app).get('/api/cache/thumbnail/manga-1');

      expect(res.status).toBe(302);
      expect(cacheWhenShown).toHaveBeenCalledWith('manga-1', 'https://example.com/cover.png', {
        sourceId: 'fixture',
        force: false,
      });
    } finally {
      cacheWhenShown.mockRestore();
    }
  });

  it('fetches again when the cached file has gone missing', async () => {
    const cacheWhenShown = vi.spyOn(thumbnailQueue, 'cacheWhenShown').mockImplementation(() => {});
    prismaMock.cache.findUnique.mockResolvedValueOnce({
      manga_id: 'manga-1',
      thumbnail_url: '/cache-assets/missing.png',
      sha256_url: 'abc',
    });
    prismaMock.manga.findFirst.mockResolvedValueOnce({
      id: 'manga-1',
      source: 'fixture',
      thumbnail_url: 'https://example.com/cover.png',
    });
    try {
      await request(app).get('/api/cache/thumbnail/manga-1');
      expect(cacheWhenShown).toHaveBeenCalledWith(
        'manga-1',
        'https://example.com/cover.png',
        expect.objectContaining({ force: true }),
      );
    } finally {
      cacheWhenShown.mockRestore();
    }
  });

  it('tries a title at most once per half hour', async () => {
    const sync = vi.spyOn(cacheService, 'syncThumbnail').mockResolvedValue({ updated: false });
    // Earlier tests' cover views queue their own titles on the same shared queue.
    const tries = () => sync.mock.calls.filter(([id]) => id === 'backoff-title').length;
    try {
      thumbnailQueue.cacheWhenShown('backoff-title', 'https://example.com/a.png');
      thumbnailQueue.cacheWhenShown('backoff-title', 'https://example.com/a.png');
      await vi.waitFor(() => expect(tries()).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 200));
      thumbnailQueue.cacheWhenShown('backoff-title', 'https://example.com/a.png');
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(tries()).toBe(1);
    } finally {
      sync.mockRestore();
    }
  });

  it('retries a refused cover on a fresh connection, as the image proxy does', async () => {
    prismaMock.cache.findUnique.mockResolvedValueOnce(null);
    vi.mocked(axios.get)
      .mockResolvedValueOnce({ status: 403, headers: {}, data: Readable.from([]) })
      .mockResolvedValueOnce({ status: 200, headers: {}, data: Readable.from([png]) });
    prismaMock.cache.upsert.mockResolvedValueOnce({});

    const result = await cacheService.syncThumbnail('manga-1', 'https://example.com/x.png', {
      sourceId: 'fixture',
    });

    expect(result.updated).toBe(true);
    expect(axios.get).toHaveBeenCalledTimes(2);
  });

  it('caches nothing when the source refuses the cover', async () => {
    prismaMock.cache.findUnique.mockResolvedValueOnce(null);
    vi.mocked(axios.get).mockResolvedValueOnce({
      status: 404,
      headers: {},
      data: Readable.from([]),
    });

    const result = await cacheService.syncThumbnail('manga-1', 'https://example.com/x.png');

    expect(result.updated).toBe(false);
    expect(storage.uploadBuffer).not.toHaveBeenCalled();
  });

  it('recovers a dead stored cover URL by asking the source for a fresh thumbnail URL', async () => {
    prismaMock.cache.findUnique.mockResolvedValueOnce(null);
    vi.mocked(axios.get)
      .mockResolvedValueOnce({ status: 404, headers: {}, data: Readable.from([]) })
      .mockResolvedValueOnce({ status: 200, headers: {}, data: Readable.from([png]) });
    const getThumb = vi
      .spyOn(sourceService, 'getMangaThumbnail')
      .mockResolvedValueOnce('https://cdn.example/fresh-cover.png');
    prismaMock.manga.update.mockResolvedValueOnce({} as never);
    prismaMock.cache.upsert.mockResolvedValueOnce({});

    try {
      const result = await cacheService.syncThumbnail('manga-1', 'https://cdn.example/dead.png', {
        sourceId: 'fixture',
        slug: 'my-slug',
        force: true,
      });

      expect(result.updated).toBe(true);
      expect(result.sha256).toBe(crypto.createHash('sha256').update(png).digest('hex'));
      expect(getThumb).toHaveBeenCalledWith('fixture', 'my-slug');
      expect(prismaMock.manga.update).toHaveBeenCalledWith({
        where: { id: 'manga-1' },
        data: { thumbnail_url: 'https://cdn.example/fresh-cover.png' },
      });
    } finally {
      getThumb.mockRestore();
    }
  });
});

describe('backfillLibraryCovers', () => {
  it('queues every library title without a stored cover, with its source', async () => {
    const { backfillLibraryCovers } = await import('../src/workers/thumbnailSync.js');
    prismaMock.manga.findMany.mockResolvedValueOnce([
      { id: 'm1', thumbnail_url: 'https://covers.example/1.jpg', source: 's1' },
      { id: 'm2', thumbnail_url: 'https://covers.example/2.jpg', source: 's2' },
    ] as never);
    const enqueue = vi.spyOn(thumbnailQueue, 'enqueue').mockImplementation(() => {});

    await expect(backfillLibraryCovers()).resolves.toBe(2);

    expect(enqueue).toHaveBeenCalledWith('m1', 'https://covers.example/1.jpg', { sourceId: 's1' });
    expect(enqueue).toHaveBeenCalledWith('m2', 'https://covers.example/2.jpg', { sourceId: 's2' });
    // Library titles only, missing a cover, with one that can be fetched.
    expect(prismaMock.manga.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          cache: null,
          thumbnail_url: { startsWith: 'http' },
        }),
      }),
    );
    enqueue.mockRestore();
  });
});

describe('history cover disk cache', () => {
  it('returns an already-cached history cover from disk without hitting the network', async () => {
    vi.mocked(storage.findHistoryThumbnail).mockResolvedValueOnce('C:/test/history/cached.png');

    const result = await cacheService.getOrCacheHistoryThumbnail('suwayomi-1', 'solo-slug');

    expect(result).toBe('C:/test/history/cached.png');
    expect(axios.get).not.toHaveBeenCalled();
  });

  it('fetches, persists to disk, and repairs a dead URL from the source for non-library history', async () => {
    prismaMock.manga.findUnique.mockResolvedValueOnce(null);
    prismaMock.history.findFirst.mockResolvedValueOnce({
      thumbnail_url: 'https://cdn.example/expired.png',
      source_manga_id: 'src-42',
    } as never);
    vi.mocked(axios.get)
      .mockResolvedValueOnce({ status: 404, headers: {}, data: Readable.from([]) })
      .mockResolvedValueOnce({ status: 200, headers: {}, data: Readable.from([png]) });
    const getThumb = vi
      .spyOn(sourceService, 'getMangaThumbnail')
      .mockResolvedValueOnce('https://cdn.example/repaired.png');
    prismaMock.history.updateMany.mockResolvedValueOnce({ count: 1 } as never);

    try {
      const saved = await cacheService.getOrCacheHistoryThumbnail('suwayomi-1', 'solo-slug');
      expect(saved).toBe('C:/test/history/cover.png');
      expect(getThumb).toHaveBeenCalledWith('suwayomi-1', 'src-42');
      expect(storage.saveHistoryThumbnail).toHaveBeenCalledWith(
        'suwayomi-1',
        'solo-slug',
        png,
        'png',
      );
      expect(prismaMock.history.updateMany).toHaveBeenCalledWith({
        where: { source: 'suwayomi-1', manga_slug: 'solo-slug' },
        data: { thumbnail_url: 'https://cdn.example/repaired.png' },
      });
    } finally {
      getThumb.mockRestore();
    }
  });
});
