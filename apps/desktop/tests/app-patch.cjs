const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const {
  activateStagedPatch,
  clearActivePatchCache,
  downloadAndStagePatch,
  fetchPatchManifest,
  patchVersionDir,
  readActivePatch,
  readRuntimeManifest,
  rollbackActivePatch,
} = require('../dist/main/app-patch.js');
const { resolveServerPaths } = require('../dist/main/servers.js');
const { startManagedServers } = require('../dist/main/managed-servers.js');
const config = require('../dist/shared/config.js');

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

/** Creates a realistic fake staged desktop + resources tree for patch tests. */
async function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-app-patch-'));
  const desktopDir = path.join(root, 'desktop');
  const stagingDir = path.join(root, 'staging');
  const releaseDir = path.join(root, 'release');
  const userDataDir = path.join(root, 'userData');
  fs.mkdirSync(userDataDir, { recursive: true });

  writeFile(
    path.join(desktopDir, 'package.json'),
    JSON.stringify({
      version: '1.4.2',
      dependencies: { yauzl: '^3.4.0' },
      devDependencies: { electron: '45.5.0' },
    }),
  );
  writeFile(path.join(desktopDir, 'dist', 'main', 'index.js'), 'console.log("shell");');

  // Staging / resources layout (base runtime + app code)
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
  writeFile(path.join(stagingDir, 'node', nodeName), 'fake-node-25-binary');
  writeFile(
    path.join(stagingDir, 'server', 'package.json'),
    JSON.stringify({ name: 'server', type: 'module', dependencies: { libsql: '1.0.0' } }),
  );
  writeFile(path.join(stagingDir, 'server', 'openapi.yaml'), 'openapi: 3.1.0\n');
  writeFile(path.join(stagingDir, 'server', 'dist', 'server.js'), 'console.log("api v1.4.2");');
  writeFile(
    path.join(stagingDir, 'server', 'prisma', 'migrations', '001.sql'),
    'CREATE TABLE t (id INT);',
  );
  writeFile(
    path.join(stagingDir, 'server', 'node_modules', 'libsql', 'package.json'),
    JSON.stringify({ name: 'libsql', version: '1.0.0' }),
  );
  writeFile(
    path.join(stagingDir, 'server', 'node_modules', 'libsql', 'index.js'),
    'export const driver = "shared-native-libsql";',
  );
  writeFile(
    path.join(stagingDir, 'server', 'node_modules', '.prisma', 'client', 'default.js'),
    'module.exports = { prismaVersion: "1.4.2" };',
  );
  writeFile(
    path.join(
      stagingDir,
      'server',
      'node_modules',
      '@projekt-manga',
      'extensions',
      'dist',
      'sandbox',
      'runner.js',
    ),
    'export const sandbox = "1.4.2";',
  );

  writeFile(
    path.join(stagingDir, 'web', 'node_modules', 'next', 'package.json'),
    JSON.stringify({ name: 'next', version: '15.0.0' }),
  );
  writeFile(path.join(stagingDir, 'web', 'apps', 'web', 'server.js'), 'console.log("web v1.4.2");');
  writeFile(path.join(stagingDir, 'web', 'apps', 'web', '.next', 'BUILD_ID'), 'build-142');
  writeFile(
    path.join(stagingDir, 'web', 'apps', 'web', 'public', 'brand', 'logo.txt'),
    'logo-v1.4.2',
  );
  writeFile(
    path.join(stagingDir, 'web', 'apps', 'web', 'public', 'ocr', 'worker.min.js'),
    'heavy-ocr-worker-unchanged',
  );

  const { computeRuntimeManifest } = await import('../scripts/runtime-fingerprint.mjs');
  const { buildPatchBundle, writeDeterministicZip } =
    await import('../scripts/build-patch-bundle.mjs');

  const keypair = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const runtimeManifest = computeRuntimeManifest({
    desktopDir,
    stagingDir,
    patchPublicKeyPem: keypair.publicKey,
  });
  writeFile(
    path.join(stagingDir, 'runtime-manifest.json'),
    JSON.stringify(runtimeManifest, null, 2),
  );

  return {
    root,
    desktopDir,
    stagingDir,
    releaseDir,
    userDataDir,
    runtimeManifest,
    signingKeyPem: keypair.privateKey,
    patchPublicKeyPem: keypair.publicKey,
    computeRuntimeManifest,
    buildPatchBundle: (opts = {}) =>
      buildPatchBundle({ signingKeyPem: keypair.privateKey, ...opts }),
    writeDeterministicZip,
  };
}

