import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  normalizeSolverUrl,
  testProMaSolverConnection,
} from '../src/services/animeEngine/solver.js';

describe('manual connection diagnostics', () => {
  let dir: string;
  let base: string;
  let respond: RequestListener;
  const visits: string[] = [];
  const fixture = createServer((req, res) => {
    visits.push(req.url!);
    respond(req, res);
  });
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pm-health-fixture-'));
    visits.length = 0;
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    const address = fixture.address();
    if (!address || typeof address === 'string') throw new Error('Missing local server address');
    base = 'http://127.0.0.1:' + address.port;
  });
  afterEach(async () => {
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const probe = (url = base) => testProMaSolverConnection(dir, { url, provider: 'byparr' });

  it('shares pending checks, expires the result and reports the next fresh response', async () => {
    respond = (_req, res) => res.end(JSON.stringify({ msg: 'Byparr ready', version: '2.1' }));
    const replies = await Promise.all(
      Array.from({ length: 10 }, (_, i) => probe(i % 2 ? base : base + '/v1/')),
    );
    expect(visits).toEqual(['/health']);
    for (const result of replies) {
      expect(result).toMatchObject({
        ok: true,
        detectedProvider: 'byparr',
        version: '2.1',
        warning: null,
      });
    }
    respond = (_req, res) => res.writeHead(503).end();
    await expect(probe()).rejects.toThrow(/503/);
    expect(visits).toEqual(['/health', '/health']);
  });

  it('uses the root only when the service has no health route, preserving the base path', async () => {
    respond = (req, res) => {
      if (req.url === '/tools/health') res.writeHead(404).end();
      else res.end('FlareSolverr is ready');
    };
    const result = await probe(base + '/tools/v1/');
    expect(visits).toEqual(['/tools/health', '/tools/']);
    expect(result.detectedProvider).toBe('flaresolverr');
    expect(result.warning).toMatch(/provider/i);
  });

  it.each([401, 403, 429, 503])('stops at HTTP %i without trying the homepage', async (status) => {
    respond = (_req, res) => res.writeHead(status).end('fixture error');
    await expect(probe()).rejects.toThrow(new RegExp(String(status)));
    expect(visits).toEqual(['/health']);
  });

  it.each(['{"ready":false,"status":"ok"}', 'starting', 'initializing', 'stopping'])(
    'rejects an unready service reporting %s',
    async (body) => {
      respond = (_req, res) => res.end(body);
      await expect(probe()).rejects.toThrow(/unhealthy/i);
    },
  );

  it('declines redirects, failed checks, generic web pages and oversized chunked bodies', async () => {
    respond = (_req, res) => res.writeHead(302, { Location: '/' }).end();
    await expect(probe()).rejects.toThrow(/redirect/i);
    respond = (_req, res) => res.end(JSON.stringify({ healthy: false, status: 'ok' }));
    await expect(probe()).rejects.toThrow(/unhealthy/i);
    respond = (_req, res) => res.end('<html><title>Settings</title></html>');
    await expect(probe()).rejects.toThrow(/web page/i);
    respond = (_req, res) => {
      res.write('x'.repeat(32 * 1024));
      res.end('x'.repeat(32 * 1024 + 1));
    };
    await expect(probe()).rejects.toThrow(/64 KiB/);
    expect(visits).toHaveLength(4);
  });

  it('warns on an unidentified endpoint and rejects ambiguous base URLs', async () => {
    respond = (_req, res) => res.end('ok');
    await expect(probe()).resolves.toMatchObject({
      detectedProvider: 'unknown',
      warning: expect.any(String),
    });
    expect(() => normalizeSolverUrl(base + '?test=1')).toThrow(/query/);
    expect(() => normalizeSolverUrl(base + '#settings')).toThrow(/fragment/);
  });
});
