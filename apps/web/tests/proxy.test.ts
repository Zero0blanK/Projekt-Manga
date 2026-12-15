import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';

const call = (url: string) => proxy(new NextRequest(url, { headers: { host: new URL(url).host } }));

describe('proxy', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('bounces a plain-localhost tracker callback to the app host in the desktop app', () => {
    vi.stubEnv('PROJEKT_MANGA_API_PORT', '5123');
    const res = call('http://localhost:47811/api/trackers/shikimori/callback?code=c&state=s');
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://projektmanga.localhost:47811/api/trackers/shikimori/callback?code=c&state=s',
    );
  });

  it('does not bounce the app host back to itself while Next reports it as localhost', () => {
    vi.stubEnv('PROJEKT_MANGA_API_PORT', '5123');
    // What the desktop app's web server, bound to 127.0.0.1, is handed for its own host.
    const res = proxy(
      new NextRequest('http://127.0.0.1:47811/api/trackers/anilist/callback', {
        headers: { host: 'projektmanga.localhost:47811' },
      }),
    );
    expect(res.headers.get('location')).toBeNull();
  });

  it('proxies everything else, and leaves dev (no API port) alone', () => {
    vi.stubEnv('PROJEKT_MANGA_API_PORT', '5123');
    const rewritten = call('http://projektmanga.localhost:47811/api/trackers/shikimori/callback');
    expect(rewritten.headers.get('x-middleware-rewrite')).toBe(
      'http://127.0.0.1:5123/api/trackers/shikimori/callback',
    );

    vi.unstubAllEnvs();
    vi.stubEnv('PROJEKT_MANGA_API_PORT', '');
    const dev = call('http://localhost:3000/api/trackers/shikimori/callback');
    expect(dev.headers.get('location')).toBeNull();
  });

  it("vouches for the desktop app's own window, and for no other host", () => {
    const sent = (host: string) =>
      proxy(
        new NextRequest(`http://${host}/api/downloads/directory`, { headers: { host } }),
      ).headers.get('x-middleware-request-x-admin-token');

    expect(sent('projektmanga.localhost:47811')).toBeNull();
    vi.stubEnv('PROJEKT_MANGA_DESKTOP_ADMIN_TOKEN', 'launch-token');
    expect(sent('projektmanga.localhost:47811')).toBe('launch-token');
    expect(sent('rebound.example:47811')).toBeNull();
  });

  it('matches host headers case-insensitively and accepts IPv6 loopback', () => {
    vi.stubEnv('PROJEKT_MANGA_API_PORT', '5123');
    vi.stubEnv('PROJEKT_MANGA_DESKTOP_ADMIN_TOKEN', 'launch-token');

    const sent = (host: string) =>
      proxy(
        new NextRequest('http://127.0.0.1:47811/api/downloads/directory', { headers: { host } }),
      ).headers.get('x-middleware-request-x-admin-token');

    expect(sent('ProjektManga.Localhost:47811')).toBe('launch-token');
    expect(sent('LOCALHOST:47811')).toBe('launch-token');
    expect(sent('[::1]:47811')).toBe('launch-token');
    expect(sent('[::1]')).toBe('launch-token');
    expect(sent('::1')).toBe('launch-token');

    const redirect = proxy(
      new NextRequest('http://127.0.0.1:47811/api/trackers/shikimori/callback?code=c', {
        headers: { host: 'LOCALHOST:47811' },
      }),
    );
    expect(redirect.status).toBe(307);
    expect(redirect.headers.get('location')).toBe(
      'http://projektmanga.localhost:47811/api/trackers/shikimori/callback?code=c',
    );
  });
});
