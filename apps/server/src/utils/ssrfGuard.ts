import dns from 'dns/promises';
import dnsCallback from 'dns';
import net from 'net';
import http from 'http';
import https from 'https';

export class UnsafeUrlError extends Error {
  constructor(message = 'URL resolves to a disallowed address') {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

// Decode both dotted (::ffff:127.0.0.1) and hex (::ffff:7f00:1) forms so hex isn't misclassified as public.
function unmapIpv4(normalized: string): string | null {
  if (!normalized.startsWith('::ffff:')) {
    return null;
  }
  const suffix = normalized.slice('::ffff:'.length);

  if (net.isIPv4(suffix)) {
    return suffix;
  }

  // Hex form: one or two groups encoding the 32 bits.
  const groups = suffix.split(':');
  if (groups.length !== 2 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) {
    return null;
  }
  const [high, low] = groups.map((g) => parseInt(g, 16));
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

const IPV4_NON_PUBLIC_RANGES = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
] as const;

const IPV6_NON_PUBLIC_RANGES = [
  '::/128',
  '::1/128',
  '::/96',
  '::ffff:0:0/96',
  '64:ff9b::/96',
  '64:ff9b:1::/48',
  '100::/64',
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '3fff::/20',
  '5f00::/16',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
] as const;

function addressValue(ip: string, family: 4 | 6): bigint {
  if (family === 4) {
    return ip.split('.').reduce((value, octet) => (value << 8n) | BigInt(Number(octet)), 0n);
  }

  const normalized = ip.toLowerCase();
  const embeddedIpv4 = normalized.match(/(?:^|:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  const ipv6 = embeddedIpv4
    ? normalized.replace(
        embeddedIpv4[1],
        (() => {
          const value = addressValue(embeddedIpv4[1], 4);
          return `${Number((value >> 16n) & 0xffffn).toString(16)}:${Number(value & 0xffffn).toString(16)}`;
        })(),
      )
    : normalized;
  const halves = ipv6.split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  const groups = [
    ...left,
    ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'),
    ...right,
  ];
  return groups.reduce((value, group) => (value << 16n) | BigInt(`0x${group || '0'}`), 0n);
}

function isInRange(ip: string, range: string, family: 4 | 6): boolean {
  const [network, prefixText] = range.split('/');
  const prefix = Number(prefixText);
  const bits = family === 4 ? 32n : 128n;
  const shift = bits - BigInt(prefix);
  return addressValue(ip, family) >> shift === addressValue(network, family) >> shift;
}

/** Returns true if the IP is in a private, loopback, link-local, or reserved range. */
export function isDisallowedIpAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return IPV4_NON_PUBLIC_RANGES.some((range) => isInRange(ip, range, 4));
  if (!net.isIPv6(ip)) return true;

  // Zone IDs only exist on link-local addresses and fail hex parsing; refuse without throwing inside lookup.
  if (ip.includes('%')) return true;
  const normalized = ip.toLowerCase();
  try {
    const mapped = unmapIpv4(normalized);
    if (mapped !== null) return isDisallowedIpAddress(mapped);
    return IPV6_NON_PUBLIC_RANGES.some((range) => isInRange(normalized, range, 6));
  } catch {
    return true;
  }
}

function isPrivateOrReservedIp(ip: string): boolean {
  return isDisallowedIpAddress(ip);
}

function unbracketHost(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function isLocalhostName(rawHostname: string): boolean {
  const host = unbracketHost(rawHostname).trim().toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost');
}

/** Synchronous check for axios `beforeRedirect` to reject private/reserved IP literals. */
export function isDisallowedRedirectHost(rawHostname: string): boolean {
  const hostname = unbracketHost(rawHostname).trim();
  return net.isIP(hostname) ? isPrivateOrReservedIp(hostname) : isLocalhostName(hostname);
}

/**
 * HTTP agent `lookup` that rejects private/reserved IPs at socket connect time,
 * preventing DNS rebinding (TOCTOU) and redirect bypasses. Callers must set `proxy: false`.
 */
export const guardedLookup: net.LookupFunction = (hostname, options, callback) => {
  dnsCallback.lookup(hostname, options, (err, address, family) => {
    if (err) {
      callback(err, address as string, family as number);
      return;
    }

    const addresses = Array.isArray(address)
      ? (address as { address: string }[]).map((entry) => entry.address)
      : [address as string];

    const blocked = addresses.find((candidate) => isPrivateOrReservedIp(candidate));
    if (blocked) {
      callback(new UnsafeUrlError(`Refusing to connect to ${hostname} (${blocked})`), '', 0);
      return;
    }

    callback(null, address as string, family as number);
  });
};

function assertConnectHostPublic(options: { host?: string; hostname?: string }): void {
  const raw = options.host ?? options.hostname ?? '';
  const host = unbracketHost(String(raw)).trim();
  if (!host) return;
  if (isLocalhostName(host)) {
    throw new UnsafeUrlError(`Refusing to connect to ${host}`);
  }
  if (net.isIP(host) && isPrivateOrReservedIp(host)) {
    throw new UnsafeUrlError(`Refusing to connect to ${host}`);
  }
}

// Validate both DNS lookup and direct IP literals (net.connect skips lookup for literals).
class GuardedHttpAgent extends http.Agent {
  override createConnection(
    options: http.ClientRequestArgs,
    callback?: (err: Error | null, stream: net.Socket) => void,
  ): net.Socket {
    assertConnectHostPublic(options as { host?: string; hostname?: string });
    return (
      http.Agent.prototype.createConnection as (
        this: http.Agent,
        opts: http.ClientRequestArgs,
        cb?: (err: Error | null, stream: net.Socket) => void,
      ) => net.Socket
    ).call(this, options, callback);
  }
}

class GuardedHttpsAgent extends https.Agent {
  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: net.Socket) => void,
  ): net.Socket {
    assertConnectHostPublic(options as { host?: string; hostname?: string });
    return (
      https.Agent.prototype.createConnection as (
        this: https.Agent,
        opts: https.RequestOptions,
        cb?: (err: Error | null, stream: net.Socket) => void,
      ) => net.Socket
    ).call(this, options, callback);
  }
}

export const guardedHttpAgent: http.Agent = new GuardedHttpAgent({ lookup: guardedLookup });
export const guardedHttpsAgent: https.Agent = new GuardedHttpsAgent({ lookup: guardedLookup });

function isLoopbackIp(ip: string): boolean {
  if (net.isIPv4(ip)) return isInRange(ip, '127.0.0.0/8', 4);
  if (!net.isIPv6(ip) || ip.includes('%')) return false;
  const normalized = ip.toLowerCase();
  const mapped = unmapIpv4(normalized);
  if (mapped !== null) return isInRange(mapped, '127.0.0.0/8', 4);
  return isInRange(normalized, '::1/128', 6);
}

function isDisallowedNonLoopbackIp(ip: string): boolean {
  return !isLoopbackIp(ip) && isPrivateOrReservedIp(ip);
}

/** Lookup permitting public or loopback IPs while still blocking RFC1918, link-local, and metadata IPs. */
export const loopbackOrPublicLookup: net.LookupFunction = (hostname, options, callback) => {
  dnsCallback.lookup(hostname, options, (err, address, family) => {
    if (err) {
      callback(err, address as string, family as number);
      return;
    }

    const addresses = Array.isArray(address)
      ? (address as { address: string }[]).map((entry) => entry.address)
      : [address as string];

    const blocked = addresses.find((candidate) => isDisallowedNonLoopbackIp(candidate));
    if (blocked) {
      callback(new UnsafeUrlError(`Refusing to connect to ${hostname} (${blocked})`), '', 0);
      return;
    }

    callback(null, address as string, family as number);
  });
};

function assertConnectHostLoopbackOrPublic(options: { host?: string; hostname?: string }): void {
  const raw = options.host ?? options.hostname ?? '';
  const host = unbracketHost(String(raw)).trim();
  if (!host || isLocalhostName(host)) return;
  if (net.isIP(host) && isDisallowedNonLoopbackIp(host)) {
    throw new UnsafeUrlError(`Refusing to connect to ${host}`);
  }
}

class LoopbackOrPublicHttpAgent extends http.Agent {
  override createConnection(
    options: http.ClientRequestArgs,
    callback?: (err: Error | null, stream: net.Socket) => void,
  ): net.Socket {
    assertConnectHostLoopbackOrPublic(options as { host?: string; hostname?: string });
    return (
      http.Agent.prototype.createConnection as (
        this: http.Agent,
        opts: http.ClientRequestArgs,
        cb?: (err: Error | null, stream: net.Socket) => void,
      ) => net.Socket
    ).call(this, options, callback);
  }
}

class LoopbackOrPublicHttpsAgent extends https.Agent {
  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: net.Socket) => void,
  ): net.Socket {
    assertConnectHostLoopbackOrPublic(options as { host?: string; hostname?: string });
    return (
      https.Agent.prototype.createConnection as (
        this: https.Agent,
        opts: https.RequestOptions,
        cb?: (err: Error | null, stream: net.Socket) => void,
      ) => net.Socket
    ).call(this, options, callback);
  }
}

