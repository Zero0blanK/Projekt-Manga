const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const connection = require('../dist/main/db/connection.js');
const authCache = require('../dist/main/auth-cache.js');
const { runMigrations } = require('../dist/main/db/migrate.js');

/** A chapter of source-a/slug-1 as the server sends it: row id plus the source's key. */
const serverChapter = (id, chapter_number, extra = {}) => ({
  id,
  source: 'source-a',
  manga_slug: 'slug-1',
  source_chapter_key: id,
  manga_id: 'manga-1',
  chapter_number,
  ...extra,
});

/** How the renderer names a chapter of source-a/slug-1. */
const ref = (key, extra = {}) => ({
  source: 'source-a',
  manga_slug: 'slug-1',
  source_chapter_key: key,
  ...extra,
});

async function withStore(run) {
  const db = new DatabaseSync(':memory:');
  const originalGetDb = connection.getDb;
  const originalGetCachedSession = authCache.getCachedSession;
  try {
    db.exec('PRAGMA foreign_keys = ON');
    runMigrations(db);
    connection.getDb = () => db;
    authCache.getCachedSession = () => null;
    const { localStore } = require('../dist/main/db/local-store.js');
    return await run(localStore, db);
  } finally {
    connection.getDb = originalGetDb;
    authCache.getCachedSession = originalGetCachedSession;
    db.close();
  }
}

test('desktop progress fills a missing chapter total and marking unread clears the saved page', async () => {
  await withStore((store) => {
    store.upsertManga({
      id: 'manga-1',
      slug: 'slug-1',
      title: 'A title',
      source: 'source-a',
    });
    store.upsertChapter(serverChapter('chapter-3', 3));

    store.updateChapterProgress(ref('chapter-3', { page_count: 10 }), 7);
    assert.equal(store.getMangaDetails('manga-1').chapters[0].last_page_read, 7);
    assert.equal(store.getMangaDetails('manga-1').chapters[0].page_count, 10);

    store.markChapterRead(ref('chapter-3'), false);
    assert.equal(store.getMangaDetails('manga-1').chapters[0].last_page_read, 0);
  });
});

