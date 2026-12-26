import net from 'node:net';
import axios from 'axios';
import { isTag, type Element } from 'domhandler';
import { DomUtils, parseDocument } from 'htmlparser2';
import type { TorrentIndexerFormat } from '@projekt-manga/types';
import {
  assertPublicHttpUrl,
  guardedHttpAgent,
  guardedHttpsAgent,
  isDisallowedRedirectHost,
  loopbackOrPublicHttpAgent,
  loopbackOrPublicHttpsAgent,
  UnsafeUrlError,
} from '../../utils/ssrfGuard.js';
import { getServerUserAgent } from '../../utils/userAgent.js';
import { buildMagnetUri, normalizeInfoHash, parseMagnetUri } from './bencode.js';
import type { TorrentFeedItem } from './parser.js';

const MAX_FEED_BYTES = 10 * 1024 * 1024;
const MAX_TORRENT_FILE_BYTES = 10 * 1024 * 1024;
const FEED_TIMEOUT_MS = 20_000;

export interface IndexerFetchTarget {
  url: string;
  format: TorrentIndexerFormat;
  apiKey?: string | null;
}

export interface FetchIndexerFeedOptions {
  query?: string;
  limit?: number;
  offset?: number;
  allowLocal: boolean;
}

function unbracketHost(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/** True only for explicit loopback hostnames/IPs (localhost, 127.0.0.0/8, ::1). */
export function isLoopbackHost(rawHostname: string): boolean {
  const host = unbracketHost(rawHostname.trim().toLowerCase());
  if (host === 'localhost' || host === '::1') return true;
  if (net.isIPv4(host)) {
    return host.startsWith('127.');
  }
  if (host.startsWith('::ffff:')) {
    const suffix = host.slice('::ffff:'.length);
    return net.isIPv4(suffix) && suffix.startsWith('127.');
  }
  return false;
}

/**
 * Validates an indexer or `.torrent` URL.
 * Always enforces http(s) and `assertPublicHttpUrl` unless `allowLocal` is true AND
 * the target host is explicitly loopback (e.g. local Prowlarr/Jackett on 127.0.0.1).
 */
export async function validateIndexerUrl(
  rawUrl: string,
  allowLocal: boolean,
): Promise<{ url: URL; isLocal: boolean }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError('Invalid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UnsafeUrlError('Unsupported URL protocol');
  }
  if (allowLocal && isLoopbackHost(parsed.hostname)) {
    return { url: parsed, isLocal: true };
  }
  const validated = await assertPublicHttpUrl(rawUrl);
  return { url: validated, isLocal: false };
}

