import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { requireAdmin } from '../src/middleware/admin.middleware.js';

function run(ip: string | undefined, token?: string, extraHeaders?: Record<string, string>) {
  const headers: Record<string, string> = { ...extraHeaders };
  if (token !== undefined) headers['x-admin-token'] = token;
  const req = { ip, headers } as Request;
  const next = vi.fn() as unknown as NextFunction & ReturnType<typeof vi.fn>;
  requireAdmin(req, {} as Response, next);
  return next;
}

afterEach(() => {
  delete process.env.ADMIN_TOKEN;
});

describe('requireAdmin', () => {
  it('admits loopback clients and rejects remote clients when no ADMIN_TOKEN is configured', () => {
    expect(run('127.0.0.1')).toHaveBeenCalledWith();
    expect(run('::1')).toHaveBeenCalledWith();
    expect(run('203.0.113.9')).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    expect(run('203.0.113.9', 'anything-at-all-16chars')).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 403 }),
    );
  });

  it('rejects proxied requests arriving over loopback when trust proxy is disabled', () => {
    expect(run('127.0.0.1', undefined, { 'x-forwarded-for': '203.0.113.9' })).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 403 }),
    );
    expect(run('127.0.0.1', undefined, { forwarded: 'for=203.0.113.9' })).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 403 }),
    );
    expect(run('127.0.0.1', undefined, { 'x-real-ip': '203.0.113.9' })).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 403 }),
    );
  });

  it.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])(
    'admits loopback client %s without a token when one is configured',
    (ip) => {
      process.env.ADMIN_TOKEN = 'a-sixteen-char-token';
      expect(run(ip)).toHaveBeenCalledWith();
    },
  );

  it('rejects a remote client with no token when one is configured', () => {
    process.env.ADMIN_TOKEN = 'a-sixteen-char-token';
    const next = run('203.0.113.9');
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
  });

  it('rejects proxied requests arriving over loopback even when trust proxy is enabled', () => {
    const withTrustProxy = (
      trustProxy: unknown,
      remoteAddress: string,
      extraHeaders: Record<string, string>,
    ) => {
      const req = {
        ip: '127.0.0.1',
        socket: { remoteAddress },
        headers: extraHeaders,
        app: { get: (key: string) => (key === 'trust proxy' ? trustProxy : undefined) },
      } as unknown as Request;
      const next = vi.fn() as unknown as NextFunction & ReturnType<typeof vi.fn>;
      requireAdmin(req, {} as Response, next);
      return next;
    };

    expect(
      withTrustProxy('loopback', '127.0.0.1', { 'x-real-ip': '203.0.113.9' }),
    ).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    expect(
      withTrustProxy('loopback', '127.0.0.1', { forwarded: 'for=203.0.113.9' }),
    ).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    expect(
      withTrustProxy(true, '203.0.113.9', { 'x-forwarded-for': '127.0.0.1' }),
    ).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
  });

  it('admits a remote client with the configured token and rejects a wrong one', () => {
    process.env.ADMIN_TOKEN = 'a-sixteen-char-token';
    expect(run('203.0.113.9', 'a-sixteen-char-token')).toHaveBeenCalledWith();
    expect(run('203.0.113.9', 'a-sixteen-char-wrong')).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 403 }),
    );
    expect(run('203.0.113.9', 'short')).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 403 }),
    );
  });
});
