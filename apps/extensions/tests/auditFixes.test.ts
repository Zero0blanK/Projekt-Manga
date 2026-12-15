import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SOURCE_ERROR_CODES } from '@projekt-manga/types';
import { reviveCallError } from '../sandbox/spawnSandboxedSource.js';
import { isUsableDohUrl } from '../sandbox/doh.js';
import { parseWindowsTasklistBytes } from '../sandbox/childMemory.js';
import { normalizeFetchRequest } from '../sandbox/runner.js';
import { SourceError } from '../sourceError.js';
import { SessionManager } from '../features/SessionManager.js';
import { AntiDetectionOrchestrator } from '../features/Orchestrator.js';
import { resetProxyManager } from '../features/ProxyManager.js';
import { resetUserAgentManager } from '../features/UserAgentManager.js';
import { resetFingerprintManager } from '../features/FingerprintManager.js';
import { resetSessionManager } from '../features/SessionManager.js';
import { defaultAntiDetectionConfig } from '../config/anon.config.js';
import type { BrowserFingerprint } from '../config/anon.config.js';

describe('reviveCallError (AUD-053)', () => {
  it('preserves CHALLENGE_REQUIRED and all canonical SOURCE_ERROR_CODES', () => {
    for (const code of SOURCE_ERROR_CODES) {
      const revived = reviveCallError(
        {
          code,
          message: `failed with ${code}`,
          statusCode: 403,
          reason: 'Cloudflare challenge',
        },
        'canonical-source',
      );
      expect(revived).toBeInstanceOf(SourceError);
      expect((revived as SourceError).code).toBe(code);
      expect((revived as SourceError).sourceId).toBe('canonical-source');
    }
  });

  it('does not accept drifted UNKNOWN code as a classified SourceError', () => {
    const revived = reviveCallError(
      {
        code: 'UNKNOWN' as never,
        message: 'unclassified',
      },
      'canonical-source',
    );
    expect(revived).not.toBeInstanceOf(SourceError);
    expect(revived.message).toBe('unclassified');
  });
});

describe('isUsableDohUrl (AUD-063)', () => {
  it('rejects RFC 5737, RFC 2544, and RFC 6890 non-global IPv4 ranges', () => {
    const blocked = [
      'https://192.0.0.1/dns-query',
      'https://192.0.2.1/dns-query',
      'https://198.18.0.1/dns-query',
      'https://198.19.255.254/dns-query',
      'https://198.51.100.1/dns-query',
      'https://203.0.113.1/dns-query',
    ];
    for (const url of blocked) {
      expect(isUsableDohUrl(url), url).toBe(false);
    }
  });

  it('accepts public IPv4 and HTTPS hostname DoH resolvers', () => {
    expect(isUsableDohUrl('https://1.1.1.1/dns-query')).toBe(true);
    expect(isUsableDohUrl('https://cloudflare-dns.com/dns-query')).toBe(true);
  });
});

describe('parseWindowsTasklistBytes (AUD-112)', () => {
  it('parses localized Windows tasklist CSV memory columns regardless of unit suffix', () => {
    expect(parseWindowsTasklistBytes('"node.exe","1234","Console","1","123,456 K"\r\n')).toBe(
      123456 * 1024,
    );
    expect(parseWindowsTasklistBytes('"node.exe","1234","Console","1","123\u00a0456 Ko"\r\n')).toBe(
      123456 * 1024,
    );
    expect(parseWindowsTasklistBytes('"node.exe","1234","Console","1","123 456 КБ"\r\n')).toBe(
      123456 * 1024,
    );
    expect(parseWindowsTasklistBytes('"node.exe","1234","Console","1","123.456 K"\r\n')).toBe(
      123456 * 1024,
    );
  });

  it('returns null for empty or non-CSV info messages', () => {
    expect(
      parseWindowsTasklistBytes('INFO: No tasks are running which match the specified criteria.\n'),
    ).toBeNull();
    expect(parseWindowsTasklistBytes('')).toBeNull();
  });
});

