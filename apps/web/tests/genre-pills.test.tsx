import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { MangaFilter } from '@projekt-manga/types';
import { genreFilterValues } from '@/lib/filter-values';
import type { Manga } from '@/lib/manga-data';
import {
  GenrePills,
  MangaSourceBadges,
  discoverSearchHref,
  genreHref,
  sourceBrowseHref,
} from '@/components/manga-detail/manga-info';

vi.mock('@/lib/library-store', () => ({
  useSources: () => ({
    sources: [{ id: 'asura', name: 'Asura Scans' }],
    loading: false,
  }),
}));

afterEach(cleanup);

const filters: MangaFilter[] = [
  {
    label: 'Order by',
    value: 'sortBy',
    type: 'select',
    options: [{ label: 'Action', value: 'weird-sort' }],
  },
  {
    label: 'Genres',
    value: 'genre',
    type: 'tri-state',
    options: [
      { label: 'Action', value: '391b0423' },
      { label: 'Slice of Life', value: 'slice' },
    ],
  },
];

describe('genre pills', () => {
  it("selects the genre in the source's own genre filter", () => {
    expect(genreFilterValues(filters, 'action')).toEqual({ genre: { include: ['391b0423'] } });
    expect(genreFilterValues(filters, 'Slice-of-life')).toEqual({
      genre: { include: ['slice'] },
    });
  });

  it('uses the shape each kind of field takes, and never a sort that shares the name', () => {
    const multi: MangaFilter[] = [
      { label: 'Tags', value: 'tags', type: 'multi', options: [{ label: 'Murim', value: 'm' }] },
    ];
    expect(genreFilterValues(multi, 'Murim')).toEqual({ tags: ['m'] });
    expect(genreFilterValues([filters[0]], 'Action')).toBeNull();
    expect(genreFilterValues(filters, 'Reincarnation')).toBeNull();
  });

  it("links each pill to its source's titles in that genre", () => {
    render(<GenrePills tags={['Action', 'Slice of Life']} source="asura" />);
    expect(screen.getByRole('link', { name: 'Slice of Life' }).getAttribute('href')).toBe(
      genreHref('asura', 'Slice of Life'),
    );
    expect(genreHref('asura', 'Slice of Life')).toBe(
      '/discover/popular?source=asura&genre=Slice+of+Life',
    );
  });
});

describe('preview links to Discover', () => {
  const baseManga = {
    id: 'm1',
    slug: 'solo-leveling',
    title: 'Solo Leveling',
    source: 'asura',
    kind: 'manga',
    accent: '#3b82f6',
  } as Manga;

  it('links From {source} to the source browse page', () => {
    render(<MangaSourceBadges manga={baseManga} />);
    const link = screen.getByRole('link', { name: /From\s*Asura Scans/i });
    expect(link.getAttribute('href')).toBe(sourceBrowseHref('asura', 'manga'));
    expect(sourceBrowseHref('asura', 'manga')).toBe('/discover/popular?source=asura&kind=manga');
  });

  it('keeps non-browsable local/imported source badges plain text', () => {
    render(<MangaSourceBadges manga={{ ...baseManga, source: 'imported:OldSource' }} />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('OldSource')).toBeTruthy();
  });

  it('builds Discover cross-source search URLs for titles', () => {
    expect(discoverSearchHref('  Solo Leveling  ', 'manga')).toBe(
      '/discover?q=Solo+Leveling&kind=manga',
    );
    expect(discoverSearchHref('Frieren', 'anime')).toBe('/discover?q=Frieren&kind=anime');
  });
});
