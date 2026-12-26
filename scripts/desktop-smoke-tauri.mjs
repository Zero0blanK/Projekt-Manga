import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { replaceBackupBodySchema } from '@projekt-manga/schemas';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const exeName = isWin ? 'projekt-manga-tauri.exe' : 'projekt-manga-tauri';
const sandboxName = isWin ? 'pm-sandbox.exe' : 'pm-sandbox';
const installedExe = process.env.PROJEKT_MANGA_SMOKE_EXE;
const exePath = installedExe ?? path.join(root, 'target', 'release', exeName);
const sandboxPath = path.join(root, 'target', 'release', sandboxName);
const webSpaDir = path.join(root, 'apps', 'web', 'dist-spa');
let base;
let nativeToken;

async function req(urlPath, init = {}) {
  const res = await fetch(`${base}${urlPath}`, {
    ...init,
    signal: AbortSignal.timeout(5000),
    headers: {
      'Content-Type': 'application/json',
      'X-Projektmanga-Desktop-Token': nativeToken,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-json
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function waitForHealth(child, dataDir) {
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) {
      throw new Error(`Tauri desktop exited early with code ${child.exitCode}`);
    }
    try {
      const instance = JSON.parse(
        fs.readFileSync(path.join(dataDir, 'desktop-instance.json'), 'utf8'),
      );
      assert.equal(instance.pid, child.pid);
      base = `http://127.0.0.1:${instance.port}`;
      assert.equal(typeof instance.token, 'string');
      nativeToken = instance.token;
      const r = await req('/api/health');
      if (r.status === 200 && r.json?.success === true && r.json?.data?.ok) return r.json.data;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Timed out waiting for embedded Rust pm-server /api/health');
}

async function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (isWin) {
      execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // already gone
  }
  await new Promise((r) => setTimeout(r, 800));
}

async function launch(dataDir) {
  const env = { ...process.env, PROJEKT_MANGA_DATA_DIR: dataDir };
  env.WEBVIEW2_USER_DATA_FOLDER = path.join(dataDir, 'webview');
  if (!isWin) {
    env.XDG_CONFIG_HOME = path.join(dataDir, 'webview-config');
    env.XDG_DATA_HOME = path.join(dataDir, 'webview-data');
    env.XDG_CACHE_HOME = path.join(dataDir, 'webview-cache');
  }
  delete env.PROJEKT_MANGA_WEB_DIR;
  delete env.PROJEKT_MANGA_SANDBOX_BIN;
  // Unpackaged binaries built directly into target/release do not have Tauri's bundled
  // resource_dir/web-spa layout yet, so point them at the checkout's SPA and sandbox.
  // Installed binaries (PROJEKT_MANGA_SMOKE_EXE) must pass without overrides.
  if (!installedExe) {
    env.PROJEKT_MANGA_WEB_DIR = webSpaDir;
    env.PROJEKT_MANGA_SANDBOX_BIN = sandboxPath;
  }
  const child = spawn(exePath, ['--hidden'], {
    env,
    stdio: 'ignore',
  });
  let rejectSpawn;
  const spawnError = new Promise((_, reject) => {
    rejectSpawn = reject;
  });
  child.once('error', rejectSpawn);
  try {
    const health = await Promise.race([waitForHealth(child, dataDir), spawnError]);
    assert.equal(health.runtime, 'rust-axum');
    return child;
  } catch (error) {
    await killTree(child);
    throw error;
  }
}

function seedElectronCache(dir) {
  const cache = new DatabaseSync(path.join(dir, 'local-anonymous.db'));
  try {
    cache.exec(`
      CREATE TABLE manga (id TEXT, source TEXT, slug TEXT, title TEXT, author TEXT, thumbnail_url TEXT,
        artist TEXT, description TEXT, genres TEXT, status TEXT, updated_at TEXT);
      CREATE TABLE manga_state (manga_id TEXT, in_library INTEGER, is_bookmarked INTEGER, shelf_status TEXT, notification_read INTEGER, updated_at TEXT);
      CREATE TABLE chapter (id TEXT, manga_id TEXT, url TEXT, name TEXT, scanlator TEXT, chapter_number REAL, page_count INTEGER, release_date TEXT, updated_at TEXT);
      CREATE TABLE chapter_state (chapter_id TEXT, is_read INTEGER, is_bookmark INTEGER, last_page_read INTEGER, updated_at TEXT);
      CREATE TABLE history (id TEXT, source TEXT, manga_id TEXT, manga_slug TEXT, title TEXT, thumbnail_url TEXT, chapter_id TEXT, read_at TEXT, last_read TEXT, pages_read INTEGER, time_read INTEGER, deleted_at TEXT);
      CREATE TABLE category (id TEXT, name TEXT, updated_at TEXT);
      CREATE TABLE manga_category (manga_id TEXT, category_id TEXT, updated_at TEXT);
      INSERT INTO manga VALUES ('t','legacy','legacy-title','Legacy Electron Title',NULL,NULL,NULL,NULL,NULL,NULL,'2026-12-06T00:00:00Z');
      INSERT INTO manga_state VALUES ('t',1,1,'READING',1,'2026-12-05T00:00:00Z');
      INSERT INTO chapter VALUES ('chapter-key','t','https://example.test/1','Episode 1',NULL,1,12,NULL,'2026-12-06T00:00:00Z');
      INSERT INTO chapter_state VALUES ('chapter-key',1,1,9,'2026-12-05T00:00:00Z');
    `);
  } finally {
    cache.close();
  }
}

async function main() {
  assert.ok(fs.existsSync(exePath), `Missing compiled desktop binary: ${exePath}`);
  if (isWin || !installedExe) {
    const sandbox = installedExe ? path.join(path.dirname(exePath), sandboxName) : sandboxPath;
    assert.ok(fs.existsSync(sandbox), `Missing compiled sandbox binary: ${sandbox}`);
  }

  const tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-tauri-smoke-'));
  let child = null;
  try {
    // Boot #1: brand-new empty data dir — verifies fresh embedded SQLite schema bootstrap!
    child = await launch(tempData);

    const unpaired = await fetch(`${base}/api/auth/me`, { signal: AbortSignal.timeout(5000) });
    assert.equal(unpaired.status, 401, 'Loopback requests require desktop credentials');
    const rejectedOrigin = await req('/api/auth/me', {
      headers: { Origin: 'https://example.invalid' },
    });
    assert.equal(rejectedOrigin.status, 403, 'The capability must not authorize a foreign origin');

    const spa = await req('/');
    assert.equal(spa.status, 200);
    assert.ok(spa.text.includes('<html'), 'SPA HTML served');
    const deepLink = await req('/manga/fixture-deep-link');
    assert.equal(deepLink.status, 200);
    assert.equal(deepLink.text, spa.text);
    for (const extension of ['js', 'css']) {
      const asset = [...spa.text.matchAll(/["'](\/assets\/[^"']+)["']/g)].find((match) =>
        match[1].endsWith(`.${extension}`),
      )?.[1];
      assert.ok(asset, `SPA references a ${extension} resource`);
      const response = await req(asset);
      assert.equal(response.status, 200);
      assert.match(
        response.headers.get('content-type') ?? '',
        extension === 'js' ? /javascript/ : /text\/css/,
      );
    }

    // Add manga + chapter progress + category + backup snapshot
    const added = await req('/api/manga/add', {
      method: 'POST',
      body: JSON.stringify({
        slug: 'smoke-title',
        source: 'mangadex',
        title: 'Smoke Test Title',
        author: 'Tester',
        in_library: true,
        kind: 'manga',
      }),
    });
    assert.equal(added.status, 201);
    const mangaId = added.json.data.id;
    assert.ok(mangaId);

    const mark = await req('/api/chapter/smoke-title/ch-1/mark-read', {
      method: 'POST',
      body: JSON.stringify({ source: 'mangadex', manga_id: mangaId, chapter_number: 1 }),
    });
    assert.equal(mark.status, 200);

    const cat = await req('/api/category/add', {
      method: 'POST',
      body: JSON.stringify({ name: 'Smoke Shelf', kind: 'manga' }),
    });
    assert.ok(cat.status === 200 || cat.status === 201, `expected 200/201, got ${cat.status}`);
    const catId = cat.json.data.id;
    const assign = await req(`/api/category/${catId}/manga/${mangaId}`, { method: 'PUT' });
    assert.equal(assign.status, 200);

    // Export backup, delete manga, then restore via /api/restore/jobs!
    const exported = await req('/api/backup/export');
    assert.equal(exported.status, 200);
    assert.equal(exported.json.data.version, 2);
    assert.equal(exported.json.data.manga.length, 1);
    assert.equal(exported.json.data.manga[0].chapters[0].is_read, true);

    const del = await req(`/api/manga/${mangaId}/delete`, { method: 'DELETE' });
    assert.equal(del.status, 200);

    const preview = await req('/api/restore/preview', {
      method: 'POST',
      body: JSON.stringify({ ...exported.json.data, expectedUserId: null }),
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.data.willAdd, 1);

    const body = {
      jobId: randomUUID(),
      mode: 'replace',
      version: 2,
      expectedUserId: null,
      manga: exported.json.data.manga,
      library: exported.json.data.library ?? [],
      categories: exported.json.data.categories ?? [],
      history: exported.json.data.history ?? [],
    };
    replaceBackupBodySchema.parse(body);
    const job = await req('/api/restore/jobs', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    assert.equal(job.status, 202);
    const jobId = job.json.data.id;

    let done = false;
    for (let i = 0; i < 80; i++) {
      const st = await req(`/api/restore/jobs/${jobId}`);
      assert.notEqual(st.json?.data?.state, 'failed', st.json?.data?.error);
      if (st.json?.data?.state === 'succeeded') {
        done = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(done, 'Restore job completed');

    const cancel = await req('/api/restore/jobs', {
      method: 'POST',
      body: JSON.stringify({
        ...body,
        jobId: randomUUID(),
        manga: [],
        categories: [],
        library: [],
        history: [],
      }),
    });
    assert.equal(cancel.status, 202);
    const cancelled = await req(`/api/restore/jobs/${cancel.json.data.id}?owner=anonymous`, {
      method: 'DELETE',
    });
    assert.equal(cancelled.json.data.state, 'cancelled');

    // Reboot with an Electron cache beside the restored library.
    await killTree(child);
    seedElectronCache(tempData);
    child = await launch(tempData);

    const after = await req('/api/manga');
    assert.equal(after.status, 200);
    assert.equal(after.json.data.length, 2);
    const restored = after.json.data.find((value) => value.title === 'Smoke Test Title');
    assert.ok(restored);
    const restoredDetails = await req(`/api/manga/details/${restored.id}`);
    assert.equal(restoredDetails.json.data.chapters[0].is_read, true);
    const upgraded = after.json.data.find((value) => value.title === 'Legacy Electron Title');
    assert.ok(upgraded);
    const details = await req(`/api/manga/details/${upgraded.id}`);
    assert.equal(details.json.data.chapters[0].last_page_read, 9);
    assert.ok(fs.existsSync(path.join(tempData, 'projektmanga.before-electron-import.db')));
    if (isWin) {
      assert.ok(
        fs.existsSync(path.join(tempData, 'webview')),
        'WebView2 uses a disposable profile',
      );
    }

    // Verify auth, notifications, translation, trackers, torrents, and engines endpoints answer 200
    for (const ep of [
      '/api/auth/me',
      '/api/notification-channels',
      '/api/translate/status',
      '/api/trackers/available',
      '/api/torrents/settings',
      '/api/suwayomi/engine',
      '/api/anime-engine',
      '/api/downloads/orphans',
    ]) {
      const r = await req(ep);
      assert.equal(r.status, 200, `${ep} returned ${r.status}`);
    }

    console.log(
      'Tauri desktop smoke passed (resources, CRUD, restore, cancellation, and Electron cache upgrade after restart).',
    );
  } finally {
    await killTree(child);
    fs.rmSync(tempData, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
