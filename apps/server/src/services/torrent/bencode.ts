import crypto from 'node:crypto';

export type BencodeDict = { [key: string]: BencodeValue };
export type BencodeValue = number | Buffer | BencodeValue[] | BencodeDict;

export interface DecodedTorrentFile {
  index: number;
  path: string;
  length: number;
}

export interface DecodedTorrent {
  infoHash: string;
  name: string;
  files: DecodedTorrentFile[];
  trackers: string[];
  magnet: string;
}

export interface ParsedMagnet {
  infoHash: string;
  name: string;
  trackers: string[];
  raw: string;
}

const MAX_BENCODE_DEPTH = 64;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

interface DecodeResult {
  value: BencodeValue;
  nextOffset: number;
  infoRange?: [number, number];
}

function decodeValue(buf: Buffer, offset: number, depth: number, trackInfo: boolean): DecodeResult {
  if (depth > MAX_BENCODE_DEPTH) {
    throw new Error('Bencode nesting depth exceeded');
  }
  if (offset >= buf.length) {
    throw new Error(`Unexpected end of bencode data at offset ${offset}`);
  }

  const marker = buf[offset];

  // Integer: i<digits>e
  if (marker === 0x69 /* 'i' */) {
    const end = buf.indexOf(0x65 /* 'e' */, offset + 1);
    if (end === -1) {
      throw new Error(`Unterminated bencode integer at offset ${offset}`);
    }
    const raw = buf.toString('ascii', offset + 1, end);
    if (!/^-?(?:0|[1-9]\d*)$/.test(raw) || raw === '-0') {
      throw new Error(`Invalid bencode integer "${raw}" at offset ${offset}`);
    }
    const num = Number(raw);
    if (!Number.isSafeInteger(num)) {
      throw new Error(`Bencode integer out of safe range "${raw}" at offset ${offset}`);
    }
    return { value: num, nextOffset: end + 1 };
  }

  // List: l<items>e
  if (marker === 0x6c /* 'l' */) {
    const items: BencodeValue[] = [];
    let cursor = offset + 1;
    while (cursor < buf.length && buf[cursor] !== 0x65 /* 'e' */) {
      const entry = decodeValue(buf, cursor, depth + 1, false);
      items.push(entry.value);
      cursor = entry.nextOffset;
    }
    if (cursor >= buf.length || buf[cursor] !== 0x65 /* 'e' */) {
      throw new Error(`Unterminated bencode list at offset ${offset}`);
    }
    return { value: items, nextOffset: cursor + 1 };
  }

  // Dictionary: d<key><value>...e
  if (marker === 0x64 /* 'd' */) {
    const dict: BencodeDict = Object.create(null) as BencodeDict;
    let cursor = offset + 1;
    let infoRange: [number, number] | undefined;

    while (cursor < buf.length && buf[cursor] !== 0x65 /* 'e' */) {
      const keyResult = decodeByteString(buf, cursor);
      const key = keyResult.value.toString('utf8');
      const valueStart = keyResult.nextOffset;
      const valResult = decodeValue(buf, valueStart, depth + 1, false);
      if (trackInfo && depth === 0 && key === 'info') {
        infoRange = [valueStart, valResult.nextOffset];
      }
      if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
        dict[key] = valResult.value;
      }
      cursor = valResult.nextOffset;
    }
    if (cursor >= buf.length || buf[cursor] !== 0x65 /* 'e' */) {
      throw new Error(`Unterminated bencode dictionary at offset ${offset}`);
    }
    return { value: dict, nextOffset: cursor + 1, infoRange };
  }

  // Byte string: <length>:<bytes>
  if (marker >= 0x30 && marker <= 0x39) {
    return decodeByteString(buf, offset);
  }

  throw new Error(`Unexpected bencode token 0x${marker.toString(16)} at offset ${offset}`);
}