function parseOptionalInt(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

function parseIsoDate(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const ts = Date.parse(trimmed);
  return Number.isFinite(ts) ? new Date(ts).toISOString() : '';
}

function findFirstDescendant(root: Element, names: readonly string[]): Element | null {
  return DomUtils.findOne((el) => isTag(el) && names.includes(el.name), root.children, true);
}

function nodeText(el: Element | null): string {
  return el ? DomUtils.textContent(el).trim() : '';
}

/**
 * Parses Torznab XML or standard RSS/Atom XML into normalized `TorrentFeedItem[]`.
 * Pure function with zero network calls.
 */
export function parseTorznabXml(xml: string): TorrentFeedItem[] {
  const doc = parseDocument(xml, { xmlMode: true });
  const rssItems = DomUtils.getElementsByTagName('item', doc, true);
  const itemNodes =
    rssItems.length > 0 ? rssItems : DomUtils.getElementsByTagName('entry', doc, true);
  const items: TorrentFeedItem[] = [];

  for (const el of itemNodes) {
    const title = nodeText(findFirstDescendant(el, ['title']));
    if (!title) continue;

    const linkEl = findFirstDescendant(el, ['link']);
    const rawLink = nodeText(linkEl) || linkEl?.attribs?.href?.trim() || '';
    const guid = nodeText(findFirstDescendant(el, ['guid', 'id'])) || undefined;
    const pubDate = parseIsoDate(
      nodeText(findFirstDescendant(el, ['pubDate', 'published', 'updated'])),
    );
    const description = nodeText(findFirstDescendant(el, ['description', 'summary'])) || undefined;

    const enclosureEl = findFirstDescendant(el, ['enclosure']);
    const enclosureUrl = enclosureEl?.attribs?.url?.trim() || '';
    const enclosureLength = parseOptionalInt(enclosureEl?.attribs?.length);

    // Collect torznab:attr / newznab:attr name=value pairs.
    const attrs = new Map<string, string>();
    for (const child of el.children) {
      if (!isTag(child)) continue;
      const tag = child.name.toLowerCase();
      if (tag === 'torznab:attr' || tag === 'newznab:attr' || tag.endsWith(':attr')) {
        const name = child.attribs?.name?.trim().toLowerCase();
        const value = child.attribs?.value?.trim();
        if (name && value !== undefined && !attrs.has(name)) {
          attrs.set(name, value);
        }
      }
    }

    // Also inspect generic namespaced torrent/media child tags.
    let childMagnet = '';
    let childInfoHash = '';
    let childSeeders: number | null = null;
    let childPeers: number | null = null;
    let childSize: number | null = null;
    let thumbnailUrl: string | null = attrs.get('coverurl') ?? attrs.get('poster') ?? null;

    for (const child of el.children) {
      if (!isTag(child)) continue;
      const tag = child.name.toLowerCase();
      const localName = tag.includes(':') ? tag.slice(tag.indexOf(':') + 1) : tag;
      const text = DomUtils.textContent(child).trim();

      if (localName === 'magneturi' || localName === 'magneturl') {
        if (!childMagnet && text) childMagnet = text;
      } else if (localName === 'infohash') {
        if (!childInfoHash && text) childInfoHash = text;
      } else if (localName === 'seeders') {
        if (childSeeders === null) childSeeders = parseOptionalInt(text);
      } else if (localName === 'peers' || localName === 'leechers') {
        if (childPeers === null) childPeers = parseOptionalInt(text);
      } else if (localName === 'contentlength' || localName === 'size') {
        if (childSize === null) childSize = parseOptionalInt(text);
      } else if (localName === 'thumbnail' && !thumbnailUrl) {
        const thumbAttr = child.attribs?.url?.trim();
        if (thumbAttr && /^https?:\/\//i.test(thumbAttr)) {
          thumbnailUrl = thumbAttr;
        }
      }
    }

    const attrMagnet = attrs.get('magneturl') || childMagnet || '';
    const attrHash = attrs.get('infohash') || childInfoHash || '';

    let magnet: string | null = null;
    if (/^magnet:\?/i.test(attrMagnet)) {
      magnet = attrMagnet;
    } else if (/^magnet:\?/i.test(rawLink)) {
      magnet = rawLink;
    } else if (/^magnet:\?/i.test(enclosureUrl)) {
      magnet = enclosureUrl;
    }

    let infoHash = attrHash ? normalizeInfoHash(attrHash) : null;
    if (!infoHash && magnet) {
      try {
        infoHash = parseMagnetUri(magnet).infoHash;
      } catch {
        // Malformed magnet; leave infoHash null.
      }
    }
    if (!magnet && infoHash) {
      magnet = buildMagnetUri(infoHash, title);
    }

    let torrentUrl: string | null = null;
    if (/^https?:\/\//i.test(enclosureUrl)) {
      torrentUrl = enclosureUrl;
    } else if (/^https?:\/\//i.test(rawLink)) {
      torrentUrl = rawLink;
    }

    const sizeBytes = parseOptionalInt(attrs.get('size')) ?? childSize ?? enclosureLength ?? null;
    const seeders = parseOptionalInt(attrs.get('seeders')) ?? childSeeders ?? null;
    const peers = parseOptionalInt(attrs.get('peers')) ?? childPeers ?? null;

    items.push({
      title,
      link: rawLink || torrentUrl || magnet || '',
      magnet,
      torrentUrl,
      infoHash,
      pubDate,
      sizeBytes,
      seeders,
      peers,
      guid,
      description,
      thumbnailUrl: thumbnailUrl && /^https?:\/\//i.test(thumbnailUrl) ? thumbnailUrl : null,
    });
  }

  return items;
}

function buildFeedRequestUrl(target: IndexerFetchTarget, options: FetchIndexerFeedOptions): string {
  const url = new URL(target.url);
  if (target.format === 'torznab') {
    if (!url.searchParams.has('t')) {
      url.searchParams.set('t', 'search');
    }
    if (options.query && options.query.trim()) {
      url.searchParams.set('q', options.query.trim());
    }
    if (options.limit && options.limit > 0) {
      url.searchParams.set('limit', String(Math.min(options.limit, 100)));
    }
    if (options.offset && options.offset > 0) {
      url.searchParams.set('offset', String(options.offset));
    }
  }
  if (target.apiKey && !url.searchParams.has('apikey')) {
    url.searchParams.set('apikey', target.apiKey);
  }
  return url.toString();
}

/** Fetches and parses a Torznab or RSS feed with SSRF protection. */
export async function fetchIndexerFeed(
  target: IndexerFetchTarget,
  options: FetchIndexerFeedOptions,
): Promise<TorrentFeedItem[]> {
  const requestUrl = buildFeedRequestUrl(target, options);
  const { isLocal } = await validateIndexerUrl(requestUrl, options.allowLocal);

  const response = await axios.get<string>(requestUrl, {
    timeout: FEED_TIMEOUT_MS,
    maxContentLength: MAX_FEED_BYTES,
    maxBodyLength: MAX_FEED_BYTES,
    responseType: 'text',
    headers: {
      'User-Agent': getServerUserAgent(),
      Accept: 'application/rss+xml, application/xml, text/xml, */*',
    },
    proxy: false,
    ...(isLocal
      ? {
          httpAgent: loopbackOrPublicHttpAgent,
          httpsAgent: loopbackOrPublicHttpsAgent,
          beforeRedirect: (redirectOptions: { hostname?: string; protocol?: string }) => {
            const host = String(redirectOptions.hostname ?? '');
            const proto = String(redirectOptions.protocol ?? '');
            if (proto && proto !== 'http:' && proto !== 'https:') {
              throw new UnsafeUrlError('Redirect target protocol is disallowed');
            }
            if (!isLoopbackHost(host) && isDisallowedRedirectHost(host)) {
              throw new UnsafeUrlError('Redirect target is disallowed');
            }
          },
        }
      : {
          httpAgent: guardedHttpAgent,
          httpsAgent: guardedHttpsAgent,
          beforeRedirect: (redirectOptions: { hostname?: string; protocol?: string }) => {
            const proto = String(redirectOptions.protocol ?? '');
            if (proto && proto !== 'http:' && proto !== 'https:') {
              throw new UnsafeUrlError('Redirect target protocol is disallowed');
            }
            if (isDisallowedRedirectHost(String(redirectOptions.hostname ?? ''))) {
              throw new UnsafeUrlError('Redirect target is disallowed');
            }
          },
        }),
    validateStatus: () => true,
  });

  if (response.status === 401 || response.status === 403) {
    throw new Error('Indexer rejected credentials or API key');
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Indexer answered with status ${response.status}`);
  }
  if (typeof response.data !== 'string' || !response.data.trim()) {
    return [];
  }

  let items = parseTorznabXml(response.data);

  // RSS feeds do not support server-side query parameters; filter by title locally.
  if (target.format === 'rss' && options.query && options.query.trim()) {
    const terms = options.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    items = items.filter((item) => {
      const haystack = item.title.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }

  return items;
}

/** Downloads a `.torrent` file with SSRF protection and size cap. */
export async function downloadTorrentFile(
  torrentUrl: string,
  allowLocal: boolean,
): Promise<Buffer> {
  const { isLocal } = await validateIndexerUrl(torrentUrl, allowLocal);

  const response = await axios.get<ArrayBuffer>(torrentUrl, {
    timeout: FEED_TIMEOUT_MS,
    maxContentLength: MAX_TORRENT_FILE_BYTES,
    maxBodyLength: MAX_TORRENT_FILE_BYTES,
    responseType: 'arraybuffer',
    headers: {
      'User-Agent': getServerUserAgent(),
      Accept: 'application/x-bittorrent, application/octet-stream, */*',
    },
    proxy: false,
    ...(isLocal
      ? {
          httpAgent: loopbackOrPublicHttpAgent,
          httpsAgent: loopbackOrPublicHttpsAgent,
          beforeRedirect: (redirectOptions: { hostname?: string; protocol?: string }) => {
            const host = String(redirectOptions.hostname ?? '');
            const proto = String(redirectOptions.protocol ?? '');
            if (proto && proto !== 'http:' && proto !== 'https:') {
              throw new UnsafeUrlError('Redirect target protocol is disallowed');
            }
            if (!isLoopbackHost(host) && isDisallowedRedirectHost(host)) {
              throw new UnsafeUrlError('Redirect target is disallowed');
            }
          },
        }
      : {
          httpAgent: guardedHttpAgent,
          httpsAgent: guardedHttpsAgent,
          beforeRedirect: (redirectOptions: { hostname?: string; protocol?: string }) => {
            const proto = String(redirectOptions.protocol ?? '');
            if (proto && proto !== 'http:' && proto !== 'https:') {
              throw new UnsafeUrlError('Redirect target protocol is disallowed');
            }
            if (isDisallowedRedirectHost(String(redirectOptions.hostname ?? ''))) {
              throw new UnsafeUrlError('Redirect target is disallowed');
            }
          },
        }),
    validateStatus: () => true,
  });

  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Could not download torrent file (status ${response.status})`);
  }

  return Buffer.from(response.data);
}
