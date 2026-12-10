import { rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

interface Migration {
  version: number;
  name: string;
  sql: string;
  disableForeignKeys?: boolean;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_local_schema',
    sql: `
      CREATE TABLE manga (
        id TEXT PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        author TEXT,
        source TEXT,
        thumbnail_url TEXT,
        artist TEXT,
        description TEXT,
        genres TEXT,
        status TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE chapter (
        id TEXT PRIMARY KEY,
        manga_id TEXT NOT NULL REFERENCES manga(id) ON DELETE CASCADE,
        url TEXT,
        name TEXT,
        scanlator TEXT,
        chapter_number REAL NOT NULL,
        release_date TEXT,
        page_count INTEGER,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_chapter_manga_id ON chapter(manga_id);

      CREATE TABLE chapter_state (
        chapter_id TEXT PRIMARY KEY REFERENCES chapter(id) ON DELETE CASCADE,
        is_read INTEGER NOT NULL DEFAULT 0,
        is_bookmark INTEGER NOT NULL DEFAULT 0,
        last_page_read INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE manga_state (
        manga_id TEXT PRIMARY KEY REFERENCES manga(id) ON DELETE CASCADE,
        in_library INTEGER NOT NULL DEFAULT 0,
        is_bookmarked INTEGER NOT NULL DEFAULT 0,
        shelf_status TEXT,
        notification_read INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE history (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        manga_id TEXT,
        manga_slug TEXT NOT NULL,
        title TEXT,
        thumbnail_url TEXT,
        chapter_id TEXT,
        read_at TEXT NOT NULL,
        last_read TEXT NOT NULL,
        pages_read INTEGER NOT NULL DEFAULT 0,
        time_read INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT
      );
      CREATE INDEX idx_history_manga_slug ON history(manga_slug);

      CREATE TABLE category (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE manga_category (
        manga_id TEXT NOT NULL REFERENCES manga(id) ON DELETE CASCADE,
        category_id TEXT NOT NULL REFERENCES category(id) ON DELETE CASCADE,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (manga_id, category_id)
      );

      CREATE TABLE sync_meta (
        domain TEXT PRIMARY KEY,
        last_pulled_at TEXT,
        last_pushed_at TEXT
      );
    `,
  },
  {
    version: 2,
    name: 'chapter_manga_id_nullable',
    disableForeignKeys: true,
    sql: `
      CREATE TABLE chapter_new (
        id TEXT PRIMARY KEY,
        manga_id TEXT REFERENCES manga(id) ON DELETE CASCADE,
        url TEXT,
        name TEXT,
        scanlator TEXT,
        chapter_number REAL NOT NULL,
        release_date TEXT,
        page_count INTEGER,
        updated_at TEXT NOT NULL
      );

      INSERT INTO chapter_new (id, manga_id, url, name, scanlator, chapter_number, release_date, page_count, updated_at)
        SELECT id, manga_id, url, name, scanlator, chapter_number, release_date, page_count, updated_at FROM chapter;

      DROP TABLE chapter;
      ALTER TABLE chapter_new RENAME TO chapter;
      CREATE INDEX idx_chapter_manga_id ON chapter(manga_id);
    `,
  },
  {
    version: 3,
    name: 'history_source_manga_id',
    sql: 'ALTER TABLE history ADD COLUMN source_manga_id TEXT;',
  },
  {
    version: 4,
    name: 'source_scoped_manga_slug',
    disableForeignKeys: true,
    sql: `
      CREATE TABLE manga_new (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        author TEXT,
        source TEXT,
        thumbnail_url TEXT,
        artist TEXT,
        description TEXT,
        genres TEXT,
        status TEXT,
        updated_at TEXT NOT NULL,
        UNIQUE(source, slug)
      );
      INSERT INTO manga_new (id, slug, title, author, source, thumbnail_url, artist, description, genres, status, updated_at)
        SELECT id, slug, title, author, source, thumbnail_url, artist, description, genres, status, updated_at FROM manga;
      DROP TABLE manga;
      ALTER TABLE manga_new RENAME TO manga;
    `,
  },
  {
    version: 5,
    name: 'chapter_source_key',
    disableForeignKeys: true,
    sql: `
      CREATE TABLE chapter_new (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        manga_slug TEXT NOT NULL,
        source_chapter_key TEXT NOT NULL,
        manga_id TEXT REFERENCES manga(id) ON DELETE CASCADE,
        url TEXT,
        name TEXT,
        scanlator TEXT,
        chapter_number REAL NOT NULL,
        release_date TEXT,
        page_count INTEGER,
        updated_at TEXT NOT NULL,
        UNIQUE(source, manga_slug, source_chapter_key)
      );
      INSERT INTO chapter_new (id, source, manga_slug, source_chapter_key, manga_id, url, name, scanlator, chapter_number, release_date, page_count, updated_at)
        SELECT
          c.id,
          COALESCE(m.source, (SELECT h.source FROM history h WHERE h.chapter_id = c.id ORDER BY h.last_read DESC, h.id DESC LIMIT 1), ''),
          COALESCE(m.slug, (SELECT h.manga_slug FROM history h WHERE h.chapter_id = c.id ORDER BY h.last_read DESC, h.id DESC LIMIT 1), ''),
          c.id,
          c.manga_id, c.url, c.name, c.scanlator, c.chapter_number, c.release_date, c.page_count, c.updated_at
        FROM chapter c
        LEFT JOIN manga m ON m.id = c.manga_id;
      DROP TABLE chapter;
      ALTER TABLE chapter_new RENAME TO chapter;
      CREATE INDEX idx_chapter_manga_id ON chapter(manga_id);
    `,
  },
  {
    version: 6,
    name: 'anime_kind',
    sql: `
      ALTER TABLE manga ADD COLUMN kind TEXT NOT NULL DEFAULT 'manga';
      ALTER TABLE chapter ADD COLUMN duration_sec INTEGER;
      ALTER TABLE chapter_state ADD COLUMN last_position_sec INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 7,
    name: 'category_kind',
    disableForeignKeys: true,
    sql: `
      CREATE TABLE category_new (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL DEFAULT 'manga',
        name TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(kind, name)
      );
      INSERT INTO category_new (id, kind, name, updated_at)
        SELECT id, 'manga', name, updated_at FROM category;
      DROP TABLE category;
      ALTER TABLE category_new RENAME TO category;
    `,
  },
  {
    version: 8,
    name: 'manga_server_version',
    // What the server's library list said about the title when it was last copied here,
    // so the launch seed can skip titles that haven't changed (see seedFromServer).
    sql: 'ALTER TABLE manga ADD COLUMN server_version TEXT;',
  },
];

function ensureMigrationsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
}

function backupBeforeMigrating(db: DatabaseSync, version: number): void {
  const location = db.location();
  if (!location) return;
  const backup = `${location}.before-v${version + 1}.bak`;
  try {
    rmSync(backup, { force: true });
    db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  } catch {
    console.warn('[db] Could not back up the local database before migrating');
  }
}

export function runMigrations(db: DatabaseSync): void {
  ensureMigrationsTable(db);

  const appliedVersions = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((row) => row.version as number),
  );

  const latestKnown = Math.max(...MIGRATIONS.map((m) => m.version));
  const newest = Math.max(0, ...appliedVersions);
  if (newest > latestKnown) {
    throw new Error(
      `This local database was created by a newer version of Projekt Manga (schema ${newest}, this app supports up to ${latestKnown}). Update the app to open it.`,
    );
  }

  const pending = MIGRATIONS.filter((m) => !appliedVersions.has(m.version)).sort(
    (a, b) => a.version - b.version,
  );

  if (pending.length > 0 && appliedVersions.size > 0) backupBeforeMigrating(db, newest);

  for (const migration of pending) {
    // PRAGMA foreign_keys is a no-op inside a transaction; toggle outside BEGIN so table
    // rebuilds don't trigger ON DELETE CASCADE on chapter_state.
    if (migration.disableForeignKeys) {
      db.exec('PRAGMA foreign_keys = OFF;');
    }

    db.exec('BEGIN');
    try {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
      if (migration.disableForeignKeys) {
        const violations = db.prepare('PRAGMA foreign_key_check').all();
        if (violations.length > 0) {
          throw new Error(
            `Migration ${migration.version} (${migration.name}) left ${violations.length} foreign key violation(s)`,
          );
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally {
      if (migration.disableForeignKeys) {
        db.exec('PRAGMA foreign_keys = ON;');
      }
    }
  }
}
