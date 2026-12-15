import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';
import * as esbuild from 'esbuild';

/** Packages left external in node_modules at runtime (native binaries, path-based loaders, sandbox). */
export const EXTERNAL = {
  '@projekt-manga/extensions':
    'The sandbox forks dist/sandbox/runner.js from beside its own module; the root entry is optional and loaded lazily by the health route.',
  '@prisma/client':
    'Loads the client generated into node_modules/.prisma, and its engine files, by path.',
  '@prisma/adapter-libsql': 'Depends on libsql, a native package.',
  '@libsql/client': 'Depends on libsql, a native package.',
  libsql: 'Native binary (.node), loaded by platform package name.',
  sharp: 'Native binary, and optional: the server degrades without it.',
  bcrypt: 'Native binary (.node).',
  // Local page translation (services/localTranslation.service.ts), loaded on first use.
  'onnxruntime-node': 'Native binary (.node and its DLLs), loaded by platform folder.',
  '@huggingface/transformers':
    'Loads onnxruntime-node and sharp at run time; stage-installer.mjs prunes what it ships.',
  // swagger-ui-express itself is bundled, so it shares the bundle's express: external, its
  // peer dependency on express would install a second copy of express and all its packages.
  'swagger-ui-dist': 'Serves its assets from its own folder (absolute-path.js uses __dirname).',
};

/** Bundled packages audited to ensure `__dirname`/`__filename`/`import.meta.url` usage is safe. */
export const BUNDLED_LOCATION_USERS = {
  '@projekt-manga/server':
    'docs.route.ts finds openapi.yaml from either layout; server.ts and migrate.ts resolve the package root, which is the same from dist/app.mjs as from dist/server.js.',
  undici:
    'Reads __filename behind a typeof guard, only to label its own stack frames; its WASM parser is inlined as base64.',
};

const BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

export function packageOf(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

function packageOfInput(file) {
  const normal = file.replace(/\\/g, '/');
  const index = normal.lastIndexOf('node_modules/');
  if (index !== -1) return packageOf(normal.slice(index + 'node_modules/'.length));
  if (normal.includes('packages/types/')) return '@projekt-manga/types';
  if (normal.includes('packages/schemas/')) return '@projekt-manga/schemas';
  if (normal.includes('apps/server/')) return '@projekt-manga/server';
  return null;
}

/** Bundles the API server into `outDir` and returns the external package names it imports. */
export async function bundleServer({ serverDir, outDir }) {
  const appFile = path.join(outDir, 'app.mjs');
  let result;
  try {
    result = await esbuild.build({
      entryPoints: [path.join(serverDir, 'src', 'server.ts')],
      outfile: appFile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node25',
      // Keep default conditions/mainFields so require('is-promise') resolves its CJS entry.
      external: Object.keys(EXTERNAL).flatMap((name) => [name, `${name}/*`]),
      banner: {
        js: "import { createRequire as __pmCreateRequire } from 'node:module'; const require = __pmCreateRequire(import.meta.url);",
      },
      sourcemap: 'linked',
      sourcesContent: false,
      keepNames: true,
      metafile: true,
      logLevel: 'silent',
      legalComments: 'none',
    });
  } catch (error) {
    const messages = (error.errors ?? []).map((e) => e.text).join('\n');
    const nativeFile = /No loader is configured for "\.node" files: (.*)/.exec(messages);
    if (nativeFile) {
      const name = packageOfInput(nativeFile[1]) ?? nativeFile[1];
      throw new Error(
        `[bundle] ${name} contains a native binary and cannot be bundled. Add it to EXTERNAL in apps/desktop/scripts/bundle-server.mjs: '${name}': 'Native binary (.node).'`,
        { cause: error },
      );
    }
    throw new Error(`[bundle] esbuild failed:\n${messages || error.message}`, { cause: error });
  }

  // Bundled packages that mention their own location must have been reviewed.
  const unreviewed = new Map();
  for (const input of Object.keys(result.metafile.inputs)) {
    const name = packageOfInput(input);
    if (!name || name in BUNDLED_LOCATION_USERS || name in EXTERNAL) continue;
    if (!/\.(?:[cm]?js|ts)$/.test(input)) continue;
    const text = fs.readFileSync(path.resolve(input), 'utf-8');
    if (/\b__dirname\b|\b__filename\b|import\.meta\.url|import\.meta\.dirname/.test(text)) {
      unreviewed.set(name, input);
    }
  }
  if (unreviewed.size > 0) {
    const lines = [...unreviewed].map(([name, file]) => `  ${name} (${file})`);
    throw new Error(
      [
        '[bundle] These bundled packages refer to their own location, so they may read files by path, which breaks once bundled:',
        ...lines,
        'Check each one. If it reads its own files at run time, add it to EXTERNAL in apps/desktop/scripts/bundle-server.mjs;',
        "if it does not, add it to BUNDLED_LOCATION_USERS there with the reason, e.g. 'name': 'Only resolves a path the caller passes.'",
      ].join('\n'),
    );
  }

  // Rewrite source map paths relative to repo root so stack traces omit build-machine paths.
  const mapFile = `${appFile}.map`;
  const map = JSON.parse(fs.readFileSync(mapFile, 'utf-8'));
  const repoRoot = path.resolve(serverDir, '..', '..');
  map.sources = map.sources.map((source) => {
    const relative = path.relative(repoRoot, path.resolve(outDir, source)).replace(/\\/g, '/');
    return `projekt-manga:///${relative.replace(/^(\.\.\/)+/, '')}`;
  });
  fs.writeFileSync(mapFile, JSON.stringify(map));

  const externals = new Set();
  for (const output of Object.values(result.metafile.outputs)) {
    for (const { path: specifier, external } of output.imports) {
      if (external && !BUILTINS.has(specifier)) externals.add(packageOf(specifier));
    }
  }

  // Enable source maps in-process before importing app.mjs so callers need no CLI flag.
  fs.writeFileSync(
    path.join(outDir, 'server.js'),
    [
      '// The bundled API (apps/desktop/scripts/bundle-server.mjs). Source maps first, so stack',
      '// traces name src/ files and lines rather than positions in app.mjs.',
      'process.setSourceMapsEnabled(true);',
      "await import('./app.mjs');",
      '',
    ].join('\n'),
  );

  return { externals: [...externals].sort(), inputs: Object.keys(result.metafile.inputs).length };
}
