import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import app from '../src/app.js';
import {
  resetEnvCacheForTests,
  resolveDatabaseConfig,
  resolveOsDesktopDataDir,
  resolveSharedDataDir,
} from '../src/configs/env.js';
import { sanitizeUiSettingsPayload } from '../src/routes/uiSettings.route.js';
import { verifyPasswordHash } from '../src/services/auth.service.js';

describe('shared data directory and /api/ui-settings', () => {
  const originalDataDir = process.env.PROJEKT_MANGA_DATA_DIR;
  let tempDir: string | null = null;

  afterEach(async () => {
    if (originalDataDir === undefined) {
      delete process.env.PROJEKT_MANGA_DATA_DIR;
    } else {
      process.env.PROJEKT_MANGA_DATA_DIR = originalDataDir;
    }
    resetEnvCacheForTests();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('prefers PROJEKT_MANGA_DATA_DIR over default data folder', () => {
    const dir = resolveSharedDataDir({ PROJEKT_MANGA_DATA_DIR: '/tmp/pm-shared-test' });
    expect(dir).toBe(path.resolve('/tmp/pm-shared-test'));

    const db = resolveDatabaseConfig({
      NODE_ENV: 'test',
      SERVER_PORT: 4000,
      CLIENT_URL: 'http://localhost:3000',
      EXTENSION_REPOSITORY_TRUST_KEYS: '{}',
      PROJEKT_MANGA_DATA_DIR: '/tmp/pm-shared-test',
    });
    expect(db.file).toBe(path.join(path.resolve('/tmp/pm-shared-test'), 'projektmanga.db'));
  });

  it('resolves OS desktop data directories per platform', () => {
    expect(resolveOsDesktopDataDir({ APPDATA: 'C:\\Users\\test\\AppData\\Roaming' }, 'win32')).toBe(
      path.join('C:\\Users\\test\\AppData\\Roaming', '@projekt-manga', 'desktop'),
    );
    expect(resolveOsDesktopDataDir({ XDG_CONFIG_HOME: '/home/test/.cfg' }, 'linux')).toBe(
      path.join('/home/test/.cfg', '@projekt-manga', 'desktop'),
    );
  });

  it('sanitizes and persists UI settings in the shared data directory', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-ui-settings-'));
    process.env.PROJEKT_MANGA_DATA_DIR = tempDir;

    const initial = await request(app).get('/api/ui-settings');
    expect(initial.status).toBe(200);
    expect(initial.body.data).toBeNull();

    const payload = {
      settings: {
        theme: 'obsidian',
        navLabels: true,
        preloadPages: 3,
        invalidObj: { nope: true },
      },
      view: 'compact',
      sort: 'title',
      sortDir: 'asc',
      updatedAt: 1_700_000_000_000,
    };

    const put = await request(app).put('/api/ui-settings').send(payload);
    expect(put.status).toBe(200);
    expect(put.body.data).toEqual({
      settings: { theme: 'obsidian', navLabels: true, preloadPages: 3 },
      view: 'compact',
      sort: 'title',
      sortDir: 'asc',
      updatedAt: 1_700_000_000_000,
    });

    const fetched = await request(app).get('/api/ui-settings');
    expect(fetched.status).toBe(200);
    expect(fetched.body.data).toEqual(put.body.data);

    const disk = JSON.parse(await fs.readFile(path.join(tempDir, 'ui-settings.json'), 'utf8'));
    expect(disk.settings.theme).toBe('obsidian');
    expect(sanitizeUiSettingsPayload('bad')).toBeNull();
  });

  it('verifies Rust pbkdf2 password hashes alongside Node bcrypt hashes', async () => {
    const salt = crypto.randomBytes(16);
    const derived = crypto.pbkdf2Sync('my-shared-pass', salt, 100_000, 32, 'sha256');
    const rustHash = `pbkdf2$100000$${salt.toString('base64')}$${derived.toString('base64')}`;

    expect(await verifyPasswordHash('my-shared-pass', rustHash)).toBe(true);
    expect(await verifyPasswordHash('wrong-pass', rustHash)).toBe(false);
  });
});
