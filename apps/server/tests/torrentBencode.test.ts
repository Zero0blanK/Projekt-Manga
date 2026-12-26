import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  base32ToHex,
  buildMagnetUri,
  decodeBencode,
  decodeTorrentBuffer,
  encodeBencode,
  normalizeInfoHash,
  parseMagnetUri,
} from '../src/services/torrent/bencode.js';

describe('bencode decoder & encoder contracts', () => {
  it('round-trips integers, buffers, lists, and sorted dictionaries', () => {
    const payload = {
      z: 0,
      neg: -42,
      arr: [1, Buffer.from('hello'), { inner: Buffer.from('日本語', 'utf8') }],
    };
    const encoded = encodeBencode(payload);
    const decoded = decodeBencode(encoded) as Record<string, unknown>;
    expect(decoded.z).toBe(0);
    expect(decoded.neg).toBe(-42);
    expect(Array.isArray(decoded.arr)).toBe(true);
    expect(((decoded.arr as unknown[])[1] as Buffer).toString('utf8')).toBe('hello');
    expect(((decoded.arr as unknown[])[2] as Record<string, Buffer>).inner.toString('utf8')).toBe(
      '日本語',
    );
  });

  it('rejects malformed integers, truncated strings, excessive nesting, and prototype keys', () => {
    expect(() => decodeBencode(Buffer.alloc(0))).toThrow(/empty/i);
    expect(() => decodeBencode(Buffer.from('i-0e'))).toThrow(/Invalid bencode integer/);
    expect(() => decodeBencode(Buffer.from('i01e'))).toThrow(/Invalid bencode integer/);
    expect(() => decodeBencode(Buffer.from('i999999999999999999999999e'))).toThrow(/safe range/);
    expect(() => decodeBencode(Buffer.from('i123'))).toThrow(/Unterminated/);
    expect(() => decodeBencode(Buffer.from('10:abc'))).toThrow(/exceeds buffer bounds/);
    expect(() => decodeBencode(Buffer.from('01:a'))).toThrow(/Invalid bencode byte string length/);
    expect(() => decodeBencode(Buffer.from('l1:a'))).toThrow(/Unterminated bencode list/);
    expect(() => decodeBencode(Buffer.from('d1:a1:b'))).toThrow(/Unterminated bencode dictionary/);
    expect(() => decodeBencode(Buffer.from('x'))).toThrow(/Unexpected bencode token/);

    // Nesting depth > 64 throws rather than blowing the JS call stack.
    const deep = Buffer.from(`${'l'.repeat(70)}${'e'.repeat(70)}`);
    expect(() => decodeBencode(deep)).toThrow(/depth exceeded/i);

    // Prototype pollution keys are silently dropped and dict has null prototype.
    const polluted = encodeBencode({
      __proto__: 'evil',
      constructor: 'evil',
      prototype: 'evil',
      safe: 'ok',
    });
    const dict = decodeBencode(polluted) as Record<string, Buffer>;
    expect(Object.getPrototypeOf(dict)).toBeNull();
    expect(Object.keys(dict)).toEqual(['safe']);
    expect(dict.safe.toString('utf8')).toBe('ok');
  });

  it('decodes single-file and multi-file .torrent buffers with exact SHA-1 infohash and deduped trackers', () => {
    const infoDict = {
      name: 'Show Name',
      'name.utf-8': 'Show Name 日本語',
      files: [
        { length: 1024, path: ['Season 1', 'Ep 01.mkv'] },
        { length: 2048, 'path.utf-8': ['Season 1', 'Ep 02 日本語.mkv'] },
      ],
    };
    const infoBytes = encodeBencode(infoDict);
    const expectedHash = crypto.createHash('sha1').update(infoBytes).digest('hex');

    const torrentBuf = encodeBencode({
      announce: 'https://tracker.a/announce',
      'announce-list': [
        ['https://tracker.a/announce', 'https://tracker.b/announce'],
        ['https://tracker.c/announce'],
      ],
      info: infoDict,
    });

    const decoded = decodeTorrentBuffer(torrentBuf);
    expect(decoded.infoHash).toBe(expectedHash);
    expect(decoded.name).toBe('Show Name 日本語');
    expect(decoded.files).toEqual([
      { index: 0, path: 'Season 1/Ep 01.mkv', length: 1024 },
      { index: 1, path: 'Season 1/Ep 02 日本語.mkv', length: 2048 },
    ]);
    expect(decoded.trackers).toEqual([
      'https://tracker.a/announce',
      'https://tracker.b/announce',
      'https://tracker.c/announce',
    ]);
    expect(decoded.magnet).toContain(`xt=urn:btih:${expectedHash}`);

    // Missing info dict or non-dict root fails clearly.
    expect(() => decodeTorrentBuffer(encodeBencode({ announce: 'x' }))).toThrow(/info/);
    expect(() => decodeTorrentBuffer(encodeBencode([1, 2, 3]))).toThrow(/dictionary/);
  });

  it('converts base32 btih hashes and round-trips magnet URIs', () => {
    // 20 bytes of 0xab -> base32 is 32 chars of V2...
    const hex = 'ab'.repeat(20);
    // RFC 4648 base32 encoding of 20 * 0xab:
    // 0xab = 10101011 repeated -> 5-bit groups: 10101(V), 01110(O), 10101(V), 11010(2), 10111(X), 01010(K), 11101(5), 01011(L) x4
    const b32 = 'VOV2XK5L'.repeat(4);
    expect(base32ToHex(b32)).toBe(hex);
    expect(normalizeInfoHash(b32.toLowerCase())).toBe(hex);
    expect(normalizeInfoHash(hex.toUpperCase())).toBe(hex);
    expect(normalizeInfoHash('not-a-hash')).toBeNull();

    const magnet = buildMagnetUri(b32, 'Demo Show', [
      'udp://t1.example:80',
      'udp://t1.example:80',
      'udp://t2.example:80',
    ]);
    const parsed = parseMagnetUri(magnet);
    expect(parsed.infoHash).toBe(hex);
    expect(parsed.name).toBe('Demo Show');
    expect(parsed.trackers).toEqual(['udp://t1.example:80', 'udp://t2.example:80']);

    expect(() => parseMagnetUri('https://example.com')).toThrow(/magnet:\?/);
    expect(() => parseMagnetUri('magnet:?dn=no-hash')).toThrow(/btih/);
  });
});
