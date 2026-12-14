import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceOptionsDialog } from '@/components/discover/source-options-dialog';
import {
  normalizeSourceLanguage,
  repairSourceName,
  sourceLanguageEditions,
  sourceLanguageGroup,
} from '@/lib/source-language';
import type { CatalogEntry } from '@/lib/extensions-store';

const mocks = vi.hoisted(() => ({ install: vi.fn(), toast: vi.fn() }));
vi.mock('@/lib/extensions-store', () => ({ extensionActions: { install: mocks.install } }));
vi.mock('@/hooks/use-toast', () => ({ toast: mocks.toast }));
vi.mock('@/lib/library-store', () => ({
  useSourceCapabilities: () => ({ capabilities: { latest: true, languageFilter: false } }),
  useSourceFilters: () => ({ filters: [] }),
}));
vi.mock('@/lib/source-display-language', () => ({
  useSourceDisplayLanguage: () => ['all', vi.fn()],
  sourceLanguageFilter: () => null,
  parseDisplayLanguageList: () => [],
}));
function edition(key: string, lang: string, repositoryId = 'repo'): CatalogEntry {
  return {
    repositoryId,
    repositoryName: repositoryId,
    installedId: key === 'mangadex' ? 'installed' : null,
    conflictsWithInstalled: false,
    updateAvailable: false,
    entry: {
      source_key: key,
      family_key: 'mangadex',
      name: `MangaDex — ${lang}`,
      lang,
      version: '1.0.0',
      entry_url: 'https://example.com/source.js',
      base_url: 'https://example.com',
      allowed_hosts: ['example.com'],
      isNSFW: false,
    },
  };
}
const entries = [edition('mangadex', 'en'), edition('mangadex-ja', 'ja')];
function options(props: Partial<ComponentProps<typeof SourceOptionsDialog>> = {}) {
  render(
    <SourceOptionsDialog
      source={{ id: 'mangadex', name: 'MangaDex', lang: 'en', isNSFW: false, accent: '#123456' }}
      editionEntries={entries}
      pinned={false}
      privateReading={false}
      onTogglePin={vi.fn()}
      onToggleIncognito={vi.fn()}
      onToggleEdition={vi.fn()}
      onResetEditions={vi.fn()}
      canMoveUp={false}
      canMoveDown={false}
      onMovePin={vi.fn()}
      onClose={vi.fn()}
      {...props}
    />,
  );
}
const installJapanese = () =>
  fireEvent.click(screen.getByRole('button', { name: 'Install Japanese' }));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.install.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe('source language editions', () => {
  it('normalizes language aliases and repairs known corrupt source names', () => {
    expect(normalizeSourceLanguage('jp')).toBe('ja');
    expect(sourceLanguageGroup('en_US')).toBe('en');
    expect(repairSourceName('MangaDex â€” EspaÃ±ol')).toBe('MangaDex — Español');
  });
  it('keeps language families inside their repository', () => {
    const other = edition('mangadex-fr', 'fr', 'other');
    expect(sourceLanguageEditions('mangadex', 'repo', [...entries, other])).toEqual(entries);
  });
  it('installs another language from the options', async () => {
    let finish!: () => void;
    mocks.install.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    options();
    installJapanese();
    expect(mocks.install).toHaveBeenCalledExactlyOnceWith(
      'repo',
      'mangadex-ja',
      expect.any(Function),
    );
    expect(screen.getByRole('button', { name: 'Installing Japanese' })).toBeDisabled();
    await act(async () => finish());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Install Japanese' })).toBeEnabled(),
    );
    expect(mocks.toast).toHaveBeenCalledWith({ description: 'MangaDex — ja installed.' });
  });
  it('switches the languages of a multilingual extension on and off', () => {
    const onToggleEdition = vi.fn();
    const onResetEditions = vi.fn();
    const member = (id: string, lang: string) => ({
      id,
      name: 'MangaDex',
      lang,
      isNSFW: false,
      accent: '#123456',
    });
    options({
      languageEditions: [member('mangadex', 'en'), member('two', 'ja')],
      selectedEditions: ['two'],
      onToggleEdition,
      onResetEditions,
    });
    expect(screen.getByRole('checkbox', { name: 'Japanese' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'English' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: 'English' }));
    expect(onToggleEdition).toHaveBeenCalledExactlyOnceWith('mangadex');
    fireEvent.click(screen.getByRole('button', { name: 'Show all languages' }));
    expect(onResetEditions).toHaveBeenCalledOnce();
  });
  it('reports install failures and allows a retry', async () => {
    mocks.install.mockRejectedValueOnce(new Error('Repository unavailable'));
    options();
    installJapanese();
    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith({
        variant: 'destructive',
        description: "Couldn't install Japanese.",
        copyText: "Couldn't install Japanese. Repository unavailable",
      }),
    );
    installJapanese();
    expect(mocks.install).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith({ description: 'MangaDex — ja installed.' }),
    );
  });
  it('does not offer an already installed edition again', () => {
    options({ editionEntries: [entries[0], { ...entries[1], installedId: 'ja-installed' }] });
    expect(screen.queryByRole('button', { name: /Install/ })).toBeNull();
    expect(screen.getByText('Installed')).toBeInTheDocument();
  });
});
