import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { selectGlobalSearchSources } from '@/lib/global-search-sources';
import { orderSearchSources } from '@/components/discover/source-search-carousel';
import { GlobalSearchSourcesDialog } from '@/components/discover/global-search-sources-dialog';

afterEach(cleanup);

const SOURCES = [
  { id: 'alpha', name: 'Alpha Scans', lang: 'en' },
  { id: 'beta', name: 'Beta Manga', lang: 'en' },
  { id: 'gamma', name: 'Gamma Comics', lang: 'ja' },
];

describe('global search source selection and ranking', () => {
  it('returns all visible sources by default and filters + ranks when a custom list is chosen', () => {
    expect(selectGlobalSearchSources(SOURCES, [])).toEqual({
      sources: SOURCES,
      isCustom: false,
    });

    const picked = selectGlobalSearchSources(SOURCES, ['gamma', 'alpha', 'missing', 'gamma']);
    expect(picked.isCustom).toBe(true);
    expect(picked.sources.map((s) => s.id)).toEqual(['gamma', 'alpha']);
  });

  it('falls back to all visible sources if every previously selected source was uninstalled', () => {
    const fallback = selectGlobalSearchSources(SOURCES, ['deleted-a', 'deleted-b']);
    expect(fallback).toEqual({ sources: SOURCES, isCustom: false });
  });

  it('preserves user rank order among matching sources when preserveRank is enabled', () => {
    const ranked = [SOURCES[2], SOURCES[0], SOURCES[1]]; // gamma (#1), alpha (#2), beta (#3)
    const outcomes = { gamma: 2, alpha: 20, beta: 0 };

    // Without preserveRank, higher result count wins (alpha before gamma).
    expect(
      orderSearchSources(ranked, outcomes, { resultsFirst: true, hideEmpty: false }).map(
        (s) => s.id,
      ),
    ).toEqual(['alpha', 'gamma', 'beta']);

    // With preserveRank, custom #1 (gamma) stays ahead of #2 (alpha), while empty (beta) drops below.
    expect(
      orderSearchSources(ranked, outcomes, {
        resultsFirst: true,
        hideEmpty: false,
        preserveRank: true,
      }).map((s) => s.id),
    ).toEqual(['gamma', 'alpha', 'beta']);

    // hideEmpty still drops empty sources while preserving rank.
    expect(
      orderSearchSources(ranked, outcomes, {
        resultsFirst: true,
        hideEmpty: true,
        preserveRank: true,
      }).map((s) => s.id),
    ).toEqual(['gamma', 'alpha']);
  });

  it('lets users select specific sources, reorder their rank, add all, and reset to all', async () => {
    const user = userEvent.setup();
    let latest: string[] = [];

    function Harness() {
      const [value, setValue] = useState<string[]>([]);
      latest = value;
      return (
        <GlobalSearchSourcesDialog
          open
          onOpenChange={() => {}}
          kind="manga"
          sources={SOURCES}
          value={value}
          onChange={setValue}
        />
      );
    }

    render(<Harness />);
    expect(screen.getByText('Searching all 3 installed sources')).toBeInTheDocument();

    // Pick only Beta and Gamma.
    await user.click(screen.getByRole('button', { name: 'Add Beta Manga' }));
    await user.click(screen.getByRole('button', { name: 'Add Gamma Comics' }));
    expect(latest).toEqual(['beta', 'gamma']);
    expect(screen.getByText('Searching 2 of 3 sources in ranked order')).toBeInTheDocument();

    // Reorder Gamma above Beta via ArrowUp.
    const gammaRow = screen.getByRole('button', { name: 'Move Gamma Comics, number 2' });
    fireEvent.keyDown(gammaRow, { key: 'ArrowUp' });
    expect(latest).toEqual(['gamma', 'beta']);

    // Add all remaining sources while keeping existing rank first.
    await user.click(screen.getByRole('button', { name: 'Add all (3)' }));
    expect(latest).toEqual(['gamma', 'beta', 'alpha']);

    // Reset back to searching all sources without custom filter.
    await user.click(screen.getByRole('button', { name: 'Reset to all' }));
    expect(latest).toEqual([]);
  });
});
