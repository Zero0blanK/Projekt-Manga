// DoH JSON resolver; never include resolver URLs in errors (they may contain account IDs).
import net from 'node:net';

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

type FetchLike = (url: URL, init: RequestInit) => Promise<Response>;

const DOH_TIMEOUT_MS = 5000;
const MAX_DOH_RESPONSE_BYTES = 64 * 1024;
const MIN_TTL_MS = 30_000;
const MAX_TTL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 256;

const RECORD_TYPES = [
  { type: 1, name: 'A', family: 4 },
  { type: 28, name: 'AAAA', family: 6 },
] as const;

const cache = new Map<string, { addresses: ResolvedAddress[]; expiresAt: number }>();

export function clearDohCacheForTests(): void {
  cache.clear();
}

function isPrivateDohHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (net.isIPv4(host)) {
    const [a, b, c] = host.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    );
  }
  if (net.isIPv6(host)) {
    return (
      host === '::' ||
      host === '::1' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      /^fe[89ab]/i.test(host) ||
      host.startsWith('::ffff:')
    );
  }
  return false;
}

/** Returns true if `raw` is an HTTPS resolver URL without credentials or a private host. */
export function isUsableDohUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === 'https:' && !url.username && !url.password && !isPrivateDohHost(url.hostname)
    );
  } catch {
    return false;
  }
}

async function queryType(
  hostname: string,
  endpoint: URL,
  record: (typeof RECORD_TYPES)[number],
  fetchImpl: FetchLike,
  readBody: (response: Response) => Promise<Buffer>,
  signal: AbortSignal,
): Promise<{ addresses: ResolvedAddress[]; ttlMs: number }> {
  const url = new URL(endpoint);
  url.searchParams.set('name', hostname);
  url.searchParams.set('type', record.name);
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { accept: 'application/dns-json' },
    // Never follow redirects from a DoH resolver; the target was not SSRF-checked.
    redirect: 'manual',
    signal,
  });
  if (!response.ok) throw new Error(`resolver answered HTTP ${response.status}`);
  const parsed: unknown = JSON.parse((await readBody(response)).toString('utf8'));
  if (!parsed || typeof parsed !== 'object') throw new Error('resolver sent no JSON object');
  const { Status, Answer } = parsed as { Status?: unknown; Answer?: unknown };
  if (Status !== 0) throw new Error(`resolver status ${String(Status)}`);
  const addresses: ResolvedAddress[] = [];
  let ttlMs = MAX_TTL_MS;
  for (const answer of Array.isArray(Answer) ? Answer : []) {
    if (!answer || typeof answer !== 'object') continue;
    const { type, data, TTL } = answer as { type?: unknown; data?: unknown; TTL?: unknown };
    if (type !== record.type || typeof data !== 'string') continue;
    if (net.isIP(data) !== record.family) continue;
    addresses.push({ address: data, family: record.family });
    if (typeof TTL === 'number' && Number.isFinite(TTL)) ttlMs = Math.min(ttlMs, TTL * 1000);
  }
  return { addresses, ttlMs };
}

/** Resolves `hostname` via DoH (IPv4 first), caching answers for 30s–5m. */
export async function resolveWithDoh(
  hostname: string,
  dohUrl: string,
  fetchImpl: FetchLike,
  readBody: (response: Response, maxBytes: number) => Promise<Buffer>,
  signal: AbortSignal,
): Promise<ResolvedAddress[]> {
  if (!isUsableDohUrl(dohUrl)) throw new Error('DNS over HTTPS resolver URL is not usable');
  const key = `${dohUrl}\n${hostname}`;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.addresses;

  const combined = AbortSignal.any([signal, AbortSignal.timeout(DOH_TIMEOUT_MS)]);
  let results: Array<{ addresses: ResolvedAddress[]; ttlMs: number } | null>;
  try {
    results = await Promise.all(
      RECORD_TYPES.map((record) =>
        queryType(
          hostname,
          new URL(dohUrl),
          record,
          fetchImpl,
          (response) => readBody(response, MAX_DOH_RESPONSE_BYTES),
          combined,
        ).catch((error: unknown) => {
          // Allow single record-type failure (e.g. no AAAA) unless caller aborted.
          if (signal.aborted) throw error;
          return null;
        }),
      ),
    );
  } catch {
    signal.throwIfAborted();
    throw new Error(`DNS over HTTPS lookup failed for ${hostname}`);
  }
  const addresses = results.flatMap((result) => result?.addresses ?? []);
  if (addresses.length === 0) {
    throw new Error(`DNS over HTTPS lookup failed for ${hostname}`);
  }
  const ttlMs = Math.max(
    MIN_TTL_MS,
    Math.min(...results.map((result) => result?.ttlMs ?? MAX_TTL_MS)),
  );
  if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
  cache.set(key, { addresses, expiresAt: Date.now() + ttlMs });
  return addresses;
}