function decodeByteString(buf: Buffer, offset: number): { value: Buffer; nextOffset: number } {
  const colon = buf.indexOf(0x3a /* ':' */, offset);
  if (colon === -1) {
    throw new Error(`Unterminated bencode byte string length at offset ${offset}`);
  }
  const lenRaw = buf.toString('ascii', offset, colon);
  if (!/^(?:0|[1-9]\d*)$/.test(lenRaw)) {
    throw new Error(`Invalid bencode byte string length "${lenRaw}" at offset ${offset}`);
  }
  const length = Number(lenRaw);
  const start = colon + 1;
  const end = start + length;
  if (!Number.isSafeInteger(length) || end > buf.length) {
    throw new Error(`Bencode byte string exceeds buffer bounds at offset ${offset}`);
  }
  return { value: buf.subarray(start, end), nextOffset: end };
}

/** Pure TypeScript bencode decoder. Byte strings decode to Node Buffers. */
export function decodeBencode(input: Buffer | Uint8Array): BencodeValue {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length === 0) {
    throw new Error('Cannot decode empty bencode input');
  }
  return decodeValue(buf, 0, 0, false).value;
}

/** Pure TypeScript bencode encoder (useful for tests and torrent serialization). */
export function encodeBencode(value: BencodeValue | string | Uint8Array): Buffer {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`Cannot bencode non-integer number: ${value}`);
    }
    return Buffer.from(`i${value}e`, 'ascii');
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([Buffer.from(`${bytes.length}:`, 'ascii'), bytes]);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    return Buffer.concat([Buffer.from(`${bytes.length}:`, 'ascii'), bytes]);
  }
  if (Array.isArray(value)) {
    const parts: Buffer[] = [Buffer.from('l', 'ascii')];
    for (const item of value) {
      parts.push(encodeBencode(item));
    }
    parts.push(Buffer.from('e', 'ascii'));
    return Buffer.concat(parts);
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .map((key) => ({ key, raw: Buffer.from(key, 'utf8') }))
      .sort((a, b) => Buffer.compare(a.raw, b.raw));
    const parts: Buffer[] = [Buffer.from('d', 'ascii')];
    for (const { key, raw } of keys) {
      parts.push(Buffer.from(`${raw.length}:`, 'ascii'), raw);
      parts.push(encodeBencode(value[key]));
    }
    parts.push(Buffer.from('e', 'ascii'));
    return Buffer.concat(parts);
  }
  throw new Error(`Unsupported bencode value type: ${typeof value}`);
}

function asUtf8(value: BencodeValue | undefined): string {
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return '';
}

function isBencodeDict(value: BencodeValue | undefined): value is BencodeDict {
  return Boolean(
    value && typeof value === 'object' && !Buffer.isBuffer(value) && !Array.isArray(value),
  );
}

/** Converts a 32-character RFC 4648 base32 btih hash into a 40-character lowercase hex string. */
export function base32ToHex(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase().replace(/=+$/, '');
  if (cleaned.length !== 32) return null;

  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (let i = 0; i < cleaned.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 0xff);
    }
  }
  if (bytes.length !== 20) return null;
  return Buffer.from(bytes).toString('hex').toLowerCase();
}

/** Normalizes a 40-char hex or 32-char base32 btih hash to 40-char lowercase hex, or null. */
export function normalizeInfoHash(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^[a-fA-F0-9]{40}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return base32ToHex(trimmed);
}

/** Builds a canonical magnet URI from an infohash, optional display name, and trackers. */
export function buildMagnetUri(
  infoHash: string,
  name?: string,
  trackers: readonly string[] = [],
): string {
  const normalized = normalizeInfoHash(infoHash);
  if (!normalized) {
    throw new Error('Invalid infoHash for magnet URI');
  }
  const parts = [`xt=urn:btih:${normalized}`];
  if (name && name.trim()) {
    parts.push(`dn=${encodeURIComponent(name.trim())}`);
  }
  const seen = new Set<string>();
  for (const tr of trackers) {
    const trimmed = tr.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    parts.push(`tr=${encodeURIComponent(trimmed)}`);
  }
  return `magnet:?${parts.join('&')}`;
}

