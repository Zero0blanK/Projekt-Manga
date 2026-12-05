const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { databaseFileName } = require('../dist/main/db/database-name.js');
const { runMigrations } = require('../dist/main/db/migrate.js');
const { requireSecureAccountTransport } = require('../dist/main/secure-transport.js');
const { DEFAULT_API_URL, resolveApiUrl } = require('../dist/shared/config.js');

test('desktop API URL resolves in development without an override', () => {
  const previous = process.env.PROJEKT_MANGA_API_URL;
  try {
    delete process.env.PROJEKT_MANGA_API_URL;
    assert.equal(resolveApiUrl(), DEFAULT_API_URL);
  } finally {
    if (previous === undefined) delete process.env.PROJEKT_MANGA_API_URL;
    else process.env.PROJEKT_MANGA_API_URL = previous;
  }
});

test('account cache filenames are distinct and do not mount the legacy mixed cache', () => {
  const anonymous = databaseFileName(null);
  const first = databaseFileName('account-a');
  const second = databaseFileName('account-b');
  assert.notEqual(first, second);
  assert.notEqual(first, anonymous);
  assert.notEqual(second, anonymous);
  assert.notEqual(anonymous, 'local.db');
  assert.ok(!first.includes('account-a'));
});

test('authenticated transport accepts HTTPS or loopback HTTP only', () => {
  assert.doesNotThrow(() => requireSecureAccountTransport('https://example.test/api'));
  assert.doesNotThrow(() => requireSecureAccountTransport('http://127.0.0.1:4000/api'));
  assert.throws(() => requireSecureAccountTransport('http://192.168.1.2:4000/api'), /HTTPS/);
  assert.throws(() => requireSecureAccountTransport('http://example.test/api'), /HTTPS/);
});

test('local migrations preserve history and permit source-scoped duplicate slugs', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    runMigrations(db);
    db.prepare(
      'INSERT INTO manga (id, slug, title, source, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('a', '42', 'Title A', 'source-a', new Date().toISOString());
    db.prepare(
      'INSERT INTO manga (id, slug, title, source, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('b', '42', 'Title B', 'source-b', new Date().toISOString());
    db.prepare(
      'INSERT INTO history (id, source, manga_slug, source_manga_id, read_at, last_read) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('h', 'source-b', '42', 'native-b', new Date().toISOString(), new Date().toISOString());
    assert.equal(
      db.prepare('SELECT source_manga_id FROM history WHERE id = ?').get('h').source_manga_id,
      'native-b',
    );
    assert.equal(
      db.prepare('SELECT COUNT(*) AS count FROM manga WHERE slug = ?').get('42').count,
      2,
    );
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});

test('upgrading the legacy slug constraint preserves child records', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations VALUES (1, 'initial_local_schema', '2026-01-01');
      INSERT INTO schema_migrations VALUES (2, 'chapter_manga_id_nullable', '2026-01-01');
      INSERT INTO schema_migrations VALUES (3, 'history_source_manga_id', '2026-01-01');
      CREATE TABLE manga (
        id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL, author TEXT,
        source TEXT, thumbnail_url TEXT, artist TEXT, description TEXT, genres TEXT,
        status TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE chapter (
        id TEXT PRIMARY KEY, manga_id TEXT REFERENCES manga(id) ON DELETE CASCADE, url TEXT,
        name TEXT, scanlator TEXT, chapter_number REAL NOT NULL DEFAULT 0, release_date TEXT,
        page_count INTEGER, updated_at TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE history (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, manga_slug TEXT NOT NULL, chapter_id TEXT,
        last_read TEXT NOT NULL DEFAULT ''
      );
      -- As version 1 created it; later migrations (6: anime_kind, 7: category_kind) alter/rebuild them.
      CREATE TABLE chapter_state (
        chapter_id TEXT PRIMARY KEY REFERENCES chapter(id) ON DELETE CASCADE,
        is_read INTEGER NOT NULL DEFAULT 0, is_bookmark INTEGER NOT NULL DEFAULT 0,
        last_page_read INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
      );
      CREATE TABLE category (
        id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE manga_category (
        manga_id TEXT NOT NULL REFERENCES manga(id) ON DELETE CASCADE,
        category_id TEXT NOT NULL REFERENCES category(id) ON DELETE CASCADE,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (manga_id, category_id)
      );
      INSERT INTO manga (id, slug, title, source, updated_at) VALUES ('a', '42', 'Title A', 'source-a', '2026-01-01');
      INSERT INTO chapter (id, manga_id) VALUES ('chapter-a', 'a');
      INSERT INTO category (id, name, updated_at) VALUES ('cat-1', 'Favorites', '2026-01-01');
      INSERT INTO manga_category (manga_id, category_id, updated_at) VALUES ('a', 'cat-1', '2026-01-01');
    `);
    runMigrations(db);
    assert.deepEqual(
      db
        .prepare('SELECT id, manga_id FROM chapter')
        .all()
        .map((row) => ({ ...row })),
      [{ id: 'chapter-a', manga_id: 'a' }],
    );
    // Version 5: the old id is kept as the row id and becomes the source key, scoped to
    // the owning title.
    assert.deepEqual(
      { ...db.prepare('SELECT source, manga_slug, source_chapter_key FROM chapter').get() },
      { source: 'source-a', manga_slug: '42', source_chapter_key: 'chapter-a' },
    );
    // Version 7: existing categories default to 'manga', keep their links, and allow the
    // same name for another kind.
    assert.deepEqual(
      { ...db.prepare('SELECT id, kind, name FROM category WHERE id = ?').get('cat-1') },
      { id: 'cat-1', kind: 'manga', name: 'Favorites' },
    );
    assert.equal(
      db.prepare('SELECT COUNT(*) AS count FROM manga_category WHERE category_id = ?').get('cat-1')
        .count,
      1,
    );
    db.prepare('INSERT INTO category (id, kind, name, updated_at) VALUES (?, ?, ?, ?)').run(
      'cat-2',
      'anime',
      'Favorites',
      new Date().toISOString(),
    );
    db.prepare(
      'INSERT INTO manga (id, slug, title, source, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('b', '42', 'Title B', 'source-b', new Date().toISOString());
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});