test('syncing an added title links source-only reading history in the desktop cache', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await withStore(async (store, db) => {
      // Read from the source before the title was added: a local row under a local id.
      db.prepare(
        `INSERT INTO chapter (id, source, manga_slug, source_chapter_key, chapter_number, updated_at)
         VALUES (?, 'source-a', 'slug-1', 'chapter-3', 0, ?)`,
      ).run('local-3', new Date().toISOString());
      db.prepare(
        `INSERT INTO history (id, source, manga_slug, chapter_id, read_at, last_read)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('history-1', 'source-a', 'slug-1', 'local-3', '2026-01-01', '2026-01-01');
      db.prepare(
        `INSERT INTO chapter_state (chapter_id, is_read, last_page_read, updated_at)
         VALUES ('local-3', 0, 4, '2026-01-01')`,
      ).run();
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            data: {
              id: 'manga-1',
              slug: 'slug-1',
              title: 'A title',
              source: 'source-a',
              chapters: [serverChapter('server-row-3', 3, { source_chapter_key: 'chapter-3' })],
            },
          }),
        );

      assert.equal(
        await store.syncMangaFromServer('http://127.0.0.1:4000/api', 'manga-1', null),
        true,
      );
      // The local row was the same chapter: it takes the server's id, keeping its
      // progress and history, instead of sitting beside it as a duplicate.
      const chapters = store.getMangaDetails('manga-1').chapters;
      assert.deepEqual(
        chapters.map((c) => [c.id, c.source_chapter_key, c.last_page_read]),
        [['server-row-3', 'chapter-3', 4]],
      );
      assert.equal(store.listHistory()[0].chapter_id, 'server-row-3');
      assert.equal(store.listHistory()[0].source_chapter_key, 'chapter-3');
      assert.equal(store.listHistory()[0].manga_id, 'manga-1');
      assert.equal(store.listHistory()[0].in_library, true);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('merge reconciliation keeps local progress while replace discards it', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await withStore(async (store) => {
      store.upsertManga({ id: 'manga-1', slug: 'slug-1', title: 'Local', source: 'source-a' });
      store.upsertChapter(serverChapter('chapter-1', 1));
      store.updateChapterProgress(ref('chapter-1'), 8);
      const details = {
        id: 'manga-1',
        slug: 'slug-1',
        title: 'Server',
        source: 'source-a',
        chapters: [serverChapter('chapter-1', 1, { last_page_read: 2 })],
      };
      globalThis.fetch = async (url) => {
        const path = new URL(url).pathname;
        const data = path.endsWith('/manga/details/manga-1')
          ? details
          : path.endsWith('/manga')
            ? [{ id: 'manga-1' }]
            : [];
        return new Response(JSON.stringify({ success: true, data }), {
          headers: { 'Content-Type': 'application/json' },
        });
      };

      await store.reconcileRestoreFromServer('http://127.0.0.1:4000/api', 'merge');
      assert.equal(store.getMangaDetails('manga-1').chapters[0].last_page_read, 8);
      await store.reconcileRestoreFromServer('http://127.0.0.1:4000/api', 'replace');
      assert.equal(store.getMangaDetails('manga-1').chapters[0].last_page_read, 2);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a replace restore keeps reading done while it ran, and sends it next', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await withStore(async (store) => {
      store.upsertManga({ id: 'manga-1', slug: 'slug-1', title: 'Local', source: 'source-a' });
      store.upsertChapter(serverChapter('chapter-1', 1));
      store.upsertChapter(serverChapter('chapter-2', 2));
      // Before the restore: replaced by it, as a replace should.
      store.updateChapterProgress(ref('chapter-1'), 8);
      const startedAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 5));
      // While it ran: the reader kept going.
      store.updateChapterProgress(ref('chapter-2'), 6);
      store.addHistory({
        source: 'source-a',
        manga_slug: 'slug-1',
        manga_id: 'manga-1',
        title: 'Local',
        source_chapter_key: 'chapter-2',
        pages_read: 6,
        time_read: 30,
      });
      const details = {
        id: 'manga-1',
        slug: 'slug-1',
        title: 'Server',
        source: 'source-a',
        chapters: [
          serverChapter('chapter-1', 1, { last_page_read: 2 }),
          serverChapter('chapter-2', 2, { last_page_read: 0 }),
        ],
      };
      globalThis.fetch = async (url) => {
        const path = new URL(url).pathname;
        const data = path.endsWith('/manga/details/manga-1')
          ? details
          : path.endsWith('/manga')
            ? [{ id: 'manga-1' }]
            : [];
        return new Response(JSON.stringify({ success: true, data }), {
          headers: { 'Content-Type': 'application/json' },
        });
      };

      await store.reconcileRestoreFromServer(
        'http://127.0.0.1:4000/api',
        'replace',
        new Date(startedAt).toISOString(),
      );

      const chapters = store.getMangaDetails('manga-1').chapters;
      assert.equal(chapters.find((c) => c.id === 'chapter-1').last_page_read, 2);
      assert.equal(chapters.find((c) => c.id === 'chapter-2').last_page_read, 6);
      // And it waits to be sent, rather than counting as already pushed.
      const pending = store.getPendingChanges();
      assert.deepEqual(
        pending.chapter_state.map((row) => [row.source_chapter_key, row.last_page_read]),
        [['chapter-2', 6]],
      );
      assert.equal(pending.history.length, 1);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a stale desktop generation reconciles before it can push offline progress', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await withStore(async (store, db) => {
      authCache.getCachedSession = () => ({
        user_id: 'account-1',
        email: 'reader@example.com',
        device_id: 'device-1',
        session_id: 'session-1',
        cached_at: new Date().toISOString(),
      });
      store.upsertManga({ id: 'manga-1', slug: 'slug-1', title: 'Old', source: 'source-a' });
      store.upsertChapter(serverChapter('chapter-1', 1));
      store.updateChapterProgress(ref('chapter-1'), 8);
      store.setSyncGeneration(0);
      let pushed = false;
      globalThis.fetch = async (url, init) => {
        if (init?.method === 'POST') pushed = true;
        const path = new URL(url).pathname;
        const data = path.endsWith('/sync/generation')
          ? { generation: 1 }
          : path.endsWith('/sync/pull')
            ? {
                generation: 1,
                server_time: new Date().toISOString(),
                has_more: false,
                library: [],
                manga_state: [],
                chapter_state: [],
                manga_category: [],
                history: [],
                categories: [],
              }
            : [];
        return new Response(JSON.stringify({ success: true, data }), {
          headers: { 'Content-Type': 'application/json' },
        });
      };
      const { runSync } = require('../dist/main/sync.js');
      await runSync('http://127.0.0.1:4000/api');
      assert.equal(pushed, false);
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM chapter_state').get().count, 0);
      assert.equal(store.getSyncGeneration(), 1);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sync shares one in-flight run across windows and aborts on logout', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await withStore(async () => {
      authCache.getCachedSession = () => ({
        user_id: 'account-1',
        email: 'reader@example.com',
        device_id: 'device-1',
        session_id: 'session-1',
        cached_at: new Date().toISOString(),
      });
      let requestSignal;
      globalThis.fetch = async (_url, init) => {
        requestSignal = init.signal;
        return new Promise((_resolve, reject) => {
          requestSignal.addEventListener('abort', () => reject(requestSignal.reason), {
            once: true,
          });
        });
      };

      const { cancelActiveSync, runSync } = require('../dist/main/sync.js');
      const first = runSync('http://127.0.0.1:4000/api');
      const duplicate = runSync('http://127.0.0.1:4000/api');
      assert.equal(duplicate, first);
      await new Promise(setImmediate);
      assert.ok(requestSignal);

      cancelActiveSync();
      await assert.rejects(first, /abort|cancel/i);
      assert.equal(requestSignal.aborted, true);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('an interrupted or partially rejected push is retried without advancing its cursor', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await withStore(async (store) => {
      authCache.getCachedSession = () => ({
        user_id: 'account-1',
        email: 'reader@example.com',
        device_id: 'device-1',
        session_id: 'session-1',
        cached_at: new Date().toISOString(),
      });
      store.upsertManga({ id: 'manga-1', slug: 'slug-1', title: 'A title', source: 'source-a' });
      store.upsertChapter(serverChapter('chapter-1', 1));
      store.updateChapterProgress(ref('chapter-1'), 6);
      store.setSyncGeneration(0);

      let failure = 'network';
      const pushBodies = [];
      const requests = [];
      globalThis.fetch = async (url, init) => {
        const path = new URL(url).pathname;
        requests.push(path);
        if (path.endsWith('/sync/generation')) {
          return new Response(JSON.stringify({ success: true, data: { generation: 0 } }));
        }
        if (path.endsWith('/sync/push')) {
          pushBodies.push(JSON.parse(init.body));
          if (failure === 'network') throw new Error('fixture connection interrupted');
          const failed = failure === 'partial' ? ['chapter-1'] : [];
          const data = Object.fromEntries(
            ['library', 'manga_state', 'chapter_state', 'manga_category', 'history'].map(
              (domain) => [
                domain,
                { applied: 0, failed: domain === 'chapter_state' ? failed : [] },
              ],
            ),
          );
          return new Response(JSON.stringify({ success: true, data }));
        }
        if (path.endsWith('/sync/pull')) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                server_time: new Date().toISOString(),
                has_more: false,
                library: [],
                manga_state: [],
                chapter_state: [],
                manga_category: [],
                history: [],
                categories: [],
              },
            }),
          );
        }
        throw new Error(`Unexpected sync request ${path}`);
      };

      const { runSync } = require('../dist/main/sync.js');
      await assert.rejects(runSync('http://127.0.0.1:4000/api'), /interrupted/);
      assert.equal(store.getSyncCursor().last_pushed_at, null);
      assert.equal(
        requests.some((path) => path.endsWith('/sync/pull')),
        false,
      );

      failure = 'partial';
      await runSync('http://127.0.0.1:4000/api');
      assert.equal(store.getSyncCursor().last_pushed_at, null);
      assert.equal(
        requests.some((path) => path.endsWith('/sync/pull')),
        false,
      );

      failure = 'none';
      await runSync('http://127.0.0.1:4000/api');
      assert.ok(store.getSyncCursor().last_pushed_at);
      assert.equal(pushBodies.length, 3);
      for (const body of pushBodies) {
        assert.equal(body.chapter_state.length, 1);
        assert.deepEqual(
          [
            body.chapter_state[0].source,
            body.chapter_state[0].manga_slug,
            body.chapter_state[0].source_chapter_key,
          ],
          ['source-a', 'slug-1', 'chapter-1'],
        );
        assert.equal(body.chapter_state[0].chapter_id, undefined);
        assert.equal(body.chapter_state[0].last_page_read, 6);
      }
      assert.equal(
        requests.some((path) => path.endsWith('/sync/pull')),
        true,
      );
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a chapter the server relinked arrives as a new key on the same row', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await withStore(async (store, db) => {
      store.upsertManga({ id: 'manga-1', slug: 'slug-1', title: 'A title', source: 'source-a' });
      store.upsertChapter(serverChapter('row-5', 5, { source_chapter_key: 'old-5' }));
      store.upsertChapter(serverChapter('gone-6', 6));
      store.upsertChapter(serverChapter('kept-7', 7));
      // Not yet pushed: the server never saw this progress.
      store.updateChapterProgress(ref('old-5'), 9);
      store.updateChapterProgress(ref('kept-7'), 2);
      db.prepare(
        `INSERT INTO history (id, source, manga_slug, chapter_id, read_at, last_read)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('history-1', 'source-a', 'slug-1', 'row-5', '2026-01-01', '2026-01-01');
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            data: {
              id: 'manga-1',
              slug: 'slug-1',
              title: 'A title',
              source: 'source-a',
              chapters: [serverChapter('row-5', 5, { source_chapter_key: 'new-5' })],
            },
          }),
        );

      assert.equal(
        await store.syncMangaFromServer('http://127.0.0.1:4000/api', 'manga-1', null),
        true,
      );
      const chapters = store.getMangaDetails('manga-1').chapters;
      // gone-6 had nothing hanging off it; kept-7 has unpushed progress.
      assert.deepEqual(chapters.map((c) => c.id).sort(), ['kept-7', 'row-5']);
      const relinked = chapters.find((c) => c.id === 'row-5');
      assert.equal(relinked.source_chapter_key, 'new-5');
      assert.equal(relinked.last_page_read, 9);
      assert.equal(store.listHistory()[0].chapter_id, 'row-5');
      assert.equal(store.listHistory()[0].source_chapter_key, 'new-5');
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('folding a local stub into a chapter that has history leaves one live history row', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await withStore(async (store, db) => {
      store.upsertManga({ id: 'manga-1', slug: 'slug-1', title: 'A title', source: 'source-a' });
      store.upsertChapter(serverChapter('row-5', 5, { source_chapter_key: 'old-5' }));
      // Read here under the source's new key before the relink reached this device.
      db.prepare(
        `INSERT INTO chapter (id, source, manga_slug, source_chapter_key, chapter_number, updated_at)
         VALUES ('stub-5', 'source-a', 'slug-1', 'new-5', 0, ?)`,
      ).run(new Date().toISOString());
      const insertHistory = db.prepare(
        `INSERT INTO history (id, source, manga_slug, chapter_id, read_at, last_read, pages_read, time_read)
         VALUES (?, 'source-a', 'slug-1', ?, ?, ?, ?, ?)`,
      );
      insertHistory.run('history-kept', 'row-5', '2026-01-01', '2026-01-01', 4, 1000);
      insertHistory.run('history-stub', 'stub-5', '2026-02-01', '2026-02-01', 9, 500);
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            data: {
              id: 'manga-1',
              slug: 'slug-1',
              title: 'A title',
              source: 'source-a',
              chapters: [serverChapter('row-5', 5, { source_chapter_key: 'new-5' })],
            },
          }),
        );

      assert.equal(
        await store.syncMangaFromServer('http://127.0.0.1:4000/api', 'manga-1', null),
        true,
      );
      const live = store.listHistory();
      assert.deepEqual(
        live.map((entry) => [entry.id, entry.chapter_id]),
        [['history-kept', 'row-5']],
      );
      const kept = db.prepare(`SELECT * FROM history WHERE id = 'history-kept'`).get();
      assert.equal(kept.last_read, '2026-02-01');
      assert.equal(kept.pages_read, 9);
      assert.equal(kept.time_read, 1500);
      // The stub's row stays as a tombstone, so the next push removes it everywhere.
      const tombstone = db.prepare(`SELECT * FROM history WHERE id = 'history-stub'`).get();
      assert.ok(tombstone.deleted_at);
      assert.equal(tombstone.chapter_id, 'row-5');
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the same source key under two titles stays two chapters', async () => {
  await withStore((store) => {
    store.markChapterRead(ref('chapter-1'), true);
    store.markChapterRead(ref('chapter-1', { manga_slug: 'other-title' }), false);
    store.updateChapterProgress(ref('chapter-1', { manga_slug: 'other-title' }), 3);

    const pending = store.getPendingChanges().chapter_state;
    assert.deepEqual(
      pending
        .map((row) => [row.manga_slug, row.source_chapter_key, row.is_read, row.last_page_read])
        .sort(),
      [
        ['other-title', 'chapter-1', false, 3],
        ['slug-1', 'chapter-1', true, 0],
      ],
    );
  });
});

