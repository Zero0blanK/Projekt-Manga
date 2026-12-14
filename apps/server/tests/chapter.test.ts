import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { updateLogQuerySchema } from '@projekt-manga/schemas';
import app from '../src/app.js';
import { prismaMock } from './mocks/prismaMock.js';
import chapterService from '../src/services/chapter.service.js';

describe('GET /api/chapter/:manga_slug', () => {
  it('404s (not 500) when the manga does not exist', async () => {
    // Regression check: getChapter used to throw MangaNotFoundError inside its own try
    // block, which its own catch then rewrapped into a generic 500 PrismaError.
    prismaMock.manga.findFirst.mockResolvedValueOnce(null);

    const res = await request(app).get('/api/chapter/does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/manga/i);
  });

  it('scopes a chapter-list lookup to the requested source', async () => {
    prismaMock.manga.findFirst.mockResolvedValueOnce({ id: 'manga-2' });
    prismaMock.chapter.findMany.mockResolvedValueOnce([]);
    const res = await request(app).get('/api/chapter/shared-slug?source=source-b');
    expect(res.status).toBe(200);
    expect(prismaMock.manga.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { source: 'source-b', slug: 'shared-slug' } }),
    );
  });
});

const KEY = {
  source_manga_slug_source_chapter_key: {
    source: 'src-a',
    manga_slug: 'one-piece',
    source_chapter_key: 'ch-1',
  },
};

describe('POST /api/chapter/:manga_slug/:source_chapter_key/mark-read', () => {
  it('marks the row the source key names, by its own id', async () => {
    prismaMock.manga.findUnique.mockResolvedValueOnce({ id: 'manga-1' });
    prismaMock.chapter.findUnique.mockResolvedValueOnce({
      id: 'row-1',
      manga_id: 'manga-1',
      chapter_number: 1,
    });
    prismaMock.chapter.updateMany.mockResolvedValueOnce({ count: 1 });

    const res = await request(app)
      .post('/api/chapter/one-piece/ch-1/mark-read')
      .send({ source: 'src-a' });

    expect(res.status).toBe(200);
    expect(prismaMock.chapter.findUnique).toHaveBeenCalledWith({ where: KEY });
    expect(prismaMock.chapter.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'row-1' },
        data: expect.objectContaining({ is_read: true }),
      }),
    );
  });

  it('creates a placeholder row for a key nothing has stored yet', async () => {
    prismaMock.manga.findUnique.mockResolvedValueOnce(null);
    prismaMock.chapter.findUnique.mockResolvedValueOnce(null);
    prismaMock.chapter.create.mockResolvedValueOnce({ id: 'row-2', manga_id: null });
    prismaMock.chapter.updateMany.mockResolvedValueOnce({ count: 1 });

    const res = await request(app)
      .post('/api/chapter/one-piece/ch-2/mark-read')
      .send({ source: 'src-a', name: 'Chapter 2', chapter_number: 2 });

    expect(res.status).toBe(200);
    expect(prismaMock.chapter.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        source: 'src-a',
        manga_slug: 'one-piece',
        source_chapter_key: 'ch-2',
        manga_id: null,
        name: 'Chapter 2',
        chapter_number: 2,
      }),
    });
    expect(prismaMock.chapter.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'row-2' } }),
    );
  });

  it('400s when neither the request nor a stored title says which source it is', async () => {
    prismaMock.manga.findFirst.mockResolvedValueOnce(null);

    const res = await request(app).post('/api/chapter/unknown/ch-1/mark-read').send({});

    expect(res.status).toBe(400);
    expect(prismaMock.chapter.create).not.toHaveBeenCalled();
  });
});

describe('POST /api/chapter/:manga_slug/:source_chapter_key/:last_page_read/mark-by-page', () => {
  it('repairs a source-only placeholder chapter number without adding the manga to the library', async () => {
    prismaMock.manga.findUnique.mockResolvedValueOnce(null);
    prismaMock.chapter.findUnique.mockResolvedValueOnce({
      id: 'row-1',
      manga_id: null,
      chapter_number: 0,
    });
    prismaMock.chapter.update.mockResolvedValueOnce({ id: 'row-1', manga_id: null });

    const res = await request(app)
      .post('/api/chapter/source-title/source-chapter/4/mark-by-page')
      .send({ source: 'src-a', chapter_number: 12, page_count: 20 });

    expect(res.status).toBe(200);
    expect(prismaMock.chapter.update).toHaveBeenCalledWith({
      where: { id: 'row-1' },
      data: { chapter_number: 12 },
    });
    expect(prismaMock.manga.create).not.toHaveBeenCalled();
  });

  it('400s on a non-numeric last_page_read without calling the service', async () => {
    const res = await request(app)
      .post('/api/chapter/one-piece/ch-1/not-a-number/mark-by-page')
      .send({});

    expect(res.status).toBe(400);
    expect(prismaMock.chapter.updateMany).not.toHaveBeenCalled();
  });

  it('accepts a numeric last_page_read', async () => {
    prismaMock.manga.findUnique.mockResolvedValueOnce({ id: 'manga-1' });
    prismaMock.chapter.findUnique.mockResolvedValueOnce({
      id: 'row-1',
      manga_id: 'manga-1',
      chapter_number: 1,
    });
    prismaMock.chapter.updateMany.mockResolvedValueOnce({ count: 1 });

    const res = await request(app)
      .post('/api/chapter/one-piece/ch-1/12/mark-by-page')
      .send({ source: 'src-a' });

    expect(res.status).toBe(200);
    expect(prismaMock.chapter.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'row-1' },
        data: expect.objectContaining({ last_page_read: 12 }),
      }),
    );
  });
});

