import { describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../../src/app.js';
import prisma from '../../src/configs/prisma.config.js';
import { encryptToken, decryptToken } from '../../src/utils/tokenCrypto.js';

describe('Auth, History Bulk Delete, Active Download Uniqueness & Encryption (real SQLite)', () => {
  it('registers, updates display_name via PATCH /api/auth/me, rotates session on password change, and logs out', async () => {
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email: 'reader@example.com', password: 'password-1234', display_name: 'Initial' });
    expect(reg.status).toBe(201);
    const initialCookies = reg.headers['set-cookie'] as unknown as string[];
    expect(initialCookies?.[0]).toContain('pm_session=');

    const patch = await request(app)
      .patch('/api/auth/me')
      .set('Cookie', initialCookies)
      .send({ display_name: 'Updated Name' });
    expect(patch.status).toBe(200);
    expect(patch.body.data.user.display_name).toBe('Updated Name');

    const pw = await request(app)
      .post('/api/auth/password')
      .set('Cookie', initialCookies)
      .send({ current_password: 'password-1234', new_password: 'new-password-5678' });
    expect(pw.status).toBe(200);
    const rotatedCookies = pw.headers['set-cookie'] as unknown as string[];
    expect(rotatedCookies?.[0]).toContain('pm_session=');
    expect(rotatedCookies?.[0]).not.toBe(initialCookies[0]);

    // Old session cookie was rotated and revoked.
    const oldMe = await request(app).get('/api/auth/me').set('Cookie', initialCookies);
    expect(oldMe.body.data.user).toBeNull();

    // Rotated session cookie stays valid.
    const newMe = await request(app).get('/api/auth/me').set('Cookie', rotatedCookies);
    expect(newMe.body.data.user?.display_name).toBe('Updated Name');

    const logout = await request(app).post('/api/auth/logout').set('Cookie', rotatedCookies);
    expect(logout.status).toBe(200);
    expect(logout.headers['set-cookie']?.[0]).toContain('HttpOnly');
    expect(logout.headers['set-cookie']?.[0]).toContain('SameSite=Lax');
  });

  it('soft-deletes multiple history entries atomically via POST /api/history/delete-many', async () => {
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email: 'hist@example.com', password: 'password-1234' });
    const cookies = reg.headers['set-cookie'] as unknown as string[];
    const userId = reg.body.data.user.id as string;

    const h1 = await prisma.history.create({
      data: { user_id: userId, source: 's1', manga_slug: 'm1', pages_read: 5 },
    });
    const h2 = await prisma.history.create({
      data: { user_id: userId, source: 's1', manga_slug: 'm2', pages_read: 8 },
    });

    const del = await request(app)
      .post('/api/history/delete-many')
      .set('Cookie', cookies)
      .send({ ids: [h1.id, h2.id] });
    expect(del.status).toBe(200);
    expect(del.body.data.deleted).toBe(2);

    const rows = await prisma.history.findMany({ where: { user_id: userId } });
    expect(rows.every((row) => row.deleted_at !== null)).toBe(true);
  });

  it('enforces the partial unique index preventing duplicate active downloads for one chapter', async () => {
    const manga = await prisma.manga.create({
      data: {
        slug: 'dl-manga',
        title: 'DL Manga',
        author: 'Author',
        source: 'src',
        thumbnail_url: 'https://example.com/cover.jpg',
      },
    });
    const chapter = await prisma.chapter.create({
      data: {
        manga_id: manga.id,
        source: 'src',
        manga_slug: 'dl-manga',
        source_chapter_key: 'ch-1',
        url: 'https://example.com/ch-1',
        chapter_number: 1,
      },
    });

    await prisma.download.create({
      data: {
        manga_id: manga.id,
        chapter_id: chapter.id,
        source_id: 'src',
        file_path: '/tmp/dl/ch-1',
        status: 'PENDING',
      },
    });

    await expect(
      prisma.download.create({
        data: {
          manga_id: manga.id,
          chapter_id: chapter.id,
          source_id: 'src',
          file_path: '/tmp/dl/ch-1',
          status: 'DOWNLOADING',
        },
      }),
    ).rejects.toThrow();
  });

  it('round-trips encrypted tracker credentials (including empty plaintext) and rejects tampered tokens cleanly', () => {
    const prev = process.env.TOKEN_ENCRYPTION_KEY;
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      const encrypted = encryptToken('secret-token');
      expect(decryptToken(encrypted)).toBe('secret-token');
      const encryptedEmpty = encryptToken('');
      expect(decryptToken(encryptedEmpty)).toBe('');
      expect(() => decryptToken(`${encrypted}:extra`)).toThrow(/expected iv:authTag:ciphertext/i);
      const [iv, tag] = encrypted.split(':');
      const tampered = [iv, tag, Buffer.from('tampered').toString('base64')].join(':');
      expect(() => decryptToken(tampered)).toThrow(/TOKEN_ENCRYPTION_KEY/i);
    } finally {
      if (prev === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = prev;
    }
  });
});