test('a pulled state for a chapter this device never stored stands up a row by its key', async () => {
  await withStore((store) => {
    const result = store.applyPulledChanges({
      server_time: new Date().toISOString(),
      library: [],
      manga_state: [],
      chapter_state: [
        {
          ...ref('chapter-9'),
          is_read: true,
          is_bookmark: false,
          last_page_read: 0,
          updated_at: '2026-02-01T00:00:00.000Z',
        },
      ],
      manga_category: [],
      history: [],
      categories: [],
    });

    assert.equal(result.skippedCount, 0);
    store.markChapterRead(ref('chapter-9'), false);
    assert.equal(store.getPendingChanges().chapter_state[0].source_chapter_key, 'chapter-9');
  });
});

test('desktop episode position resumes, marks watched at 90%, and does not queue a sync push', async () => {
  await withStore((store, db) => {
    store.upsertManga({
      id: 'manga-1',
      slug: 'slug-1',
      title: 'A show',
      source: 'source-a',
      kind: 'anime',
    });
    store.upsertChapter(serverChapter('ep-1', 1));

    store.updateEpisodePosition(ref('ep-1'), 600, 1440, false);
    let details = store.getMangaDetails('manga-1');
    assert.equal(details.kind, 'anime');
    assert.equal(details.chapters[0].last_position_sec, 600);
    assert.equal(details.chapters[0].duration_sec, 1440);
    assert.equal(details.chapters[0].is_read, false);
    const stamp = db.prepare('SELECT updated_at FROM chapter_state').get().updated_at;
    assert.equal(stamp, '1970-01-01T00:00:00.000Z');

    store.updateEpisodePosition(ref('ep-1'), 1300, 1440, true);
    details = store.getMangaDetails('manga-1');
    assert.equal(details.chapters[0].last_position_sec, 1300);
    assert.equal(details.chapters[0].is_read, true);
  });
});

