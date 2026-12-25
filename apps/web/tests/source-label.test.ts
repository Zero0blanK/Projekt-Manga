import { describe, expect, it } from 'vitest';
import { formatSourceLabel, isOpaqueSourceId } from '../src/lib/source-label';

describe('formatSourceLabel', () => {
  const installed = [
    { id: 'aniyomi-2081771513481539599', name: 'AnimePahe' },
    { id: 'suwayomi-123456789', name: 'MangaDex' },
    { id: 'flamecomics', name: 'Flame Comics' },
  ];

  it('returns the installed source name when present', () => {
    expect(formatSourceLabel('aniyomi-2081771513481539599', installed)).toBe('AnimePahe');
    expect(formatSourceLabel('suwayomi-123456789', installed)).toBe('MangaDex');
    expect(formatSourceLabel('flamecomics', installed)).toBe('Flame Comics');
  });

  it('replaces opaque uninstalled Aniyomi and Mihon numeric IDs with clear labels', () => {
    expect(formatSourceLabel('aniyomi-2081771513481539599', [])).toBe('Aniyomi (not installed)');
    expect(formatSourceLabel('aniyomi--42', [])).toBe('Aniyomi (not installed)');
    expect(formatSourceLabel('suwayomi-9876543210', [])).toBe('Mihon (not installed)');
  });

  it('avoids flashing opaque IDs while sources are still loading', () => {
    expect(formatSourceLabel('aniyomi-2081771513481539599', [], { loading: true })).toBe(
      'Aniyomi source',
    );
    expect(formatSourceLabel('suwayomi-9876543210', [], { loading: true })).toBe('Mihon source');
  });

  it('formats unmatched backup import sources cleanly', () => {
    expect(formatSourceLabel('imported:MangaSee', [])).toBe('MangaSee');
    expect(formatSourceLabel('imported:MangaSee', [], { backupSuffix: true })).toBe(
      'MangaSee (from a Tachiyomi/Mihon backup)',
    );
  });

  it('keeps human-readable extension slugs as-is when uninstalled', () => {
    expect(formatSourceLabel('mangageko', [])).toBe('mangageko');
    expect(isOpaqueSourceId('mangageko')).toBe(false);
    expect(isOpaqueSourceId('aniyomi-2081771513481539599')).toBe(true);
    expect(isOpaqueSourceId('suwayomi-12345')).toBe(true);
  });
});
