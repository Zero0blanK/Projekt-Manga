import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CatalogEntry } from '@/lib/extensions-store';
import { actions } from '@/lib/app-store';
import {
  clearTrustedUnsignedAuthors,
  WARN_UNSIGNED_REPOSITORIES,
} from '@/hooks/use-unsigned-install-confirm';

// The import dialog's Install button for a backup source that isn't installed here.

const mocks = vi.hoisted(() => ({
  install: vi.fn(),
  change: vi.fn(),
  entries: [] as CatalogEntry[],
  engineList: [] as unknown[],
}));

vi.mock('@/lib/extensions-store', () => ({
  useSourceCatalog: () => ({
    entries: mocks.entries,
    repositories: [
      {
        id: 'repo-z',
        name: 'Projekt Manga sources',
        url: 'https://raw.githubusercontent.com/Zero0blanK/sources/main/index.json',
      },
    ],
  }),
  extensionActions: { install: mocks.install },
}));
vi.mock('@/lib/engine-extensions', () => ({
  engineAuthor: (repo: string | null) => {
    if (!repo) return null;
    if (repo.includes('other-owner')) return '@other-owner';
    return '@example-owner';
  },
  useSuwayomiExtensions: () => ({ enabled: true, list: { data: mocks.engineList } }),
  useEngineExtensionActions: () => ({ change: mocks.change, busy: new Set() }),
}));
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));

const { InstallMissingSource } = await import('@/components/settings/install-missing-source');

const entry = (name: string, lang: string): CatalogEntry => ({
  repositoryId: 'repo-z',
  repositoryName: 'Projekt Manga sources',
  entry: {
    source_key: name.toLowerCase(),
    name,
    lang,
    version: '1.0.0',
    base_url: 'https://example.com',
    entry_url: 'https://example.com/source.js',
    allowed_hosts: ['example.com'],
    isNSFW: false,
  },
  installedId: null,
  installedVersion: null,
  conflictsWithInstalled: false,
  updateAvailable: false,
  orphaned: false,
  repoOffline: false,
  obsolete: false,
  unverified: false,
});

beforeEach(() => {
  vi.clearAllMocks();
  act(() => {
    actions.setSetting(WARN_UNSIGNED_REPOSITORIES, true);
    clearTrustedUnsignedAuthors();
  });
  mocks.entries = [entry('Gamma', 'en')];
  mocks.engineList = [
    {
      pkg_name: 'ext.all.delta',
      name: 'Delta',
      lang: 'all',
      version: '1.4.0',
      icon_url: null,
      is_nsfw: false,
      installed: false,
      has_update: false,
      obsolete: false,
      repo: 'https://github.com/example-owner/extensions/raw/repo/index.pb',
    },
    {
      pkg_name: 'ext.en.epsilon',
      name: 'Epsilon',
      lang: 'en',
      version: '1.0.0',
      icon_url: null,
      is_nsfw: false,
      installed: false,
      has_update: false,
      obsolete: false,
      repo: 'https://github.com/example-owner/extensions/raw/repo/index.pb',
    },
    {
      pkg_name: 'ext.en.other',
      name: 'OtherSource',
      lang: 'en',
      version: '1.0.0',
      icon_url: null,
      is_nsfw: false,
      installed: false,
      has_update: false,
      obsolete: false,
      repo: 'https://github.com/other-owner/extensions/raw/repo/index.pb',
    },
    {
      pkg_name: 'ext.all.multibox',
      name: 'MultiBox',
      lang: 'all',
      version: '1.2.0',
      icon_url: null,
      is_nsfw: false,
      installed: false,
      has_update: false,
      obsolete: false,
      repo: 'https://github.com/example-owner/extensions/raw/repo/index.pb',
      sources: [{ id: 'suwayomi-99', name: 'SubSite', lang: 'en', is_nsfw: false }],
    },
  ];
});
afterEach(() => {
  cleanup();
  act(() => {
    actions.setSetting(WARN_UNSIGNED_REPOSITORIES, true);
    clearTrustedUnsignedAuthors();
  });
});

