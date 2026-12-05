import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../src/app.js';
import prisma from '../../src/configs/prisma.config.js';

describe('POST /api/category/add (real DB)', () => {
  it('400s on an empty name and creates nothing', async () => {
    const res = await request(app)
      .post('/api/category/add')
      .send({ category_name: '', kind: 'manga' });

    expect(res.status).toBe(400);
    expect(await prisma.category.count()).toBe(0);
  });

  it('409s on a real case-insensitive duplicate within the same kind', async () => {
    await prisma.category.create({ data: { key: 'action', name: 'Action', kind: 'manga' } });

    const res = await request(app)
      .post('/api/category/add')
      .send({ category_name: 'action', kind: 'manga' });

    expect(res.status).toBe(409);
    expect(await prisma.category.count()).toBe(1);
  });

  it('allows the same name across different kinds and filters by kind', async () => {
    const mangaRes = await request(app)
      .post('/api/category/add')
      .send({ category_name: 'Favorites', kind: 'manga' });
    const animeRes = await request(app)
      .post('/api/category/add')
      .send({ category_name: 'Favorites', kind: 'anime' });

    expect(mangaRes.status).toBe(201);
    expect(animeRes.status).toBe(201);
    expect(mangaRes.body.data.id).not.toBe(animeRes.body.data.id);

    const onlyAnime = await request(app).get('/api/category').query({ kind: 'anime' });
    expect(onlyAnime.status).toBe(200);
    expect(
      onlyAnime.body.data.map((c: { kind: string; name: string }) => [c.kind, c.name]),
    ).toEqual([['anime', 'Favorites']]);
  });

  it('derives the key from the name', async () => {
    const res = await request(app)
      .post('/api/category/add')
      .send({ category_name: 'Slice of Life', kind: 'manga' });

    expect(res.status).toBe(201);
    expect(res.body.data.key).toBe('slice-of-life');
    expect(res.body.data.kind).toBe('manga');
  });
});

describe('Category kind mismatch enforcement (real DB)', () => {
  it('returns 400 when assigning an anime title to a manga category and vice versa', async () => {
    const mangaCat = await prisma.category.create({
      data: { key: 'reading-list', name: 'Reading List', kind: 'manga' },
    });
    const animeCat = await prisma.category.create({
      data: { key: 'watch-list', name: 'Watch List', kind: 'anime' },
    });
    const manga = await prisma.manga.create({
      data: {
        slug: 'manga-title',
        title: 'Manga Title',
        author: 'x',
        source: 'mangadex',
        thumbnail_url: 'x',
        kind: 'manga',
      },
    });
    const anime = await prisma.manga.create({
      data: {
        slug: 'anime-title',
        title: 'Anime Title',
        author: 'x',
        source: 'aniyomi-1',
        thumbnail_url: 'x',
        kind: 'anime',
      },
    });

    const badAnimeInManga = await request(app).put(
      `/api/category/${mangaCat.id}/manga/${anime.id}`,
    );
    expect(badAnimeInManga.status).toBe(400);

    const badMangaInAnime = await request(app).put(
      `/api/category/${animeCat.id}/manga/${manga.id}`,
    );
    expect(badMangaInAnime.status).toBe(400);

    const okAnimeInAnime = await request(app).put(`/api/category/${animeCat.id}/manga/${anime.id}`);
    expect(okAnimeInAnime.status).toBe(200);

    const stateRes = await request(app).get('/api/category/state').query({ kind: 'anime' });
    expect(stateRes.status).toBe(200);
    expect(stateRes.body.data).toEqual([
      { id: animeCat.id, name: 'Watch List', kind: 'anime', manga_ids: [anime.id] },
    ]);
  });
});

describe('PUT /api/category/update/:category_id (real DB, real FK cascade)', () => {
  it('renaming a category keeps its id, so linked rows stay attached', async () => {
    await prisma.category.create({ data: { id: 'action', key: 'action', name: 'Action' } });
    const manga = await prisma.manga.create({
      data: {
        slug: 'linked-manga',
        title: 'Linked',
        author: 'x',
        source: 'mangadex',
        thumbnail_url: 'x',
      },
    });
    await prisma.manga_category.create({ data: { manga_id: manga.id, category_id: 'action' } });

    const res = await request(app)
      .put('/api/category/update/action')
      .send({ category_name: 'Action Adventure' });

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe('action');
    expect(res.body.data.key).toBe('action-adventure');

    const link = await prisma.manga_category.findFirst({ where: { manga_id: manga.id } });
    expect(link?.category_id).toBe('action');
  });
});

describe('DELETE /api/category/delete/:category_id (real DB, real FK cascade)', () => {
  it('deleting a category removes its manga_category links too', async () => {
    await prisma.category.create({ data: { id: 'romance', key: 'romance', name: 'Romance' } });
    const manga = await prisma.manga.create({
      data: {
        slug: 'romance-manga',
        title: 'R',
        author: 'x',
        source: 'mangadex',
        thumbnail_url: 'x',
      },
    });
    await prisma.manga_category.create({ data: { manga_id: manga.id, category_id: 'romance' } });

    const res = await request(app).delete('/api/category/delete/romance');

    expect(res.status).toBe(200);
    expect(await prisma.manga_category.findFirst({ where: { manga_id: manga.id } })).toBeNull();
    // And the manga itself is untouched — only the link was cascaded.
    expect(await prisma.manga.findUnique({ where: { id: manga.id } })).not.toBeNull();
  });
});