test('desktop listHistory returns kind, last_position_sec, and duration_sec for anime entries', async () => {
  await withStore((store) => {
    store.upsertManga({
      id: 'anime-1',
      slug: 'slug-anime',
      title: 'Frieren',
      source: 'aniyomi-1',
      kind: 'anime',
    });
    store.upsertChapter(
      serverChapter('ep-1', 1, {
        source: 'aniyomi-1',
        manga_slug: 'slug-anime',
        manga_id: 'anime-1',
        source_chapter_key: 'ep-1',
      }),
    );
    store.updateEpisodePosition(
      { source: 'aniyomi-1', manga_slug: 'slug-anime', source_chapter_key: 'ep-1' },
      540,
      1440,
      false,
    );
    store.addHistory({
      source: 'aniyomi-1',
      manga_id: 'anime-1',
      manga_slug: 'slug-anime',
      title: 'Frieren',
      source_chapter_key: 'ep-1',
      pages_read: 1,
      time_read: 540,
    });
    // Source-only aniyomi read without a local manga row resolves kind via source prefix.
    store.addHistory({
      source: 'aniyomi-2',
      manga_slug: 'preview-show',
      title: 'Preview Show',
      source_chapter_key: 'ep-preview',
      pages_read: 1,
      time_read: 30,
    });

    const entries = store.listHistory();
    const linked = entries.find((entry) => entry.manga_slug === 'slug-anime');
    const preview = entries.find((entry) => entry.manga_slug === 'preview-show');
    assert.equal(linked.kind, 'anime');
    assert.equal(linked.last_position_sec, 540);
    assert.equal(linked.duration_sec, 1440);
    assert.equal(preview.kind, 'anime');
    assert.equal(preview.last_position_sec, 0);
    assert.equal(preview.duration_sec, null);
  });
});

