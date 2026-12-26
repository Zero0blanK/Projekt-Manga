import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ServiceUnavailableError } from '../../src/utils/customErrors.js';
import { decryptToken, encryptToken, generateEncryptionKey } from '../../src/utils/tokenCrypto.js';

describe('tokenCrypto AES-256-GCM at-rest encryption', () => {
  const originalKey = process.env.TOKEN_ENCRYPTION_KEY;

  afterEach(() => {
    if (originalKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = originalKey;
  });

  it('encrypts and decrypts arbitrary Unicode and empty strings with base64 and hex keys', () => {
    const b64Key = generateEncryptionKey();
    expect(Buffer.from(b64Key, 'base64')).toHaveLength(32);
    process.env.TOKEN_ENCRYPTION_KEY = b64Key;

    const ct1 = encryptToken('oauth-token-日本語-🔑');
    const ct2 = encryptToken('oauth-token-日本語-🔑');
    // Fresh random 12-byte IV on every call -> ciphertexts differ.
    expect(ct1).not.toBe(ct2);
    expect(decryptToken(ct1)).toBe('oauth-token-日本語-🔑');
    expect(decryptToken(ct2)).toBe('oauth-token-日本語-🔑');

    // Empty string round-trip.
    const emptyCt = encryptToken('');
    expect(decryptToken(emptyCt)).toBe('');

    // 64-character hex encoding of the exact same 32-byte key must decrypt the same token.
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.from(b64Key, 'base64').toString('hex');
    expect(decryptToken(ct1)).toBe('oauth-token-日本語-🔑');
  });

  it('decrypts legacy Rust v1:<b64(nonce||ct||tag)> tokens and rejects truncated ones', () => {
    const keyBytes = crypto.randomBytes(32);
    process.env.TOKEN_ENCRYPTION_KEY = keyBytes.toString('hex');

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', keyBytes, iv);
    const ct = Buffer.concat([cipher.update('rust-migrated-secret', 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const legacy = `v1:${Buffer.concat([iv, ct, tag]).toString('base64')}`;

    expect(decryptToken(legacy)).toBe('rust-migrated-secret');
    expect(() => decryptToken(`v1:${Buffer.alloc(20).toString('base64')}`)).toThrow(
      ServiceUnavailableError,
    );
  });

  it('rejects tampered ciphertext, wrong key, malformed shapes, and missing/invalid keys', () => {
    process.env.TOKEN_ENCRYPTION_KEY = generateEncryptionKey();
    const stored = encryptToken('sensitive');
    const [iv, tag, ct] = stored.split(':');
    const flipped = Buffer.from(ct, 'base64');
    flipped[0] ^= 0xff;
    expect(() => decryptToken(`${iv}:${tag}:${flipped.toString('base64')}`)).toThrow(
      ServiceUnavailableError,
    );

    expect(() => decryptToken('not-colon-separated')).toThrow(ServiceUnavailableError);
    expect(() => decryptToken('::')).toThrow(ServiceUnavailableError);

    // Wrong key -> fails authentication.
    process.env.TOKEN_ENCRYPTION_KEY = generateEncryptionKey();
    expect(() => decryptToken(stored)).toThrow(ServiceUnavailableError);

    // Missing or wrong-length key -> fails closed.
    delete process.env.TOKEN_ENCRYPTION_KEY;
    expect(() => encryptToken('x')).toThrow(ServiceUnavailableError);

    process.env.TOKEN_ENCRYPTION_KEY = 'too-short';
    expect(() => encryptToken('x')).toThrow(ServiceUnavailableError);
  });
});
