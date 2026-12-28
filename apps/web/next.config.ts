import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api';

function isRelativeApiUrl(url: string): boolean {
  return url.startsWith('/');
}

function apiCoverPatterns() {
  const { protocol, hostname, port } = new URL(API_URL);
  const origin = {
    protocol: protocol.replace(':', '') as 'http' | 'https',
    hostname,
    port,
  };
  // Omit `search` because exact matching rejects the image-proxy query string.
  return [
    { ...origin, pathname: '/api/source/image-proxy' },
    { ...origin, pathname: '/api/cache/thumbnail/**' },
  ];
}

function apiIsLocalAddress(): boolean {
  if (isRelativeApiUrl(API_URL)) return false;

  const { hostname } = new URL(API_URL);
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();

  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host === '0.0.0.0') return true;

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const STANDALONE = process.env.PROJEKT_MANGA_STANDALONE === '1';
const IS_DEV = process.env.NODE_ENV !== 'production';

function contentSecurityPolicy(): string {
  const connectSources = ["'self'"];
  if (!isRelativeApiUrl(API_URL)) {
    try {
      connectSources.push(new URL(API_URL).origin);
    } catch {
      // Ignore malformed API_URL at config time.
    }
  }
  // React 19 dev mode uses eval() for callstack reconstruction; never allow it in production.
  const scriptSrc = IS_DEV
    ? "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'"
    : "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'";
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http:",
    "media-src 'self' blob: https: http:",
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    `connect-src ${connectSources.join(' ')}`,
  ].join('; ');
}

const nextConfig: NextConfig = {
  // Set by scripts/smoke.mjs, so it can run beside an open dev server.
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  ...(STANDALONE
    ? {
        output: 'standalone' as const,
        // Disable Next.js in-memory incremental cache on desktop so RSS stays flat across navigations.
        cacheMaxMemorySize: 0,
        // Trace hoisted workspace packages from the repo root.
        outputFileTracingRoot: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
      }
    : {}),
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'Content-Security-Policy', value: contentSecurityPolicy() },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        ],
      },
      {
        source: '/sw.js',
        headers: [
          { key: 'Content-Type', value: 'application/javascript; charset=utf-8' },
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
        ],
      },
    ];
  },
  transpilePackages: [
    '@projekt-manga/api-client',
    '@projekt-manga/schemas',
    '@projekt-manga/types',
  ],
  // API proxying lives in src/proxy.ts rather than rewrites() so port selection stays dynamic at runtime.
  images: {
    remotePatterns: isRelativeApiUrl(API_URL) ? [] : apiCoverPatterns(),
    // Next 16 defaults localPatterns to `search: ''`, which rejects image-proxy query strings.
    localPatterns: isRelativeApiUrl(API_URL)
      ? [
          { pathname: '/api/source/image-proxy' },
          { pathname: '/api/cache/thumbnail/**' },
          { pathname: '/**', search: '' },
        ]
      : undefined,
    imageSizes: [32, 48, 64, 96, 128, 160, 200, 256, 320, 384, 448],
    qualities: [75, 85],
    // Safe because remotePatterns restricts external fetches to our own proxy/cache endpoints.
    dangerouslyAllowLocalIP: apiIsLocalAddress(),
  },
};

export default nextConfig;