/** Decodes a `.torrent` metainfo buffer and computes its SHA-1 infohash over the raw info bytes. */
export function decodeTorrentBuffer(input: Buffer | Uint8Array): DecodedTorrent {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length === 0) {
    throw new Error('Empty torrent buffer');
  }
  const decoded = decodeValue(buf, 0, 0, true);
  if (!isBencodeDict(decoded.value)) {
    throw new Error('Torrent metainfo root must be a bencode dictionary');
  }
  const root = decoded.value;
  const info = root.info;
  if (!isBencodeDict(info) || !decoded.infoRange) {
    throw new Error('Torrent metainfo is missing a valid info dictionary');
  }

  const [infoStart, infoEnd] = decoded.infoRange;
  const infoHash = crypto
    .createHash('sha1')
    .update(buf.subarray(infoStart, infoEnd))
    .digest('hex')
    .toLowerCase();

  const name = (asUtf8(info['name.utf-8']) || asUtf8(info.name)).trim() || infoHash;

  const files: DecodedTorrentFile[] = [];
  if (Array.isArray(info.files)) {
    info.files.forEach((entry, index) => {
      if (!isBencodeDict(entry)) return;
      const pathParts = Array.isArray(entry['path.utf-8'])
        ? entry['path.utf-8']
        : Array.isArray(entry.path)
          ? entry.path
          : [];
      const segments = pathParts.map((segment) => asUtf8(segment)).filter(Boolean);
      const length = typeof entry.length === 'number' && entry.length >= 0 ? entry.length : 0;
      files.push({
        index,
        path: segments.length > 0 ? segments.join('/') : `file-${index}`,
        length,
      });
    });
  } else {
    const length = typeof info.length === 'number' && info.length >= 0 ? info.length : 0;
    files.push({ index: 0, path: name, length });
  }

  const trackers: string[] = [];
  const seenTrackers = new Set<string>();
  const addTracker = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || seenTrackers.has(trimmed)) return;
    seenTrackers.add(trimmed);
    trackers.push(trimmed);
  };

  const primaryAnnounce = asUtf8(root.announce);
  if (primaryAnnounce) addTracker(primaryAnnounce);

  if (Array.isArray(root['announce-list'])) {
    for (const tier of root['announce-list']) {
      if (Array.isArray(tier)) {
        for (const entry of tier) {
          const tracker = asUtf8(entry);
          if (tracker) addTracker(tracker);
        }
      } else {
        const tracker = asUtf8(tier);
        if (tracker) addTracker(tracker);
      }
    }
  }

  return {
    infoHash,
    name,
    files,
    trackers,
    magnet: buildMagnetUri(infoHash, name, trackers),
  };
}

/** Parses a `magnet:?` URI, normalizing 40-char hex or 32-char base32 `btih` infohashes. */
export function parseMagnetUri(uri: string): ParsedMagnet {
  const raw = uri.trim();
  if (!/^magnet:\?/i.test(raw)) {
    throw new Error('Invalid magnet URI: must start with "magnet:?"');
  }
  const queryPart = raw.slice(raw.indexOf('?') + 1);
  const params = new URLSearchParams(queryPart);

  let infoHash: string | null = null;
  for (const xt of params.getAll('xt')) {
    const match = /^urn:btih:([A-Za-z0-9=]+)$/i.exec(xt.trim());
    if (match) {
      const normalized = normalizeInfoHash(match[1]);
      if (normalized) {
        infoHash = normalized;
        break;
      }
    }
  }

  if (!infoHash) {
    throw new Error('Invalid magnet URI: missing or malformed btih info hash');
  }

  const name = params.get('dn')?.trim() || infoHash;
  const trackers: string[] = [];
  const seen = new Set<string>();
  for (const tr of params.getAll('tr')) {
    const trimmed = tr.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    trackers.push(trimmed);
  }

  return { infoHash, name, trackers, raw };
}
