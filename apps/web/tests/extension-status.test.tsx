import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  buildExtensionStatusBadges,
  compareExtensionVersions,
  formatExtensionVersion,
  isNewerExtensionVersion,
  matchesExtensionStatusFilter,
  resolveExtensionStatus,
  unsignedBatchAuthorKey,
} from '@/lib/extension-status';
import { ExtensionRemoveDialog } from '@/components/discover/extension-remove-dialog';
import { ExtensionDetailsDialog } from '@/components/discover/extension-details-dialog';

describe('extension status helpers', () => {
  it('compares extension versions numerically and formats update deltas', () => {
    expect(compareExtensionVersions('1.4.10', '1.4.2')).toBeGreaterThan(0);
    expect(compareExtensionVersions('v1.4.0', '1.4')).toBe(0);
    expect(isNewerExtensionVersion('1.4.2', '1.4.10')).toBe(true);
    expect(isNewerExtensionVersion('1.4.10', '1.4.2')).toBe(false);

    expect(formatExtensionVersion('1.4.2', '1.4.10', true)).toBe('1.4.2 → 1.4.10');
    expect(formatExtensionVersion('v1.4.2', 'v1.4.2', false)).toBe('1.4.2');
    expect(formatExtensionVersion(null, '2.0.0', false)).toBe('2.0.0');
  });

  it('builds Orphaned, Obsolete, Repo offline, and capability badges without health or unverified badges', () => {
    const orphaned = buildExtensionStatusBadges({
      status: 'orphaned',
      sourceCount: 3,
    });
    expect(orphaned.map((b) => b.label)).toEqual(['Orphaned', '3 sources']);

    const offline = buildExtensionStatusBadges({
      status: 'installed',
      repoOffline: true,
    });
    expect(offline.map((b) => b.label)).toEqual(['Repo offline']);

    const available = buildExtensionStatusBadges({
      status: 'available',
    });
    expect(available).toEqual([]);
  });

  it('filters by lifecycle status accurately', () => {
    const orphaned = { status: 'orphaned' as const, installed: true };
    const outdated = { status: 'update' as const, installed: true };
    const available = { status: 'available' as const, installed: false };

    expect(matchesExtensionStatusFilter(orphaned, 'attention')).toBe(true);
    expect(matchesExtensionStatusFilter(outdated, 'attention')).toBe(false);
    expect(matchesExtensionStatusFilter(outdated, 'update')).toBe(true);
    expect(matchesExtensionStatusFilter(available, 'available')).toBe(true);
    expect(resolveExtensionStatus({ installed: true, hasUpdate: false, orphaned: true })).toBe(
      'orphaned',
    );
  });

  it('groups batch unsigned consent by author/publisher so different authors prompt separately', () => {
    const a1 = unsignedBatchAuthorKey('@publisher-a', 'https://a.example/index.json');
    const a2 = unsignedBatchAuthorKey('@publisher-a', 'https://a.example/index.json');
    const b1 = unsignedBatchAuthorKey('@publisher-b', 'https://b.example/index.json');
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b1);
  });
});

describe('ExtensionRemoveDialog & ExtensionDetailsDialog', () => {
  it('warns about affected library titles and offers migration before removal', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(
      <ExtensionRemoveDialog
        target={{
          name: 'Sample Extension',
          kind: 'manga',
          affectedTitles: ['Title One', 'Title Two'],
          onConfirm,
        }}
        onClose={onClose}
      />,
    );

    expect(screen.getByText('Remove Sample Extension?')).toBeInTheDocument();
    expect(screen.getByText('2 titles')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Migrate titles first/i })).toHaveAttribute(
      'href',
      '/migrate',
    );
    fireEvent.click(screen.getByRole('button', { name: /Remove anyway/i }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('displays orphaned guidance, bundled sources, and actions in details modal', () => {
    const onRemove = vi.fn();
    render(
      <ExtensionDetailsDialog
        details={{
          kind: 'anime',
          name: 'Orphaned Pack',
          packageId: 'ext.sample.pack',
          lang: 'all',
          nsfw: false,
          status: 'orphaned',
          installed: true,
          hasUpdate: false,
          installedVersion: '1.2.0',
          availableVersion: null,
          repositoryLabel: '@author-one',
          sources: [
            {
              id: 'aniyomi-1',
              name: 'Source Alpha',
              lang: 'en',
              base_url: 'https://alpha.example',
            },
          ],
          badges: [{ label: 'Orphaned', tone: 'destructive' }],
          affectedTitles: ['Anime Show'],
          onRemove,
        }}
        onClose={() => {}}
      />,
    );

    expect(screen.getByText('Orphaned Pack')).toBeInTheDocument();
    expect(screen.getByText('ext.sample.pack')).toBeInTheDocument();
    expect(screen.getByText('Source Alpha')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Migrate 1 title/i })).toHaveAttribute(
      'href',
      '/migrate?kind=anime',
    );
    fireEvent.click(screen.getByRole('button', { name: /^Remove$/i }));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });
});
