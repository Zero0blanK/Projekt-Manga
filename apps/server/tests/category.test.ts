import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { prismaMock } from './mocks/prismaMock.js';

const now = new Date();
const sampleCategory = {
  id: 'action',
  user_id: null,
  kind: 'manga',
  name: 'Action',
  key: 'action',
  created_at: now,
  updated_at: now,
};

describe('GET /api/category', () => {
  it('400s on an invalid kind query parameter', async () => {
    const res = await request(app).get('/api/category').query({ kind: 'podcast' });
    expect(res.status).toBe(400);
  });
});

describe('GET /api/category/:category_id', () => {
  it('404s when the category does not exist', async () => {
    prismaMock.category.findFirst.mockResolvedValueOnce(null);

    const res = await request(app).get('/api/category/does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });
});

describe('POST /api/category/add', () => {
  it('400s on an empty name without ever checking for duplicates', async () => {
    const res = await request(app)
      .post('/api/category/add')
      .send({ category_name: '', kind: 'manga' });

    expect(res.status).toBe(400);
    expect(prismaMock.category.findFirst).not.toHaveBeenCalled();
  });

  it('400s on a missing name or kind field (not a 500 crash)', async () => {
    const missingAll = await request(app).post('/api/category/add').send({});
    expect(missingAll.status).toBe(400);

    const missingKind = await request(app)
      .post('/api/category/add')
      .send({ category_name: 'Action' });
    expect(missingKind.status).toBe(400);
  });
});

describe('PUT /api/category/update/:category_id', () => {
  it('400s on an empty name', async () => {
    const res = await request(app).put('/api/category/update/action').send({ category_name: '' });

    expect(res.status).toBe(400);
  });

  it('lets a rename change only the case', async () => {
    prismaMock.category.findFirst.mockResolvedValueOnce(sampleCategory);
    prismaMock.category.findFirst.mockResolvedValueOnce(sampleCategory);
    prismaMock.category.update.mockResolvedValueOnce({ ...sampleCategory, name: 'ACTION' });

    const res = await request(app)
      .put('/api/category/update/action')
      .send({ category_name: 'ACTION' });

    expect(res.status).toBe(200);
  });

  it("404s on another identity's category without changing it", async () => {
    prismaMock.category.findFirst.mockResolvedValueOnce(null);

    const res = await request(app)
      .put('/api/category/update/someone-elses')
      .send({ category_name: 'Mine now' });

    expect(res.status).toBe(404);
    expect(prismaMock.category.update).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/category/delete/:category_id', () => {
  it("404s on another identity's category without deleting it", async () => {
    prismaMock.category.findFirst.mockResolvedValueOnce(null);

    const res = await request(app).delete('/api/category/delete/someone-elses');

    expect(res.status).toBe(404);
    expect(prismaMock.category.delete).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/category/:category_id/manga/:manga_id', () => {
  it('removes a title from an owned category', async () => {
    prismaMock.category.findFirst.mockResolvedValueOnce(sampleCategory);

    const res = await request(app).delete('/api/category/action/manga/m-1');

    expect(res.status).toBe(200);
    expect(prismaMock.manga_category.deleteMany).toHaveBeenCalledWith({
      where: { manga_id: 'm-1', category_id: 'action' },
    });
  });
});

describe('POST /api/category/import', () => {
  it('reuses existing names and skips unknown or mismatched-kind titles', async () => {
    prismaMock.manga.findMany.mockResolvedValueOnce([
      { id: 'm-1', kind: 'manga' },
      { id: 'a-1', kind: 'anime' },
    ]);
    prismaMock.category.findFirst.mockResolvedValue(sampleCategory);
    prismaMock.manga.findFirst.mockResolvedValue({ id: 'm-1', kind: 'manga' });

    const res = await request(app)
      .post('/api/category/import')
      .send({ categories: [{ name: 'Action', kind: 'manga', manga_ids: ['m-1', 'a-1', 'gone'] }] });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ categories: 1, assignments: 1 });
    expect(prismaMock.category.create).not.toHaveBeenCalled();
  });
});
