// Parent-held cookie jar so sandboxed sources never see or exfiltrate session cookies.
import { getPublicSuffix } from 'tldts';

export interface StoredCookie {
  name: string;
  value: string;
  /** Lower-case, without a leading dot. */
  domain: string;
  /** True when the cookie had no Domain attribute (exact host match only). */
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  /** Unix seconds; undefined for a session cookie. */
  expires?: number;
}

/** Host-supplied cookie/UA store for sandboxed fetches. */
export interface SandboxBrowserSession {
  /** Cookie and User-Agent headers for an allowlisted `url`, or null. */
  headersFor(url: URL): Promise<SandboxSessionHeaders | null> | SandboxSessionHeaders | null;
  receiveSetCookies(url: URL, setCookies: string[]): Promise<void> | void;
}

export interface SandboxSessionHeaders {
  cookie?: string;
  userAgent?: string;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function normalizeDomain(domain: string): string {
  return domain.trim().replace(/^\.+/, '').toLowerCase();
}

/** Returns true if `domain` is a public or private suffix (e.g. `com`, `github.io`). */
export function isPublicSuffix(domain: string): boolean {
  const normalized = normalizeDomain(domain);
  if (!normalized.includes('.')) return true;
  return getPublicSuffix(normalized, { allowPrivateDomains: true }) === normalized;
}

export function domainMatches(
  hostname: string,
  cookie: Pick<StoredCookie, 'domain' | 'hostOnly'>,
): boolean {
  const host = hostname.toLowerCase();
  if (host === cookie.domain) return true;
  return !cookie.hostOnly && host.endsWith(`.${cookie.domain}`);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath.charAt(cookiePath.length) === '/';
}

function defaultPath(url: URL): string {
  const pathname = url.pathname;
  if (!pathname.startsWith('/')) return '/';
  const lastSlash = pathname.lastIndexOf('/');
  return lastSlash <= 0 ? '/' : pathname.slice(0, lastSlash);
}

function isExpired(cookie: StoredCookie, at = nowSeconds()): boolean {
  return cookie.expires !== undefined && cookie.expires <= at;
}

/** Parses a `Set-Cookie` header for `url`, returning null if invalid or disallowed. */
export function parseSetCookie(header: string, url: URL): StoredCookie | null {
  const [pair, ...attributes] = header.split(';');
  const eq = pair.indexOf('=');
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!name) return null;

  const host = url.hostname.toLowerCase();
  const cookie: StoredCookie = {
    name,
    value,
    domain: host,
    hostOnly: true,
    path: defaultPath(url),
    secure: false,
    httpOnly: false,
  };
  let maxAge: number | undefined;
  let expires: number | undefined;

  for (const attribute of attributes) {
    const sep = attribute.indexOf('=');
    const key = (sep === -1 ? attribute : attribute.slice(0, sep)).trim().toLowerCase();
    const attrValue = sep === -1 ? '' : attribute.slice(sep + 1).trim();
    switch (key) {
      case 'domain': {
        const domain = normalizeDomain(attrValue);
        if (!domain) break;
        // Refuse cookies scoped to parent public suffixes (RFC 6265 §5.3 step 5).
        if (host !== domain && !host.endsWith(`.${domain}`)) return null;
        if (isPublicSuffix(domain)) {
          if (domain !== host) return null;
          break;
        }
        cookie.domain = domain;
        cookie.hostOnly = false;
        break;
      }
      case 'path':
        if (attrValue.startsWith('/')) cookie.path = attrValue;
        break;
      case 'secure':
        cookie.secure = true;
        break;
      case 'httponly':
        cookie.httpOnly = true;
        break;
      case 'max-age': {
        const seconds = Number(attrValue);
        if (Number.isInteger(seconds)) maxAge = seconds;
        break;
      }
      case 'expires': {
        const ms = Date.parse(attrValue);
        if (Number.isFinite(ms)) expires = Math.floor(ms / 1000);
        break;
      }
    }
  }

  if (maxAge !== undefined) cookie.expires = nowSeconds() + maxAge;
  else if (expires !== undefined) cookie.expires = expires;
  return cookie;
}

const MAX_COOKIES = 300;
const MAX_COOKIE_BYTES = 8192;

export class CookieJar {
  private cookies: StoredCookie[];

  constructor(cookies: StoredCookie[] = []) {
    this.cookies = [];
    for (const cookie of cookies) this.put(cookie);
  }

  /** Stores or expires a cookie by (name, domain, path). Returns true if the jar changed. */
  put(cookie: StoredCookie): boolean {
    if (cookie.name.length + cookie.value.length > MAX_COOKIE_BYTES) return false;
    const normalized = { ...cookie, domain: normalizeDomain(cookie.domain) };
    const index = this.cookies.findIndex(
      (existing) =>
        existing.name === normalized.name &&
        existing.domain === normalized.domain &&
        existing.path === normalized.path,
    );
    if (isExpired(normalized)) {
      if (index === -1) return false;
      this.cookies.splice(index, 1);
      return true;
    }
    if (index !== -1) {
      this.cookies[index] = normalized;
    } else {
      if (this.cookies.length >= MAX_COOKIES) this.cookies.shift();
      this.cookies.push(normalized);
    }
    return true;
  }

  /** Applies `Set-Cookie` headers from `url`. Returns true if the jar changed. */
  setCookies(url: URL, headers: string[]): boolean {
    let changed = false;
    for (const header of headers) {
      const cookie = parseSetCookie(header, url);
      if (cookie && this.put(cookie)) changed = true;
    }
    return changed;
  }

  /** Returns the `Cookie` header value for `url`, ordered longest-path first. */
  cookieHeader(url: URL): string | undefined {
    const at = nowSeconds();
    const matching = this.cookies
      .filter(
        (cookie) =>
          !isExpired(cookie, at) &&
          domainMatches(url.hostname, cookie) &&
          pathMatches(url.pathname || '/', cookie.path) &&
          (!cookie.secure || url.protocol === 'https:'),
      )
      .sort((left, right) => right.path.length - left.path.length);
    if (matching.length === 0) return undefined;
    return matching.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  }

  /** Returns a copy of all unexpired cookies for persistence. */
  toJSON(): StoredCookie[] {
    const at = nowSeconds();
    return this.cookies.filter((cookie) => !isExpired(cookie, at)).map((cookie) => ({ ...cookie }));
  }
}

/** Returns true if the response is a Cloudflare interstitial or Turnstile challenge. */
export function isCloudflareChallenge(
  status: number,
  headers: Headers,
  bodySnippet: string,
): boolean {
  if (headers.get('cf-mitigated')?.trim().toLowerCase() === 'challenge') return true;
  if (status !== 403 && status !== 503) return false;
  const server = headers.get('server')?.trim().toLowerCase() ?? '';
  if (!server.includes('cloudflare')) return false;
  return /<title>\s*just a moment|cf-browser-verification|__cf_chl_|challenge-platform/i.test(
    bodySnippet,
  );
}
