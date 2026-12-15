import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { stageNodeRuntime } from './stage-node-runtime.mjs';
import { bundleServer } from './bundle-server.mjs';
import { computeRuntimeManifest } from './runtime-fingerprint.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '..');
const ROOT = path.resolve(DESKTOP, '..', '..');
const { values } = parseArgs({ options: { 'out-dir': { type: 'string' } } });
const outputName = values['out-dir'];
if (outputName !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(outputName)) {
  throw new Error('--out-dir must be a new directory name inside apps/desktop');
}
const STAGING = path.join(DESKTOP, outputName ?? 'staging');
if (outputName !== undefined) fs.mkdirSync(STAGING);
// Kept outside staging/ so the Node binary download is cached across runs.
const NODE_CACHE = path.join(DESKTOP, '.node-runtime-cache');

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

// Use shell only for .cmd shims; running node.exe through cmd breaks paths with spaces.
function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: 'inherit', shell: command.endsWith('.cmd') });
}

function shouldStagePath(srcPath) {
  const base = path.basename(srcPath).toLowerCase();
  return base !== 'coverage' && !base.endsWith('.log');
}

function copyDir(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, filter: shouldStagePath });
}

function installedVersion(appDir, name) {
  for (const base of [appDir, ROOT]) {
    const manifest = path.join(base, 'node_modules', name, 'package.json');
    if (fs.existsSync(manifest)) return JSON.parse(fs.readFileSync(manifest, 'utf-8')).version;
  }
  return null;
}

// Retry on Windows EPERM from short-lived file handles on freshly built native/Prisma binaries.
function removeWithRetry(target, attempts = 5) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      return;
    } catch (error) {
      if (attempt === attempts) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500 * attempt);
    }
  }
}

console.log('[stage] building server, extensions and web');
run(npm, ['run', 'build', '--workspace=@projekt-manga/server'], ROOT);
run(npm, ['run', 'build', '--workspace=@projekt-manga/extensions'], ROOT);
// Pin NEXT_PUBLIC_API_URL=/api at build time so the standalone bundle routes via apps/web's proxy.
execFileSync(npm, ['run', 'build', '--workspace=ProjektManga'], {
  cwd: ROOT,
  stdio: 'inherit',
  shell: npm.endsWith('.cmd'),
  env: { ...process.env, NEXT_PUBLIC_API_URL: '/api', PROJEKT_MANGA_STANDALONE: '1' },
});

if (outputName === undefined) {
  console.log('[stage] clearing', STAGING);
  removeWithRetry(STAGING);
}

const EXTENSIONS_DIR = path.join(ROOT, 'apps', 'extensions');