test('local categories are scoped by kind, reject mismatched assignments, and round-trip via sync', async () => {
  await withStore((store) => {
    store.upsertManga({
      id: 'manga-1',
      slug: 'slug-m',
      title: 'A manga',
      source: 'source-a',
      kind: 'manga',
    });
    store.upsertManga({
      id: 'anime-1',
      slug: 'slug-a',
      title: 'An anime',
      source: 'aniyomi-1',
      kind: 'anime',
    });

    const mangaFav = store.addCategory('Favorites', 'manga');
    const animeFav = store.addCategory('Favorites', 'anime');
    assert.notEqual(mangaFav.id, animeFav.id);
    assert.throws(() => store.addCategory('favorites', 'manga'), /already exists/i);

    assert.deepEqual(
      store.listCategories('manga').map((c) => [c.name, c.kind]),
      [['Favorites', 'manga']],
    );
    assert.deepEqual(
      store.listCategories('anime').map((c) => [c.name, c.kind]),
      [['Favorites', 'anime']],
    );

    store.assignMangaToCategory('manga-1', mangaFav.id);
    store.assignMangaToCategory('anime-1', animeFav.id);
    assert.throws(() => store.assignMangaToCategory('anime-1', mangaFav.id), /Cannot assign/i);
    assert.throws(() => store.assignMangaToCategory('manga-1', animeFav.id), /Cannot assign/i);

    const pending = store.getPendingChanges().manga_category;
    assert.deepEqual(
      pending
        .map((row) => [row.manga_id, row.category_name, row.category_kind])
        .sort((a, b) => a[0].localeCompare(b[0])),
      [
        ['anime-1', 'Favorites', 'anime'],
        ['manga-1', 'Favorites', 'manga'],
      ],
    );

    // Pull renumbered server ids for the same (kind, name) pairs without colliding across kinds.
    const pulledAt = new Date(Date.now() + 10_000).toISOString();
    store.applyPulledChanges({
      server_time: pulledAt,
      library: [],
      manga_state: [],
      chapter_state: [],
      manga_category: [
        {
          manga_id: 'manga-1',
          category_id: 'server-manga-fav',
          deleted_at: null,
          updated_at: pulledAt,
        },
        {
          manga_id: 'anime-1',
          category_id: 'server-anime-fav',
          deleted_at: null,
          updated_at: pulledAt,
        },
      ],
      history: [],
      categories: [
        { id: 'server-manga-fav', name: 'Favorites', kind: 'manga' },
        { id: 'server-anime-fav', name: 'Favorites', kind: 'anime' },
      ],
    });

    assert.deepEqual(
      store
        .listCategories()
        .map((c) => [c.id, c.name, c.kind])
        .sort(),
      [
        ['server-anime-fav', 'Favorites', 'anime'],
        ['server-manga-fav', 'Favorites', 'manga'],
      ],
    );
  });
});

