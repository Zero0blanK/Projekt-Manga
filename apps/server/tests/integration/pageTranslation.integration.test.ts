import { describe, expect, it } from 'vitest';
import request from 'supertest';
import prisma from '../../src/configs/prisma.config.js';
import app from '../../src/app.js';
import pageTranslations from '../../src/repositories/pageTranslation.repository.js';

const scope = 'ch:test-source:a-manga:chapter-1';
const page = (number: number, extra: object = {}) => ({
  scope,
  page: `p${number}`,
  target: 'en' as const,
  model: 'local:hy-mt3-7b',
  regions: [{ text: `Line ${number}`, x: 0.1, y: 0.2, w: 0.3, h: 0.1 }],
  sourceTexts: [`行${number}`],
  shown: true,
  ...extra,
});

describe('saved page translations on a real database', () => {
  it('saves a page, overwrites it, and lists the chapter for its language', async () => {
    expect((await request(app).put('/api/translate/saved').send(page(1))).status).toBe(200);
    await request(app).put('/api/translate/saved').send(page(2));
    await request(app)
      .put('/api/translate/saved')
      .send(page(1, { regions: [{ text: 'Again', x: 0, y: 0, w: 1, h: 1 }] }));
    await request(app)
      .put('/api/translate/saved')
      .send(page(1, { target: 'es' }));

    const res = await request(app).get('/api/translate/saved').query({ scope, target: 'en' });
    expect(res.status).toBe(200);
    const pages = res.body.data.pages as Array<{ page: string; regions: unknown[] }>;
    expect(pages.map((saved) => saved.page).sort()).toEqual(['p1', 'p2']);
    expect(pages.find((saved) => saved.page === 'p1')).toMatchObject({
      regions: [{ text: 'Again' }],
      sourceTexts: ['行1'],
      model: 'local:hy-mt3-7b',
      shown: true,
    });
    expect(await prisma.page_translation.count()).toBe(3);
  });

  it('keeps Show original, and clears a page, a chapter or everything', async () => {
    await request(app).put('/api/translate/saved').send(page(1));
    await request(app).put('/api/translate/saved').send(page(2));
    await request(app)
      .put('/api/translate/saved')
      .send(page(1, { scope: 'local:archive-9' }));

    const hidden = await request(app)
      .patch('/api/translate/saved/visibility')
      .send({ scope, page: 'p1', target: 'en', shown: false });
    expect(hidden.body.data).toEqual({ saved: true });
    const saved = await pageTranslations.list(null, scope, 'en');
    expect(saved.find((entry) => entry.page === 'p1')?.shown).toBe(false);

    expect(
      (await request(app).delete('/api/translate/saved').query({ scope, page: 'p2' })).body.data,
    ).toEqual({ removed: 1 });
    expect((await request(app).get('/api/translate/saved/count')).body.data).toEqual({ count: 2 });
    expect((await request(app).delete('/api/translate/saved').query({ page: 'p1' })).status).toBe(
      400,
    );
    expect((await request(app).delete('/api/translate/saved')).body.data).toEqual({ removed: 2 });
  });

  it("keeps each account's pages apart from the anonymous library's", async () => {
    const user = await prisma.user.create({
      data: { email: 'reader@example.com', password_hash: 'not-a-real-hash' },
    });
    await pageTranslations.save(user.id, page(1, { regions: [] }));
    await pageTranslations.save(null, page(1));
    expect(await pageTranslations.list(user.id, scope, 'en')).toHaveLength(1);
    expect((await pageTranslations.list(null, scope, 'en'))[0].regions).toHaveLength(1);
    expect(await pageTranslations.clear(user.id, {})).toBe(1);
    expect(await pageTranslations.count(null)).toBe(1);
  });
});
