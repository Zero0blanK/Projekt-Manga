import { describe, it, expect } from 'vitest';
import { resolveTrustProxy } from '../src/configs/env.js';

describe('resolveTrustProxy', () => {
  it('defaults to loopback, so an unconfigured deployment is the safe one', () => {
    expect(resolveTrustProxy(undefined)).toBe('loopback');
    expect(resolveTrustProxy('')).toBe('loopback');
    expect(resolveTrustProxy('   ')).toBe('loopback');
  });

  it('reads a hop count as a number, which is what Express expects', () => {
    expect(resolveTrustProxy('1')).toBe(1);
    expect(resolveTrustProxy('2')).toBe(2);
    expect(resolveTrustProxy('0')).toBe(0);
  });

  it('supports turning it off entirely, and passes named settings through', () => {
    expect(resolveTrustProxy('false')).toBe(false);
    expect(resolveTrustProxy('true')).toBe(true);
    // Express parses these itself — an address, a CIDR, or a list.
    expect(resolveTrustProxy('10.0.0.0/8')).toBe('10.0.0.0/8');
    expect(resolveTrustProxy('uniquelocal')).toBe('uniquelocal');
  });
});
