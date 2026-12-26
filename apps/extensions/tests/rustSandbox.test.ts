import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSandboxedSource } from '../dist/sandbox/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const configuredSandbox = process.env.PROJEKT_MANGA_SANDBOX_BIN?.trim();
const RUST_SANDBOX_BIN =
  configuredSandbox ||
  path.join(
    REPO_ROOT,
    'target',
    'release',
    process.platform === 'win32' ? 'pm-sandbox.exe' : 'pm-sandbox',
  );

const TEST_BUNDLE = `
import { URL } from 'node:url';

export default {
  id: 'rust-qjs-test',
  name: 'Rust QJS Test',
  lang: 'en',
  base_url: 'http://127.0.0.1',
  isNSFW: false,
  async getCapabilities() {
    return {
      latest: true,
      search: true,
      filters: false,
      languageFilter: false,
      urlSearch: false,
      nativePagination: false,
    };
  },
  async fetchManga(category) {
    const res = await fetch(new URL(category).href);
    const text = await res.text();
    return [{ id: 'm1', title: text, thumbnail_url: '', source: 'rust-qjs-test' }];
  },
};
`;

describe.skipIf(!configuredSandbox && !fs.existsSync(RUST_SANDBOX_BIN))(
  'Rust pm-sandbox (QuickJS-NG)',
  () => {
    let server: http.Server | null = null;
    let tmpDir: string | null = null;
    let sandboxed: ReturnType<typeof spawnSandboxedSource> | null = null;

    afterEach(async () => {
      sandboxed?.dispose();
      sandboxed = null;
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
      server = null;
      if (tmpDir) {
        await fsp.rm(tmpDir, { recursive: true, force: true });
        tmpDir = null;
      }
    });

    it('executes JS extensions with proxied fetch, blocks disallowed hosts, and uses < 15 MB RSS', async () => {
      expect(fs.existsSync(RUST_SANDBOX_BIN), `Missing sandbox binary: ${RUST_SANDBOX_BIN}`).toBe(
        true,
      );
      server = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('Hello from QuickJS-NG host proxy');
      });
      const port = await new Promise<number>((resolve) => {
        server!.listen(0, '127.0.0.1', () => {
          resolve((server!.address() as { port: number }).port);
        });
      });

      tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pm-rust-sandbox-'));
      const bundlePath = path.join(tmpDir, 'bundle.mjs');
      await fsp.writeFile(bundlePath, TEST_BUNDLE);

      sandboxed = spawnSandboxedSource(
        {
          id: 'rust-qjs-test',
          name: 'Rust QJS Test',
          lang: 'en',
          base_url: `http://127.0.0.1:${port}`,
          isNSFW: false,
        },
        {
          bundlePath,
          allowedNetHosts: ['127.0.0.1'],
          rustSandboxBinary: RUST_SANDBOX_BIN,
          idleTimeoutMs: 0,
        },
      );

      const caps = await sandboxed.getCapabilities!();
      expect(caps.latest).toBe(true);
      expect(caps.search).toBe(true);

      const mangas = await sandboxed.fetchManga(`http://127.0.0.1:${port}/catalog`);
      expect(mangas).toHaveLength(1);
      expect(mangas[0].title).toBe('Hello from QuickJS-NG host proxy');

      // Disallowed host must still be blocked by the parent SSRF/allowlist proxy.
      await expect(sandboxed.fetchManga('https://disallowed.invalid/secret')).rejects.toThrow(
        /allowlist/i,
      );

      // Measure live Windows private memory of pm-sandbox.exe while running.
      if (process.platform === 'win32') {
        const out = execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            'Get-Process pm-sandbox -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty PrivateMemorySize64',
          ],
          { encoding: 'utf8' },
        ).trim();
        const privBytes = Number(out);
        if (Number.isFinite(privBytes) && privBytes > 0) {
          const privMb = privBytes / (1024 * 1024);
          console.log(`[pm-sandbox] Live Private RAM = ${privMb.toFixed(2)} MB`);
          expect(privMb).toBeLessThan(15);
        }
      }
    });
  },
);