test('the launch seed pages the library and skips titles unchanged since the last copy', async () => {
  const listing = Array.from({ length: 205 }, (_, i) => ({
    id: `m-${i}`,
    updated_at: '2026-12-01T00:00:00.000Z',
    chapter_count: 1,
    latest_chapter_date: null,
  }));
  const detailsFetched = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const json = (data) => new Response(JSON.stringify({ success: true, data }), { status: 200 });
    if (url.pathname === '/api/manga') {
      const limit = Number(url.searchParams.get('limit'));
      const offset = Number(url.searchParams.get('offset'));
      assert.ok(limit > 0, 'the list is asked for in pages');
      return json(listing.slice(offset, offset + limit));
    }
    if (url.pathname.startsWith('/api/manga/details/')) {
      const id = decodeURIComponent(url.pathname.split('/').pop());
      detailsFetched.push(id);
      return json({
        id,
        slug: `slug-${id}`,
        title: id,
        source: 'source-a',
        chapters: [serverChapter(`${id}-c1`, 1, { manga_slug: `slug-${id}`, manga_id: id })],
      });
    }
    if (url.pathname === '/api/history') return json([]);
    throw new Error(`unexpected ${url}`);
  };
  try {
    await withStore(async (store) => {
      assert.equal((await store.seedFromServer('http://api.test/api')).mangaCount, 205);
      assert.equal(detailsFetched.length, 205);

      detailsFetched.length = 0;
      assert.equal((await store.seedFromServer('http://api.test/api')).mangaCount, 205);
      assert.deepEqual(detailsFetched, [], 'nothing changed, nothing fetched again');

      listing[3] = { ...listing[3], chapter_count: 2 };
      listing[204] = { ...listing[204], updated_at: '2026-12-02T00:00:00.000Z' };
      await store.seedFromServer('http://api.test/api');
      assert.deepEqual(detailsFetched, ['m-3', 'm-204']);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