describe('POST /api/chapter/:manga_slug/:source_chapter_key/position', () => {
  const storedEpisode = () => {
    prismaMock.manga.findUnique.mockResolvedValueOnce({ id: 'anime-1' });
    prismaMock.chapter.findUnique.mockResolvedValueOnce({
      id: 'ep-row',
      manga_id: 'anime-1',
      chapter_number: 3,
    });
    prismaMock.chapter.update.mockResolvedValueOnce({ id: 'ep-row' });
  };

  it('saves the position and length without marking a half-watched episode', async () => {
    storedEpisode();
    const res = await request(app)
      .post('/api/chapter/show/ep-3/position')
      .send({ source: 'anime-src', position_sec: 600, duration_sec: 1440 });

    expect(res.status).toBe(200);
    expect(prismaMock.chapter.update).toHaveBeenLastCalledWith({
      where: { id: 'ep-row' },
      data: { last_position_sec: 600, duration_sec: 1440 },
    });
  });

  it('marks an episode watched once 90% of it has played', async () => {
    storedEpisode();
    const res = await request(app)
      .post('/api/chapter/show/ep-3/position')
      .send({ source: 'anime-src', position_sec: 1300, duration_sec: 1440 });

    expect(res.status).toBe(200);
    expect(prismaMock.chapter.update).toHaveBeenLastCalledWith({
      where: { id: 'ep-row' },
      data: { last_position_sec: 1300, duration_sec: 1440, is_read: true },
    });
  });

  it('refuses a negative or fractional position', async () => {
    for (const position_sec of [-1, 1.5]) {
      const res = await request(app)
        .post('/api/chapter/show/ep-3/position')
        .send({ source: 'anime-src', position_sec });
      expect(res.status).toBe(400);
    }
    expect(prismaMock.chapter.update).not.toHaveBeenCalled();
  });
});

describe('GET /api/chapter/recent', () => {
  it('returns the global recent-chapters list (route no longer shadowed by /:manga_slug)', async () => {
    prismaMock.chapter.findMany.mockResolvedValueOnce([
      { id: 'ch-1', manga: { title: 'One Piece' } },
    ]);

    const res = await request(app).get('/api/chapter/recent');

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  it("lists the signed-in account's own library, not the shared one", async () => {
    prismaMock.chapter.findMany.mockResolvedValueOnce([]);
    prismaMock.user_chapter_state.findMany.mockResolvedValueOnce([]);
    await chapterService.getChapterFetchDate('user-1');
    expect(prismaMock.chapter.findMany.mock.calls.at(-1)?.[0]?.where?.manga).toEqual({
      user_library: { some: { user_id: 'user-1', deleted_at: null } },
    });

    prismaMock.chapter.findMany.mockResolvedValueOnce([]);
    await chapterService.getChapterFetchDate();
    expect(prismaMock.chapter.findMany.mock.calls.at(-1)?.[0]?.where?.manga).toEqual({
      in_library: true,
    });
  });

  it("carries the signed-in account's own read state", async () => {
    prismaMock.chapter.findMany.mockResolvedValueOnce([
      { id: 'ch-1', is_read: true },
      { id: 'ch-2', is_read: false },
    ]);
    prismaMock.user_chapter_state.findMany.mockResolvedValueOnce([
      { chapter_id: 'ch-2', is_read: true, last_page_read: 7 },
    ]);

    expect(await chapterService.getChapterFetchDate('user-1')).toMatchObject([
      { id: 'ch-1', is_read: false },
      { id: 'ch-2', is_read: true, last_page_read: 7 },
    ]);
  });
});

describe('GET /api/update-log', () => {
  it('allows the 500 entries the log page asks for, and no more', () => {
    expect(updateLogQuerySchema.parse({ limit: '500' })).toEqual({ limit: 500 });
    expect(updateLogQuerySchema.safeParse({ limit: '501' }).success).toBe(false);
  });
});