test('buildPatchBundle produces deterministic zips and excludes heavy runtime assets', async () => {
  const fixture = await createFixture();
  try {
    const first = fixture.buildPatchBundle({
      stagingDir: fixture.stagingDir,
      releaseDir: fixture.releaseDir,
    });
    const firstBytes = fs.readFileSync(first.zipPath);

    const releaseDir2 = path.join(fixture.root, 'release2');
    const second = fixture.buildPatchBundle({
      stagingDir: fixture.stagingDir,
      releaseDir: releaseDir2,
    });
    const secondBytes = fs.readFileSync(second.zipPath);

    assert.equal(first.manifest.sha256, second.manifest.sha256);
    assert.ok(firstBytes.equals(secondBytes), 'patch ZIP must be byte-for-byte deterministic');
    assert.equal(first.manifest.version, '1.4.2');
    assert.equal(first.manifest.runtimeFingerprint, fixture.runtimeManifest.runtimeFingerprint);

    // Base installed resources stay at 1.4.1 with the exact same runtime fingerprint.
    const resourcesDir = path.join(fixture.root, 'resources-1.4.1');
    fs.cpSync(fixture.stagingDir, resourcesDir, { recursive: true });
    writeFile(
      path.join(resourcesDir, 'runtime-manifest.json'),
      JSON.stringify({ ...fixture.runtimeManifest, version: '1.4.1' }, null, 2),
    );
    writeFile(path.join(resourcesDir, 'server', 'dist', 'server.js'), 'console.log("api v1.4.1");');

    const baseManifest = readRuntimeManifest(resourcesDir);
    assert.equal(baseManifest.version, '1.4.1');

    const zipPayload = fs.readFileSync(first.zipPath);
    const mockFetch = async (url) => {
      const text = String(url);
      if (text.endsWith('/patch-manifest.json')) {
        return new Response(JSON.stringify(first.manifest), { status: 200 });
      }
      if (text.endsWith(`/${first.manifest.asset}`)) {
        return new Response(zipPayload, {
          status: 200,
          headers: { 'Content-Length': String(zipPayload.length) },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const fetchedManifest = await fetchPatchManifest('1.4.2', baseManifest, mockFetch);
    assert.deepEqual(fetchedManifest, first.manifest);

    const progress = [];
    const staged = await downloadAndStagePatch({
      manifest: fetchedManifest,
      resourcesPath: resourcesDir,
      userDataDir: fixture.userDataDir,
      baseVersion: baseManifest.version,
      onProgress: (p) => progress.push(p),
      fetchFn: mockFetch,
    });
    assert.equal(staged.version, '1.4.2');
    assert.equal(progress.at(-1), 100);

    // Before activation, resolveServerPaths still serves the base install.
    const before = resolveServerPaths(resourcesDir, fixture.root, fixture.userDataDir);
    assert.equal(before.activePatchVersion, null);
    assert.ok(before.apiEntry.startsWith(resourcesDir));

    // After activation, resolveServerPaths switches to the patched overlay and junctions
    // resolve shared node_modules + static public/ocr while shipping fresh Prisma/sandbox files.
    activateStagedPatch(fixture.userDataDir, staged);
    const after = resolveServerPaths(resourcesDir, fixture.root, fixture.userDataDir);
    assert.equal(after.activePatchVersion, '1.4.2');
    assert.equal(fs.readFileSync(after.apiEntry, 'utf8'), 'console.log("api v1.4.2");');
    const patchDir = patchVersionDir(fixture.userDataDir, '1.4.2');
    assert.equal(
      fs.readFileSync(path.join(patchDir, 'server', 'node_modules', 'libsql', 'index.js'), 'utf8'),
      'export const driver = "shared-native-libsql";',
    );
    assert.equal(
      fs.readFileSync(
        path.join(patchDir, 'server', 'node_modules', '.prisma', 'client', 'default.js'),
        'utf8',
      ),
      'module.exports = { prismaVersion: "1.4.2" };',
    );
    assert.equal(
      fs.readFileSync(
        path.join(
          patchDir,
          'server',
          'node_modules',
          '@projekt-manga',
          'extensions',
          'dist',
          'sandbox',
          'runner.js',
        ),
        'utf8',
      ),
      'export const sandbox = "1.4.2";',
    );
    assert.equal(
      fs.readFileSync(
        path.join(patchDir, 'web', 'apps', 'web', 'public', 'ocr', 'worker.min.js'),
        'utf8',
      ),
      'heavy-ocr-worker-unchanged',
    );
    assert.equal(
      JSON.parse(
        fs.readFileSync(path.join(patchDir, 'web', 'node_modules', 'next', 'package.json'), 'utf8'),
      ).version,
      '15.0.0',
    );

    // Upgrading the base installer (new baseVersion) automatically retires stale patches.
    const upgradedManifest = { ...baseManifest, version: '1.5.0' };
    assert.equal(readActivePatch(fixture.userDataDir, upgradedManifest), null);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('app-patch rejects unsigned manifests, invalid signatures, SemVer downgrades, and local tampering', async () => {
  const fixture = await createFixture();
  try {
    const built = fixture.buildPatchBundle({
      stagingDir: fixture.stagingDir,
      releaseDir: fixture.releaseDir,
    });
    const resourcesDir = path.join(fixture.root, 'resources-1.4.1');
    fs.cpSync(fixture.stagingDir, resourcesDir, { recursive: true });
    writeFile(
      path.join(resourcesDir, 'runtime-manifest.json'),
      JSON.stringify({ ...fixture.runtimeManifest, version: '1.4.1' }, null, 2),
    );
    const baseManifest = readRuntimeManifest(resourcesDir);

    // Unsigned manifest -> rejected (returns null)
    const unsigned = { ...built.manifest };
    delete unsigned.signature;
    assert.equal(
      await fetchPatchManifest(
        '1.4.2',
        baseManifest,
        async () => new Response(JSON.stringify(unsigned), { status: 200 }),
      ),
      null,
    );

    // Wrong signature -> rejected
    const badSig = { ...built.manifest, signature: Buffer.from('bad-sig').toString('base64') };
    assert.equal(
      await fetchPatchManifest(
        '1.4.2',
        baseManifest,
        async () => new Response(JSON.stringify(badSig), { status: 200 }),
      ),
      null,
    );

    // SemVer downgrade (1.4.0 <= 1.4.1) -> rejected
    assert.equal(
      await fetchPatchManifest(
        '1.4.0',
        baseManifest,
        async () => new Response(JSON.stringify(built.manifest), { status: 200 }),
      ),
      null,
    );

    // Stage and activate a valid signed patch, then tamper with server.js on disk.
    const zipBytes = fs.readFileSync(built.zipPath);
    const staged = await downloadAndStagePatch({
      manifest: built.manifest,
      resourcesPath: resourcesDir,
      userDataDir: fixture.userDataDir,
      baseVersion: baseManifest.version,
      fetchFn: async () => new Response(zipBytes, { status: 200 }),
    });
    activateStagedPatch(fixture.userDataDir, staged);
    assert.equal(readActivePatch(fixture.userDataDir, baseManifest)?.version, '1.4.2');

    // Local tampering in %APPDATA% must be caught and rolled back on next startup!
    const apiEntry = path.join(
      patchVersionDir(fixture.userDataDir, '1.4.2'),
      'server',
      'dist',
      'server.js',
    );
    fs.writeFileSync(apiEntry, 'console.log("pwned");');
    clearActivePatchCache(fixture.userDataDir);
    assert.equal(readActivePatch(fixture.userDataDir, baseManifest), null);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('downloadAndStagePatch rejects corrupted checksums and zip-slip entries', async () => {
  const fixture = await createFixture();
  try {
    const built = fixture.buildPatchBundle({
      stagingDir: fixture.stagingDir,
      releaseDir: fixture.releaseDir,
    });
    const badManifest = { ...built.manifest, sha256: '0'.repeat(64) };
    const zipBytes = fs.readFileSync(built.zipPath);

    await assert.rejects(
      downloadAndStagePatch({
        manifest: badManifest,
        resourcesPath: fixture.stagingDir,
        userDataDir: fixture.userDataDir,
        baseVersion: '1.4.1',
        fetchFn: async () => new Response(zipBytes, { status: 200 }),
      }),
      /checksum/i,
    );

    // Craft a ZIP containing a path traversal entry.
    const evilFile = path.join(fixture.root, 'evil.txt');
    writeFile(evilFile, 'pwned');
    const evilZipPath = path.join(fixture.root, 'evil.zip');
    fixture.writeDeterministicZip(evilZipPath, [{ diskPath: evilFile, zipPath: '../escaped.txt' }]);
    const evilBytes = fs.readFileSync(evilZipPath);
    const evilSha = crypto.createHash('sha256').update(evilBytes).digest('hex');

    await assert.rejects(
      downloadAndStagePatch({
        manifest: {
          ...built.manifest,
          sha256: evilSha,
          size: evilBytes.length,
        },
        resourcesPath: fixture.stagingDir,
        userDataDir: fixture.userDataDir,
        baseVersion: '1.4.1',
        fetchFn: async () => new Response(evilBytes, { status: 200 }),
      }),
      /Unsafe patch entry|invalid relative path/i,
    );
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('startManagedServers rolls back an active patch and boots the base app when start fails', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-patch-rollback-'));
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const basePaths = {
      apiEntry: 'resources/server/dist/server.js',
      webDir: 'resources/web/apps/web',
      webEntry: 'resources/web/apps/web/server.js',
      webStandalone: true,
      nodeBinary: null,
      activePatchVersion: null,
    };
    const patchedPaths = {
      ...basePaths,
      apiEntry: 'userData/app-patches/versions/1.4.2/server/dist/server.js',
      activePatchVersion: '1.4.2',
    };

    const activeFile = path.join(root, 'app-patches', 'active.json');
    writeFile(activeFile, JSON.stringify({ version: '1.4.2' }));

    const startedWith = [];
    const result = await startManagedServers({
      isPackaged: true,
      appPath: path.join('repo', 'apps', 'desktop'),
      resourcesPath: 'resources',
      userDataDir: root,
      resolveTokenKey: () => 'key',
      onApiStarting: () => {},
      onApiReady: () => {},
      onApiFailed: () => {},
      recordStartupError: () => {},
      shouldManageServers: () => true,
      resolveServerPaths: (_res, _app, userData) => (userData ? patchedPaths : basePaths),
      startServers: async (paths) => {
        startedWith.push(paths.activePatchVersion);
        if (paths.activePatchVersion) throw new Error('patched server crashed on boot');
        return {
          apiPort: 41002,
          webPort: 47812,
          ready: Promise.resolve(),
          apiReady: Promise.resolve(),
        };
      },
    });

    assert.equal(result.kind, 'managed');
    assert.deepEqual(startedWith, ['1.4.2', null]);
    assert.equal(fs.existsSync(activeFile), false, 'active.json must be removed on rollback');
  } finally {
    console.warn = originalWarn;
    config.setManagedServerUrls(null);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('updater switches to incremental patch mode when runtime matches and relaunches without NSIS', async () => {
  const fixture = await createFixture();
  const originalFetch = globalThis.fetch;
  try {
    const built = fixture.buildPatchBundle({
      stagingDir: fixture.stagingDir,
      releaseDir: fixture.releaseDir,
    });
    const zipBytes = fs.readFileSync(built.zipPath);

    // Base resources at 1.4.1 with matching runtimeFingerprint
    const resourcesDir = path.join(fixture.root, 'resources');
    fs.cpSync(fixture.stagingDir, resourcesDir, { recursive: true });
    writeFile(
      path.join(resourcesDir, 'runtime-manifest.json'),
      JSON.stringify({ ...fixture.runtimeManifest, version: '1.4.1' }, null, 2),
    );

    globalThis.fetch = async (url) => {
      const text = String(url);
      if (text.endsWith('/patch-manifest.json')) {
        return new Response(JSON.stringify(built.manifest), { status: 200 });
      }
      if (text.endsWith(`/${built.manifest.asset}`)) {
        return new Response(zipBytes, {
          status: 200,
          headers: { 'Content-Length': String(zipBytes.length) },
        });
      }
      return new Response('', { status: 404 });
    };

    const listeners = {};
    let relaunched = 0;
    let quitCalled = 0;
    let exited = null;
    let fullDownloads = 0;
    let quitAndInstalls = 0;

    const autoUpdater = {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      logger: null,
      on: (event, handler) => {
        listeners[event] = handler;
      },
      checkForUpdates: async () => {},
      downloadUpdate: async () => {
        fullDownloads += 1;
      },
      quitAndInstall: () => {
        quitAndInstalls += 1;
      },
    };

    const originalLoad = Module._load;
    Module._load = function (request, ...rest) {
      if (request === 'electron') {
        return {
          app: {
            isPackaged: true,
            getVersion: () => '1.4.1',
            getPath: () => fixture.userDataDir,
            relaunch: () => {
              relaunched += 1;
            },
            quit: () => {
              quitCalled += 1;
            },
            exit: (code) => {
              exited = code;
            },
          },
        };
      }
      if (request === 'electron-updater') return { autoUpdater };
      return originalLoad.call(this, request, ...rest);
    };
    for (const key of Object.keys(require.cache)) {
      if (key.includes(`${path.sep}dist${path.sep}main${path.sep}`)) delete require.cache[key];
    }

    let updater;
    try {
      updater = require('../dist/main/updater.js');
    } finally {
      Module._load = originalLoad;
    }

    updater.initUpdater({ resourcesPath: resourcesDir });
    listeners['update-available']({ version: '1.4.2', releaseNotes: '' });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const offered = updater.getUpdateState();
    assert.equal(offered.status, 'available');
    assert.equal(offered.updateMode, 'patch');
    assert.equal(offered.downloadBytes, built.manifest.size);

    await updater.updateNow();
    assert.equal(fullDownloads, 0, 'must not invoke full electron-updater download');
    assert.equal(updater.getUpdateState().status, 'downloaded');
    assert.equal(updater.getUpdateState().downloadPercent, 100);

    updater.installNow();
    assert.equal(quitAndInstalls, 0, 'incremental patch must relaunch instead of running NSIS');
    assert.equal(relaunched, 1);
    assert.equal(quitCalled, 1, 'incremental patch must quit cleanly through app.quit()');
    assert.equal(exited, null, 'incremental patch must not bypass quit hooks via app.exit()');

    // On next launch, updater sees currentVersion === '1.4.2' and treats 1.4.2 as up-to-date!
    updater.initUpdater({ resourcesPath: resourcesDir });
    assert.equal(updater.getUpdateState().currentVersion, '1.4.2');
    listeners['update-available']({ version: '1.4.2', releaseNotes: '' });
    assert.equal(updater.getUpdateState().status, 'up-to-date');
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('updater surfaces a native OS notification for background updates when unfocused', async () => {
  const fixture = await createFixture();
  const originalFetch = globalThis.fetch;
  try {
    const built = fixture.buildPatchBundle({
      stagingDir: fixture.stagingDir,
      releaseDir: fixture.releaseDir,
    });
    const resourcesDir = path.join(fixture.root, 'resources');
    fs.cpSync(fixture.stagingDir, resourcesDir, { recursive: true });
    writeFile(
      path.join(resourcesDir, 'runtime-manifest.json'),
      JSON.stringify({ ...fixture.runtimeManifest, version: '1.4.1' }, null, 2),
    );

    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/patch-manifest.json')) {
        return new Response(JSON.stringify(built.manifest), { status: 200 });
      }
      return new Response('', { status: 404 });
    };

    const listeners = {};
    const shownNotifications = [];
    let windowFocused = false;
    let windowShown = 0;

    const fakeWin = {
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => windowFocused,
      isMinimized: () => false,
      show: () => {
        windowShown += 1;
      },
      focus: () => {},
    };

    class FakeNotification {
      static isSupported() {
        return true;
      }
      constructor(opts) {
        this.opts = opts;
        this.handlers = {};
      }
      on(event, fn) {
        this.handlers[event] = fn;
      }
      show() {
        shownNotifications.push(this);
      }
    }

    const autoUpdater = {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      logger: null,
      on: (event, handler) => {
        listeners[event] = handler;
      },
      checkForUpdates: async () => {},
      downloadUpdate: async () => {},
      quitAndInstall: () => {},
    };

    const originalLoad = Module._load;
    Module._load = function (request, ...rest) {
      if (request === 'electron') {
        return {
          app: {
            isPackaged: true,
            getVersion: () => '1.4.1',
            getPath: () => fixture.userDataDir,
          },
          BrowserWindow: { getAllWindows: () => [fakeWin] },
          Notification: FakeNotification,
        };
      }
      if (request === 'electron-updater') return { autoUpdater };
      return originalLoad.call(this, request, ...rest);
    };
    for (const key of Object.keys(require.cache)) {
      if (key.includes(`${path.sep}dist${path.sep}main${path.sep}`)) delete require.cache[key];
    }

    let updater;
    try {
      updater = require('../dist/main/updater.js');
    } finally {
      Module._load = originalLoad;
    }

    updater.initUpdater({ resourcesPath: resourcesDir });
    listeners['update-available']({ version: '1.4.2', releaseNotes: '' });
    await new Promise((resolve) => setTimeout(resolve, 25));

    assert.equal(shownNotifications.length, 1);
    assert.equal(shownNotifications[0].opts.title, 'Projekt Manga 1.4.2 is available');
    assert.match(shownNotifications[0].opts.body, /quick update available/);

    // Clicking the notification restores/shows the window.
    shownNotifications[0].handlers.click();
    assert.equal(windowShown, 1);

    // Repeating the same offer does not spam a second notification.
    listeners['update-available']({ version: '1.4.2', releaseNotes: '' });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(shownNotifications.length, 1);

    // When the window is already focused, no redundant OS notification is created.
    windowFocused = true;
    listeners['update-available']({ version: '1.4.3', releaseNotes: '' });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(shownNotifications.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('readActivePatch memoizes verified results per boot and invalidates on activate or rollback', async () => {
  const fixture = await createFixture();
  const originalCreateHash = crypto.createHash;
  try {
    const built = fixture.buildPatchBundle({
      stagingDir: fixture.stagingDir,
      releaseDir: fixture.releaseDir,
    });
    const resourcesDir = path.join(fixture.root, 'resources-1.4.1');
    fs.cpSync(fixture.stagingDir, resourcesDir, { recursive: true });
    writeFile(
      path.join(resourcesDir, 'runtime-manifest.json'),
      JSON.stringify({ ...fixture.runtimeManifest, version: '1.4.1' }, null, 2),
    );
    const baseManifest = readRuntimeManifest(resourcesDir);
    const zipBytes = fs.readFileSync(built.zipPath);

    const staged = await downloadAndStagePatch({
      manifest: built.manifest,
      resourcesPath: resourcesDir,
      userDataDir: fixture.userDataDir,
      baseVersion: baseManifest.version,
      fetchFn: async () => new Response(zipBytes, { status: 200 }),
    });
    activateStagedPatch(fixture.userDataDir, staged);

    let hashCalls = 0;
    crypto.createHash = (...args) => {
      hashCalls += 1;
      return originalCreateHash.apply(crypto, args);
    };

    const first = readActivePatch(fixture.userDataDir, baseManifest);
    assert.equal(first?.version, '1.4.2');
    assert.ok(hashCalls > 0, 'initial cold-start readActivePatch hashes installed patch files');

    const hashesAfterFirst = hashCalls;
    const second = readActivePatch(fixture.userDataDir, baseManifest);
    assert.deepEqual(second, first);
    assert.equal(
      hashCalls,
      hashesAfterFirst,
      'second readActivePatch must reuse cached result without re-hashing',
    );

    // Re-activating invalidates the cache so verification runs again on next read.
    activateStagedPatch(fixture.userDataDir, staged);
    const afterActivate = readActivePatch(fixture.userDataDir, baseManifest);
    assert.equal(afterActivate?.version, '1.4.2');
    assert.ok(
      hashCalls > hashesAfterFirst,
      'activateStagedPatch must invalidate cached active patch',
    );

    // Rollback invalidates the cache immediately so subsequent reads return null.
    rollbackActivePatch(fixture.userDataDir);
    assert.equal(readActivePatch(fixture.userDataDir, baseManifest), null);
  } finally {
    crypto.createHash = originalCreateHash;
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});