function sandboxModules() {
  const sandboxDir = path.join(EXTENSIONS_DIR, 'dist', 'sandbox');
  if (!fs.existsSync(sandboxDir)) {
    throw new Error(`[stage] extensions: ${sandboxDir} is missing — build apps/extensions first`);
  }
  const pending = fs
    .readdirSync(sandboxDir)
    .filter((name) => name.endsWith('.js'))
    .map((name) => path.join(sandboxDir, name));
  const found = new Set();
  while (pending.length > 0) {
    const file = pending.pop();
    if (found.has(file)) continue;
    if (!fs.existsSync(file)) {
      throw new Error(
        `[stage] extensions: the sandbox imports ${path.relative(EXTENSIONS_DIR, file)}, which does not exist. Rebuild apps/extensions.`,
      );
    }
    found.add(file);
    const text = fs.readFileSync(file, 'utf-8');
    for (const [, relative] of text.matchAll(
      /(?:\bfrom\s*|\bimport\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g,
    )) {
      pending.push(path.resolve(path.dirname(file), relative));
    }
  }
  return [...found].sort();
}

const BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

function packageOf(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

function bareImports(files) {
  const found = new Set();
  const pattern =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"./][^'"]*)['"]/gm;
  for (const file of files) {
    // Strip comments so prose like `from "..."` isn't mistaken for an import.
    const text = fs.readFileSync(file, 'utf-8').replace(/^\s*(?:\/\/|\/\*|\*).*$/gm, '');
    for (const match of text.matchAll(pattern)) {
      const specifier = match[1];
      if (!BUILTINS.has(specifier) && !specifier.startsWith('node:')) found.add(specifier);
    }
  }
  return found;
}

function sandboxRuntimeDependencies() {
  const declared =
    JSON.parse(fs.readFileSync(path.join(EXTENSIONS_DIR, 'package.json'), 'utf-8')).dependencies ??
    {};
  const dependencies = {};
  for (const specifier of bareImports(sandboxModules())) {
    const pkg = packageOf(specifier);
    if (pkg.startsWith('@projekt-manga/')) continue;
    if (!(pkg in declared)) {
      throw new Error(
        `[stage] the extension sandbox imports "${pkg}", but apps/extensions/package.json does not declare it. Add it to its dependencies.`,
      );
    }
    dependencies[pkg] = installedVersion(EXTENSIONS_DIR, pkg) ?? declared[pkg];
  }
  return dependencies;
}

const serverSrc = path.join(ROOT, 'apps', 'server');
const serverOut = path.join(STAGING, 'server');
console.log('[stage] server: bundling the API');
fs.mkdirSync(path.join(serverOut, 'dist'), { recursive: true });
const bundle = await bundleServer({ serverDir: serverSrc, outDir: path.join(serverOut, 'dist') });
console.log(
  `[stage] server: ${bundle.inputs} modules bundled; loaded from node_modules: ${bundle.externals.join(', ')}`,
);
const serverPkg = JSON.parse(fs.readFileSync(path.join(serverSrc, 'package.json'), 'utf-8'));
{
  const declared = { ...serverPkg.dependencies, ...serverPkg.optionalDependencies };
  const pinned = (name) => installedVersion(serverSrc, name) ?? declared[name];
  const dependencies = {};
  const optionalDependencies = {};
  for (const name of bundle.externals) {
    if (name.startsWith('@projekt-manga/')) continue;
    if (!(name in declared)) {
      throw new Error(
        `[stage] the API bundle loads "${name}" at run time, but apps/server/package.json does not declare it. Add it to the server's dependencies.`,
      );
    }
    if (name in (serverPkg.optionalDependencies ?? {})) optionalDependencies[name] = pinned(name);
    else dependencies[name] = pinned(name);
  }
  for (const [name, version] of Object.entries(sandboxRuntimeDependencies())) {
    dependencies[name] ??= version;
  }
  for (const field of ['devDependencies', 'scripts', 'optionalDependencies'])
    delete serverPkg[field];
  serverPkg.dependencies = dependencies;
  if (Object.keys(optionalDependencies).length > 0) {
    serverPkg.optionalDependencies = optionalDependencies;
  }
  fs.writeFileSync(path.join(serverOut, 'package.json'), JSON.stringify(serverPkg, null, 2));
  console.log(
    `[stage] server: runtime dependencies ${Object.entries({
      ...dependencies,
      ...optionalDependencies,
    })
      .map(([n, v]) => `${n}@${v}`)
      .join(', ')}`,
  );
}
copyDir(path.join(serverSrc, 'prisma'), path.join(serverOut, 'prisma'));
const openapi = path.join(serverSrc, 'openapi.yaml');
if (fs.existsSync(openapi)) fs.copyFileSync(openapi, path.join(serverOut, 'openapi.yaml'));

console.log('[stage] server: installing production dependencies');
run(npm, ['install', '--omit=dev', '--no-audit', '--no-fund'], serverOut);

// Prune unused platform binaries from onnxruntime-node and drop onnxruntime-web.
{
  const modules = path.join(serverOut, 'node_modules');
  // transformers can carry its own copy of onnxruntime-node next to the top-level one.
  for (const owner of [
    modules,
    path.join(modules, '@huggingface', 'transformers', 'node_modules'),
  ]) {
    const bins = path.join(owner, 'onnxruntime-node', 'bin', 'napi-v6');
    if (!fs.existsSync(bins)) continue;
    for (const platform of fs.readdirSync(bins)) {
      const platformDir = path.join(bins, platform);
      if (platform !== process.platform) {
        removeWithRetry(platformDir);
        continue;
      }
      for (const arch of fs.readdirSync(platformDir))
        if (arch !== process.arch) removeWithRetry(path.join(platformDir, arch));
    }
    const kept = path.join(bins, process.platform, process.arch);
    if (!fs.existsSync(kept)) {
      throw new Error(
        `[stage] server: onnxruntime-node has no binary for ${process.platform}/${process.arch}`,
      );
    }
    // Inference runs on the CPU; these GPU providers (~270 MB on Linux) load only when asked
    // for, and need a CUDA install the app doesn't ship.
    for (const file of fs.readdirSync(kept))
      if (/^libonnxruntime_providers_(cuda|tensorrt)\./.test(file))
        removeWithRetry(path.join(kept, file));
  }
  for (const unused of [
    path.join(modules, 'onnxruntime-web'),
    path.join(modules, '@huggingface', 'transformers', 'node_modules', 'onnxruntime-web'),
  ])
    if (fs.existsSync(unused)) removeWithRetry(unused);
  console.log(`[stage] server: translation runtime kept for ${process.platform}/${process.arch}`);
}

{
  const generated = path.join(ROOT, 'node_modules', '.prisma', 'client');
  const staged = path.join(serverOut, 'node_modules', '.prisma', 'client');
  const modelsOf = (schema) =>
    [...fs.readFileSync(schema, 'utf-8').matchAll(/^model\s+(\w+)\s*\{/gm)].map((m) => m[1]).sort();
  const expected = modelsOf(path.join(serverOut, 'prisma', 'schema.prisma'));
  if (!fs.existsSync(path.join(generated, 'schema.prisma'))) {
    throw new Error(
      `[stage] server: no generated Prisma client at ${generated}. Run "npm run build --workspace=@projekt-manga/server" first.`,
    );
  }
  if (
    JSON.stringify(modelsOf(path.join(generated, 'schema.prisma'))) !== JSON.stringify(expected)
  ) {
    throw new Error(
      `[stage] server: the Prisma client in ${generated} was generated from a different schema. Run "npm run db:generate --workspace=@projekt-manga/server" and stage again.`,
    );
  }
  const clientVersion = (dir) =>
    JSON.parse(fs.readFileSync(path.join(dir, '@prisma', 'client', 'package.json'), 'utf-8'))
      .version;
  if (
    clientVersion(path.join(ROOT, 'node_modules')) !==
    clientVersion(path.join(serverOut, 'node_modules'))
  ) {
    throw new Error(
      '[stage] server: the staged @prisma/client is a different version from the one the client was generated with.',
    );
  }
  removeWithRetry(staged);
  copyDir(generated, staged);
  console.log(`[stage] server: Prisma client for ${expected.length} models`);
}

const webSrc = path.join(ROOT, 'apps', 'web');
const webOut = path.join(STAGING, 'web');
const standaloneSrc = path.join(webSrc, '.next', 'standalone');
const webApp = path.join(webOut, 'apps', 'web');
if (!fs.existsSync(path.join(standaloneSrc, 'apps', 'web', 'server.js'))) {
  throw new Error(
    `[stage] web: ${path.join(standaloneSrc, 'apps', 'web', 'server.js')} is missing. ` +
      'The web build must run with PROJEKT_MANGA_STANDALONE=1 (next.config.ts sets ' +
      "output: 'standalone' from it), and with the repository root as the tracing root.",
  );
}
console.log('[stage] web: standalone server + .next/static + public');
copyDir(standaloneSrc, webOut);
copyDir(path.join(webSrc, '.next', 'static'), path.join(webApp, '.next', 'static'));
copyDir(path.join(webSrc, 'public'), path.join(webApp, 'public'));

// Verify traced externals resolve inside webOut rather than walking up to the repo's node_modules.
function verifyWebExternals() {
  const fromServer = createRequire(path.join(webApp, 'server.js'));
  const external = /\.[a-zA-Z]\("([^"]+)",\s*\(\)\s*=>\s*(?:require|import)\("\1"\)\)/g;
  const missing = new Set();
  for (const entry of fs.readdirSync(path.join(webApp, '.next', 'server'), {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !/\.(?:m|c)?js$/.test(entry.name)) continue;
    const text = fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf-8');
    for (const [, specifier] of text.matchAll(external)) {
      if (BUILTINS.has(specifier) || specifier.startsWith('node:')) continue;
      let resolved = null;
      try {
        resolved = fromServer.resolve(specifier);
      } catch {
        // Reported below.
      }
      if (!resolved || path.relative(webOut, resolved).startsWith('..')) missing.add(specifier);
    }
  }
  if (missing.size > 0) {
    const names = [...missing].map(packageOf);
    throw new Error(
      `[stage] web: the server loads ${[...missing].join(', ')} at run time, but the ` +
        'standalone build did not copy it. Add it to outputFileTracingIncludes in ' +
        "apps/web/next.config.ts, for example: outputFileTracingIncludes: { '/*': [" +
        names.map((name) => `'../../node_modules/${name}/**/*'`).join(', ') +
        '] }',
    );
  }
  console.log('[stage] web: every package the server loads is in the standalone output');
}
verifyWebExternals();

for (const file of ['worker.min.js', 'lang/jpn_vert.traineddata.gz']) {
  if (!fs.existsSync(path.join(webApp, 'public', 'ocr', ...file.split('/')))) {
    throw new Error(
      `[stage] web: public/ocr/${file} is missing. apps/web's prebuild copies it ` +
        '(scripts/copy-ocr-assets.mjs); run the web build through npm, not `next build`.',
    );
  }
}

const serverScopeDir = path.join(serverOut, 'node_modules', '@projekt-manga');
const stagedExtensions = path.join(serverScopeDir, 'extensions');
{
  fs.mkdirSync(stagedExtensions, { recursive: true });
  fs.copyFileSync(
    path.join(EXTENSIONS_DIR, 'package.json'),
    path.join(stagedExtensions, 'package.json'),
  );
  const modules = sandboxModules();
  for (const file of modules) {
    const target = path.join(stagedExtensions, path.relative(EXTENSIONS_DIR, file));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
    if (fs.existsSync(`${file}.map`)) fs.copyFileSync(`${file}.map`, `${target}.map`);
  }
  console.log(`[stage] server: extension sandbox (${modules.length} modules)`);
}

// Verify staged imports resolve inside serverOut rather than walking up to the repo's node_modules.
function verifyStagedImports() {
  const missing = [];
  const roots = [
    { dir: path.join(serverOut, 'dist'), specifiers: bundle.externals },
    {
      dir: path.join(stagedExtensions, 'dist', 'sandbox'),
      specifiers: bareImports(
        sandboxModules().map((file) =>
          path.join(stagedExtensions, path.relative(EXTENSIONS_DIR, file)),
        ),
      ),
    },
  ];
  for (const { dir, specifiers } of roots) {
    const from = createRequire(path.join(dir, 'index.js'));
    for (const specifier of specifiers) {
      const pkg = packageOf(specifier);
      // Root entry of extensions is loaded lazily and intentionally omitted.
      if (pkg === '@projekt-manga/extensions' && specifier === pkg) continue;
      let resolved = null;
      try {
        resolved = from.resolve(`${pkg}/package.json`);
      } catch {
        // Packages that do not export ./package.json: look for the directory directly.
        for (let current = dir; ; current = path.dirname(current)) {
          const candidate = path.join(current, 'node_modules', ...pkg.split('/'));
          if (fs.existsSync(candidate)) {
            resolved = candidate;
            break;
          }
          if (path.dirname(current) === current) break;
        }
      }
      if (!resolved || path.relative(serverOut, resolved).startsWith('..')) {
        missing.push(`${pkg} (imported under ${path.relative(STAGING, dir)})`);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `[stage] the staged server cannot resolve: ${[...new Set(missing)].join(', ')}`,
    );
  }
  console.log('[stage] server: every shipped import resolves inside the staged tree');
}
verifyStagedImports();

await stageNodeRuntime(STAGING, NODE_CACHE);

const runtimeManifest = computeRuntimeManifest({
  desktopDir: DESKTOP,
  stagingDir: STAGING,
});
fs.writeFileSync(
  path.join(STAGING, 'runtime-manifest.json'),
  `${JSON.stringify(runtimeManifest, null, 2)}\n`,
);
console.log(
  `[stage] runtime-manifest.json (fingerprint=${runtimeManifest.runtimeFingerprint.slice(0, 12)}…)`,
);

console.log('[stage] done ->', STAGING);
