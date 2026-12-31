import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GroupedSourceDropdown } from '@/components/settings/grouped-source-picker';
import {
  formatSourceLangCode,
  groupSourcesByName,
  summarizeSelectedSources,
} from '@/lib/source-groups';
import { SourceOrderList } from '@/components/settings/source-order-list';

afterEach(cleanup);

const SOURCES = [
  { id: 'alpha-en', name: 'AlphaSite', lang: 'en' },
  { id: 'lunar-es', name: 'Lunar Manga', lang: 'es' },
  { id: 'lunar-ja', name: 'Lunar Manga', lang: 'ja' },
  { id: 'lunar-en', name: 'Lunar Manga', lang: 'en' },
  { id: 'beta-en', name: 'Beta Scans', lang: 'en' },
];

describe('grouped multi-language source picker helpers', () => {
  it('groups multi-language editions under one source and places English first', () => {
    const groups = groupSourcesByName(SOURCES);
    expect(groups.map((g) => g.name)).toEqual(['AlphaSite', 'Lunar Manga', 'Beta Scans']);
    expect(groups[1].editions.map((e) => e.lang)).toEqual(['en', 'ja', 'es']);
    expect(formatSourceLangCode('en')).toBe('EN');
    expect(formatSourceLangCode('jp')).toBe('JA');
    expect(formatSourceLangCode('all')).toBe('ALL');
  });

  it('summarizes empty, single, same-group multi-lang, and cross-group selections', () => {
    expect(summarizeSelectedSources([], SOURCES)).toBe('No match');
    expect(summarizeSelectedSources(['lunar-en'], SOURCES)).toBe('Lunar Manga (en)');
    expect(summarizeSelectedSources(['lunar-en', 'lunar-ja'], SOURCES)).toBe(
      'Lunar Manga (EN, JA)',
    );
    expect(summarizeSelectedSources(['lunar-en', 'lunar-ja', 'lunar-es'], SOURCES)).toBe(
      'Lunar Manga (3 langs)',
    );
    expect(summarizeSelectedSources(['lunar-en', 'alpha-en'], SOURCES)).toBe('2 sources');
  });
});

describe('GroupedSourceDropdown', () => {
  it('declutters multi-language sources into one hover submenu and supports multi-selecting languages', async () => {
    const user = userEvent.setup();
    let latest: string[] = [];

    function Harness() {
      const [value, setValue] = useState<string[]>([]);
      latest = value;
      return (
        <GroupedSourceDropdown
          label="Installed source for Test"
          sources={SOURCES}
          value={value}
          onChange={setValue}
        />
      );
    }

    render(<Harness />);

    await user.click(screen.getByRole('button', { name: /Installed source for Test: No match/i }));

    // Multi-language source collapses into one parent submenu item rather than three flat rows.
    const lunarTrigger = await screen.findByRole('menuitem', { name: /Lunar Manga/i });
    expect(screen.getAllByText('Lunar Manga')).toHaveLength(1);
    expect(within(lunarTrigger).getByText('3')).toBeVisible();

    // Hovering the parent item reveals the language sub-container.
    await user.hover(lunarTrigger);
    const enItem = await screen.findByRole('menuitemcheckbox', { name: /EN\s*English/i });
    const jaItem = screen.getByRole('menuitemcheckbox', { name: /JA\s*Japanese/i });

    // Multi-select English and Japanese without closing the submenu.
    // (Use fireEvent.click after hover because jsdom reports zero-sized rects for Radix's
    // pointer-grace triangle when userEvent moves the synthetic pointer from trigger to submenu.)
    fireEvent.click(enItem);
    expect(latest).toEqual(['lunar-en']);
    expect(jaItem).toBeVisible();

    fireEvent.click(jaItem);
    expect(latest).toEqual(['lunar-en', 'lunar-ja']);

    // Select all remaining languages via quick action, then clear.
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(latest).toEqual(['lunar-en', 'lunar-ja', 'lunar-es']);

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(latest).toEqual([]);
  });
});

describe('SourceOrderList multi-language grouping', () => {
  it('collapses multi-language sources into one hover row and lets multiple languages be selected', async () => {
    const user = userEvent.setup();
    let latest: string[] = [];

    function Harness() {
      const [value, setValue] = useState<string[]>([]);
      latest = value;
      return (
        <SourceOrderList
          sources={SOURCES}
          value={value}
          onChange={setValue}
          label="Default search order"
        />
      );
    }

    render(<Harness />);

    // Single-language sources stay one-click Add buttons.
    expect(screen.getByRole('button', { name: 'Add AlphaSite' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Add Beta Scans' })).toBeVisible();

    // Multi-language source collapses into one row with a language count badge.
    const lunarRow = screen.getByRole('button', {
      name: 'Lunar Manga languages (0 of 3 selected)',
    });
    expect(lunarRow).toBeVisible();

    // Hovering opens the floating language container.
    fireEvent.mouseEnter(lunarRow);
    const enCheckbox = await screen.findByRole('checkbox', { name: 'Lunar Manga (English)' });
    const jaCheckbox = screen.getByRole('checkbox', { name: 'Lunar Manga (Japanese)' });

    // Multi-select English and Japanese without closing the container.
    await user.click(enCheckbox);
    await user.click(jaCheckbox);
    expect(latest).toEqual(['lunar-en', 'lunar-ja']);
    expect(enCheckbox).toHaveAttribute('aria-checked', 'true');
    expect(jaCheckbox).toHaveAttribute('aria-checked', 'true');

    // Badge updates to show 2/3 selected and both appear in the ordered list above.
    expect(
      screen.getByRole('button', { name: 'Lunar Manga languages (2 of 3 selected)' }),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Move Lunar Manga, number 1' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Move Lunar Manga, number 2' })).toBeVisible();
  });
});
