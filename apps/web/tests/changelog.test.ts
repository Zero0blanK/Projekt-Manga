import { describe, it, expect } from 'vitest';
import { RELEASES } from '@/lib/changelog';

describe('changelog', () => {
  it('is ordered newest-first, which is what CURRENT_RELEASE assumes', () => {
    const toParts = (v: string) => v.split('.').map(Number);
    for (let i = 0; i < RELEASES.length - 1; i++) {
      const [aMaj, aMin, aPatch] = toParts(RELEASES[i].version);
      const [bMaj, bMin, bPatch] = toParts(RELEASES[i + 1].version);
      const newer =
        aMaj > bMaj || (aMaj === bMaj && (aMin > bMin || (aMin === bMin && aPatch > bPatch)));
      expect(newer, `${RELEASES[i].version} should sort above ${RELEASES[i + 1].version}`).toBe(
        true,
      );
    }
  });

  it('gives every release a date and at least one change', () => {
    for (const release of RELEASES) {
      expect(release.date, `${release.version} has no date`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(release.changes.length, `${release.version} lists no changes`).toBeGreaterThan(0);
    }
  });
});
