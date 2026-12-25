import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import app from '../src/app.js';
import { resetEnvCacheForTests } from '../src/configs/env.js';

describe('remote unauthenticated route hardening and UI settings invariants', () => {
  const originalDataDir = process.env.PROJEKT_MANGA_DATA_DIR;
  let tempDir: string | null = null;

  afterEach(async () => {
    if (originalDataDir === undefined) delete process.env.PROJEKT_MANGA_DATA_DIR;
    else process.env.PROJEKT_MANGA_DATA_DIR = originalDataDir;
    resetEnvCacheForTests();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('denies proxied unauthenticated callers on host-sensitive UI, translation, notification, and key routes', async () => {
    // Presence of X-Forwarded-For proves request is NOT direct loopback (isDirectLoopback -> false).
    const forwarded = { 'X-Forwarded-For': '203.0.113.10' };

    const checks = [
      request(app).get('/api/ui-settings').set(forwarded),
      request(app).put('/api/ui-settings').set(forwarded).send({ settings: {} }),
      request(app).get('/api/translate/settings').set(forwarded),
      request(app)
        .get('/api/translate/saved')
        .query({ scope: 'ch:s:m:1', target: 'en' })
        .set(forwarded),
      request(app).get('/api/translate/saved/count').set(forwarded),
      request(app)
        .post('/api/translate')
        .set(forwarded)
        .send({ texts: ['猫'], target: 'en' }),
      request(app)
        .post('/api/translate/read')
        .set(forwarded)
        .send({ images: ['AAAA'] }),
      request(app).post('/api/translate/page').set(forwarded).send({ image: 'AAAA' }),
      request(app).get('/api/notification-channels').set(forwarded),
      request(app)
        .post('/api/source/demo/keys-from-urls')
        .set(forwarded)
        .send({ manga: ['https://example.com/1'], chapters: [] }),
    ];

    const responses = await Promise.all(checks);
    for (const res of responses) {
      expect(res.status, `${res.req.method} ${res.req.path}`).toBe(403);
    }
  });

  it('enforces monotonic updatedAt conflict (409), key/string caps, and prototype-key stripping on PUT /api/ui-settings', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-ui-conflict-'));
    process.env.PROJEKT_MANGA_DATA_DIR = tempDir;

    const oversizedSettings: Record<string, string | boolean> = {
      __proto__: 'polluted',
      constructor: 'polluted',
      prototype: 'polluted',
      tooLong: 'x'.repeat(4097),
    };
    for (let i = 0; i < 300; i += 1) {
      oversizedSettings[`k${i}`] = true;
    }

    const first = await request(app)
      .put('/api/ui-settings')
      .send({ settings: oversizedSettings, updatedAt: 2_000_000_000_000 });
    expect(first.status).toBe(200);
    const savedKeys = Object.keys(first.body.data.settings);
    expect(savedKeys.length).toBe(256);
    expect(savedKeys).not.toContain('__proto__');
    expect(savedKeys).not.toContain('constructor');
    expect(savedKeys).not.toContain('prototype');
    expect(savedKeys).not.toContain('tooLong');

    // Older timestamp must be rejected with 409 Conflict carrying the newer snapshot.
    const stale = await request(app)
      .put('/api/ui-settings')
      .send({ settings: { theme: 'old' }, updatedAt: 1_999_999_999_999 });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('CONFLICT');
    expect(stale.body.data.updatedAt).toBe(2_000_000_000_000);

    // Newer timestamp succeeds.
    const newer = await request(app)
      .put('/api/ui-settings')
      .send({ settings: { theme: 'fresh' }, updatedAt: 2_000_000_000_001 });
    expect(newer.status).toBe(200);
    expect(newer.body.data.settings).toEqual({ theme: 'fresh' });
  });
});