export const loopbackOrPublicHttpAgent: http.Agent = new LoopbackOrPublicHttpAgent({
  lookup: loopbackOrPublicLookup,
});
export const loopbackOrPublicHttpsAgent: https.Agent = new LoopbackOrPublicHttpsAgent({
  lookup: loopbackOrPublicLookup,
});

/** Returns non-pooled guarded agents to bypass CDN keep-alive connection blocks. */
export function freshGuardedAgents(): { httpAgent: http.Agent; httpsAgent: https.Agent } {
  return {
    httpAgent: new GuardedHttpAgent({ lookup: guardedLookup, keepAlive: false }),
    httpsAgent: new GuardedHttpsAgent({ lookup: guardedLookup, keepAlive: false }),
  };
}

/** Pre-flight URL check; defense-in-depth alongside `guardedLookup` (subject to DNS TOCTOU). */
export async function assertPublicHttpUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError('Invalid URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UnsafeUrlError('Unsupported URL protocol');
  }

  const hostname = unbracketHost(parsed.hostname).trim();
  if (isLocalhostName(hostname)) {
    throw new UnsafeUrlError('URL resolves to a disallowed address');
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new UnsafeUrlError('URL resolves to a disallowed address');
    }
    return parsed;
  }

  let addresses: string[];
  try {
    addresses = (await dns.lookup(hostname, { all: true })).map((a) => a.address);
  } catch {
    throw new UnsafeUrlError('Could not resolve URL host');
  }

  if (addresses.length === 0 || addresses.some(isPrivateOrReservedIp)) {
    throw new UnsafeUrlError('URL resolves to a disallowed address');
  }

  return parsed;
}
