import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodeExternalBackup, readExternalBackupFile } from '@/lib/external-backup/decode';
import { ExternalBackupError } from '@/lib/external-backup/protobuf';

function varint(value: number | bigint): number[] {
  let n = BigInt(value);
  const out: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return out;
}

function tag(field: number, wire: number): number[] {
  return varint((field << 3) | wire);
}

function bytesField(field: number, payload: Uint8Array | number[]): number[] {
  const arr = Array.from(payload);
  return [...tag(field, 2), ...varint(arr.length), ...arr];
}

function strField(field: number, text: string): number[] {
  return bytesField(field, new TextEncoder().encode(text));
}

function floatField(field: number, num: number): number[] {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, num, true);
  return [...tag(field, 5), ...new Uint8Array(buf)];
}

function buildSampleBackupBytes(): Uint8Array {
  const chapter = [
    ...strField(1, '/chapter/1.5'),
    ...strField(2, 'Chapter 1.5'),
    ...strField(3, '  '), // blank scanlator -> null
    ...tag(4, 0),
    ...varint(1), // read = true
    ...tag(5, 0),
    ...varint(1), // bookmark = true
    ...tag(6, 0),
    ...varint(14), // lastPageRead
    ...tag(8, 0),
    ...varint(1_700_000_000_000),
    ...floatField(9, 1.5),
  ];

  // Legacy 32-bit tracking entry (field 3) without 64-bit field 100
  const legacyTracking = [
    ...tag(1, 0),
    ...varint(2), // AniList
    ...tag(3, 0),
    ...varint(30002),
    ...strField(4, 'https://anilist.co/manga/30002'),
    ...strField(5, 'Berserk'),
  ];

  // Pre-1.x history (field 102)
  const history = [...strField(1, '/chapter/1.5'), ...tag(2, 0), ...varint(1_700_000_500_000)];

  const manga = [
    ...tag(1, 0),
    ...varint(2499283573021220255n), // 64-bit source id
    ...strField(2, '/manga/berserk'),
    ...strField(3, 'Berserk'),
    ...strField(5, 'Kentaro Miura'),
    ...strField(7, 'Dark Fantasy'),
    ...tag(8, 0),
    ...varint(1),
    ...bytesField(16, chapter),
    ...bytesField(17, [...varint(0), ...varint(2)]), // packed repeated categories
    ...bytesField(18, legacyTracking),
    ...tag(100, 0),
    ...varint(1), // favorite
    ...bytesField(102, history),
  ];

  const category = [...strField(1, 'Favorites'), ...tag(2, 0), ...varint(0)];
  const source = [...strField(1, 'MangaDex'), ...tag(2, 0), ...varint(2499283573021220255n)];

  return new Uint8Array([
    ...bytesField(1, manga),
    ...bytesField(2, category),
    ...bytesField(101, source),
    // Unknown field skipped cleanly
    ...tag(999, 0),
    ...varint(42),
  ]);
}

describe('external backup protobuf & gzip decoding', () => {
  it('decodes raw and gzipped .tachibk backups preserving 64-bit ids, floats, legacy tracking & history', async () => {
    const raw = buildSampleBackupBytes();
    const decoded = decodeExternalBackup(raw);
    expect(decoded.sources).toEqual([{ id: '2499283573021220255', name: 'MangaDex' }]);
    expect(decoded.categories).toEqual([{ name: 'Favorites', order: 0 }]);
    expect(decoded.manga).toHaveLength(1);
    expect(decoded.manga[0]).toMatchObject({
      source: '2499283573021220255',
      url: '/manga/berserk',
      title: 'Berserk',
      author: 'Kentaro Miura',
      artist: null,
      genres: ['Dark Fantasy'],
      status: 1,
      favorite: true,
      categories: [0, 2],
    });
    expect(decoded.manga[0].chapters[0]).toMatchObject({
      url: '/chapter/1.5',
      name: 'Chapter 1.5',
      scanlator: null,
      read: true,
      bookmark: true,
      lastPageRead: 14,
      chapterNumber: 1.5,
    });
    expect(decoded.manga[0].tracking[0]).toMatchObject({
      syncId: 2,
      mediaId: '30002',
    });
    expect(decoded.manga[0].history[0]).toEqual({
      url: '/chapter/1.5',
      lastRead: 1_700_000_500_000,
    });

    // Gzipped .tachibk file round-trip
    const gz = gzipSync(raw);
    const blob = {
      arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength),
    } as Blob;
    const fromFile = await readExternalBackupFile(blob);
    expect(fromFile).toEqual(decoded);
  });

  it('throws ExternalBackupError on empty buffers, damaged protobuf, and truncated gzip', async () => {
    expect(() => decodeExternalBackup(new Uint8Array())).toThrow(ExternalBackupError);
    // Truncated length-delimited field
    expect(() => decodeExternalBackup(new Uint8Array([0x0a, 0x7f, 0x01]))).toThrow(
      ExternalBackupError,
    );
    // Valid gzip header followed by garbage bytes
    const corruptGz = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff]);
    const corruptBlob = { arrayBuffer: async () => corruptGz.buffer } as Blob;
    await expect(readExternalBackupFile(corruptBlob)).rejects.toThrow(ExternalBackupError);
  });
});
