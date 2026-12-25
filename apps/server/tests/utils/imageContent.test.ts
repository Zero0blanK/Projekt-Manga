import { describe, expect, it } from 'vitest';
import { detectRasterImageType, matchesImageSignature } from '../../src/utils/imageContent.js';

describe('imageContent magic-byte sniffing', () => {
  const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const validPng = Buffer.from('89504e470d0a1a0a0000000d', 'hex');
  const validGif87 = Buffer.from('GIF87a\x01\x00\x01\x00', 'binary');
  const validGif89 = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary');
  const validWebp = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'binary');
  const validAvif = Buffer.from('\x00\x00\x00\x1cftypavif\x00\x00\x00\x00mif1', 'binary');
  const validAvis = Buffer.from('\x00\x00\x00\x1cftypavis\x00\x00\x00\x00msf1', 'binary');

  it('identifies every supported raster image signature accurately', () => {
    expect(detectRasterImageType(validJpeg)).toBe('image/jpeg');
    expect(detectRasterImageType(validPng)).toBe('image/png');
    expect(detectRasterImageType(validGif87)).toBe('image/gif');
    expect(detectRasterImageType(validGif89)).toBe('image/gif');
    expect(detectRasterImageType(validWebp)).toBe('image/webp');
    expect(detectRasterImageType(validAvif)).toBe('image/avif');
    expect(detectRasterImageType(validAvis)).toBe('image/avif');
  });

  it('rejects empty, truncated, SVG, HTML, and spoofed container buffers', () => {
    expect(detectRasterImageType(Buffer.alloc(0))).toBeNull();
    expect(detectRasterImageType(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(detectRasterImageType(validPng.subarray(0, 7))).toBeNull();
    expect(detectRasterImageType(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary'))).toBeNull();
    expect(
      detectRasterImageType(Buffer.from('\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00', 'binary')),
    ).toBeNull();
    expect(
      detectRasterImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')),
    ).toBeNull();
    expect(detectRasterImageType(Buffer.from('<!doctype html><html></html>'))).toBeNull();
    expect(matchesImageSignature(validPng, 'image/jpeg')).toBe(false);
    expect(matchesImageSignature(validPng, 'image/svg+xml')).toBe(false);
  });
});