describe('installing a missing source from the import', () => {
  it("installs a repository's source of that name, then matches again", async () => {
    const user = userEvent.setup();
    const onInstalled = vi.fn(async () => undefined);
    mocks.install.mockResolvedValue(undefined);
    render(<InstallMissingSource name="Gamma (EN)" onInstalled={onInstalled} />);

    await user.click(screen.getByRole('button', { name: 'Install Gamma from @Zero0blanK' }));
    await waitFor(() => expect(onInstalled).toHaveBeenCalledTimes(1));
    expect(mocks.install).toHaveBeenCalledWith('repo-z', 'gamma', expect.any(Function));
  });

  it('passes unsigned confirmation to engine installs, prompts the modal, and trusts that author after ticking', async () => {
    const user = userEvent.setup();
    const onInstalled = vi.fn(async () => undefined);
    mocks.change.mockImplementation(async (_ext, _action, confirm?: () => Promise<boolean>) => {
      if (!confirm) return false;
      return confirm();
    });

    const first = render(<InstallMissingSource name="Delta" onInstalled={onInstalled} />);
    expect(screen.getByRole('button')).toHaveTextContent('Install from @example-owner');
    await user.click(screen.getByRole('button'));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Install or update Delta from @example-owner (unsigned)?');
    await user.click(screen.getByRole('checkbox', { name: "Don't ask again for @example-owner" }));
    await user.click(screen.getByRole('button', { name: 'Install anyway' }));

    await waitFor(() => expect(onInstalled).toHaveBeenCalledTimes(1));
    expect(mocks.change).toHaveBeenCalledWith(
      expect.objectContaining({ pkg_name: 'ext.all.delta' }),
      'install',
      expect.any(Function),
    );
    first.unmount();

    // A second source from the same trusted author installs without prompting again.
    const second = render(<InstallMissingSource name="Epsilon" onInstalled={onInstalled} />);
    await user.click(screen.getByRole('button', { name: 'Install Epsilon from @example-owner' }));
    await waitFor(() => expect(onInstalled).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    second.unmount();

    // A different unsigned author still prompts.
    render(<InstallMissingSource name="OtherSource" onInstalled={onInstalled} />);
    await user.click(screen.getByRole('button', { name: 'Install OtherSource from @other-owner' }));
    const otherDialog = await screen.findByRole('alertdialog');
    expect(otherDialog).toHaveTextContent(
      'Install or update OtherSource from @other-owner (unsigned)?',
    );
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onInstalled).toHaveBeenCalledTimes(2);
  });

  it('matches sub-sources inside multi-source engine extensions', async () => {
    const user = userEvent.setup();
    const onInstalled = vi.fn(async () => undefined);
    mocks.change.mockResolvedValue(true);
    render(<InstallMissingSource name="SubSite (EN)" onInstalled={onInstalled} />);

    await user.click(screen.getByRole('button', { name: 'Install MultiBox from @example-owner' }));
    await waitFor(() => expect(onInstalled).toHaveBeenCalledTimes(1));
    expect(mocks.change).toHaveBeenCalledWith(
      expect.objectContaining({ pkg_name: 'ext.all.multibox' }),
      'install',
      expect.any(Function),
    );
  });

  it('does not refresh installed sources when an engine install fails or is cancelled', async () => {
    const user = userEvent.setup();
    const onInstalled = vi.fn(async () => undefined);
    mocks.change.mockResolvedValue(false);
    render(<InstallMissingSource name="Delta" onInstalled={onInstalled} />);

    await user.click(screen.getByRole('button'));
    await waitFor(() => expect(mocks.change).toHaveBeenCalledTimes(1));
    expect(onInstalled).not.toHaveBeenCalled();
  });

  it('offers nothing when no source of that name can be installed', () => {
    const { container } = render(
      <InstallMissingSource name="Nowhere" onInstalled={vi.fn(async () => undefined)} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