describe('normalizeFetchRequest (AUD-027)', () => {
  it('serializes URLSearchParams and sets default form Content-Type when absent', async () => {
    const params = new URLSearchParams({ q: 'one piece', page: '2' });
    const res = await normalizeFetchRequest('https://example.test/search', {
      method: 'POST',
      body: params,
    });
    expect(res.body).toBe('q=one+piece&page=2');
    expect(res.headers['Content-Type']).toBe('application/x-www-form-urlencoded;charset=UTF-8');
  });

  it('preserves explicit Content-Type when body is URLSearchParams', async () => {
    const res = await normalizeFetchRequest('https://example.test/search', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: new URLSearchParams({ a: '1' }),
    });
    expect(res.body).toBe('a=1');
    expect(res.headers['content-type']).toBe('text/plain');
  });

  it('reads body from a Request input when init.body is omitted', async () => {
    const req = new Request('https://example.test/api', {
      method: 'POST',
      body: JSON.stringify({ hello: 'world' }),
      headers: { 'Content-Type': 'application/json' },
    });
    const res = await normalizeFetchRequest(req);
    expect(res.method).toBe('POST');
    expect(res.body).toBe('{"hello":"world"}');
  });

  it('throws TypeError for unsupported non-string body types', async () => {
    await expect(
      normalizeFetchRequest('https://example.test/upload', {
        method: 'POST',
        body: new Uint8Array([1, 2, 3]),
      }),
    ).rejects.toThrow(TypeError);
  });
});

describe('SessionManager concurrent saves (AUD-111)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('serializes concurrent saveToStorage calls with unique temp filenames', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'session-concurrent-'));
    dirs.push(dir);

    const fp: BrowserFingerprint = {
      userAgent: 'Mozilla/5.0 Test',
      platform: 'Win32',
      viewport: { width: 1920, height: 1080 },
      deviceMemory: 8,
      hardwareConcurrency: 8,
      maxTouchPoints: 0,
      timezone: 'America/New_York',
      language: 'en-US',
      languages: ['en-US', 'en'],
      colorDepth: 24,
      pixelRatio: 1,
      webglVendor: 'Google Inc.',
      webglRenderer: 'ANGLE',
    };

    const sm = new SessionManager({
      isolatePerProxy: true,
      cookieRotationInterval: 3600000,
      maxSessionAge: 86400000,
      persistSessions: true,
      sessionStoragePath: dir,
    });
    sm.createSession(null, fp);

    await Promise.all([sm.saveToStorage(), sm.saveToStorage(), sm.saveToStorage()]);

    const files = readdirSync(dir);
    expect(files).toEqual(['sessions.json']);
  });
});

describe('AntiDetectionOrchestrator emergencyRotate (AUD-107)', () => {
  afterEach(async () => {
    await AntiDetectionOrchestrator.reset();
    resetProxyManager();
    resetUserAgentManager();
    resetFingerprintManager();
    resetSessionManager();
  });

  it('aligns rotated UA profile, fingerprint, and session fingerprint while cooling down the failed proxy', async () => {
    resetProxyManager();
    resetUserAgentManager();
    resetFingerprintManager();
    resetSessionManager();

    const orchestrator = await AntiDetectionOrchestrator.initialize({
      ...defaultAntiDetectionConfig,
      enabled: true,
      proxies: [
        { url: 'http://p1.test:8080', type: 'http' },
        { url: 'http://p2.test:8080', type: 'http' },
      ],
      session: {
        ...defaultAntiDetectionConfig.session,
        persistSessions: false,
      },
    });

    const initial = await orchestrator.getContext();
    expect(initial.proxy?.url).toBe('http://p1.test:8080');

    const rotated = await orchestrator.emergencyRotate(initial);
    expect(rotated.proxy?.url).toBe('http://p2.test:8080');
    expect(rotated.fingerprint.userAgent).toBe(rotated.userAgentProfile.userAgent);
    expect(rotated.session.fingerprint).toEqual(rotated.fingerprint);
    expect(
      orchestrator
        .getProxyManager()
        .getHealthyProxies()
        .map((p) => p.url),
    ).not.toContain('http://p1.test:8080');
  });
});
