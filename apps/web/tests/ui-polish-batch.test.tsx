import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { isArchiveDropAllowed } from '@/components/desktop-integration';
import {
  parseDisplayLanguageList,
  sourceLanguageValues,
  toggleDisplayLanguage,
} from '@/lib/source-display-language';
import {
  clearEngineLanguageChoice,
  collapseEngineLanguages,
  toggleEngineLanguageChoice,
} from '@/lib/engine-language-groups';
import { ShortcutsPanel } from '@/components/settings/shortcuts-panel';
import { AboutPanel } from '@/components/settings/about-panel';
import { SimilarTitles } from '@/components/manga-detail/similar-titles';
import type { DisplaySource, Manga } from '@/lib/manga-data';

const mockLibrary: Manga[] = [
  {
    id: 'm1',
    slug: 'manga-1',
    title: 'Manga One',
    source: 'mangadex',
    kind: 'manga',
    authors: [],
    artists: [],
    groups: [],
    status: 'Ongoing',
    rating: null,
    chapters: 10,
    latestChapterNum: 10,
    tags: ['Action'],
    synopsis: '',
    color: '#111',
    accent: '#222',
    thumbnailUrl: null,
    inLibrary: true,
    updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'a1',
    slug: 'anime-1',
    title: 'Anime One',
    source: 'aniyomi-1',
    kind: 'anime',
    authors: [],
    artists: [],
    groups: [],
    status: 'Ongoing',
    rating: null,
    chapters: 12,
    latestChapterNum: 12,
    tags: ['Action'],
    synopsis: '',
    color: '#111',
    accent: '#222',
    thumbnailUrl: null,
    inLibrary: true,
    updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'a2',
    slug: 'anime-2',
    title: 'Anime Two',
    source: 'aniyomi-1',
    kind: 'anime',
    authors: [],
    artists: [],
    groups: [],
    status: 'Completed',
    rating: null,
    chapters: 24,
    latestChapterNum: 24,
    tags: ['Action'],
    synopsis: '',
    color: '#111',
    accent: '#222',
    thumbnailUrl: null,
    inLibrary: true,
    updatedAt: '2026-01-01T00:00:00Z',
  },
];

vi.mock('@/lib/library-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/library-store')>();
  return {
    ...actual,
    useMangaLibrary: () => ({ manga: mockLibrary, loading: false, refresh: vi.fn() }),
  };
});

vi.mock('@projekt-manga/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@projekt-manga/api-client')>();
  return {
    ...actual,
    getHealth: vi.fn(async () => ({ status: 'ok' })),
    getApiBaseUrl: () => 'http://localhost:3001',
  };
});

describe('isArchiveDropAllowed', () => {
  it('allows real file drops on Library and Local Comics only', () => {
    expect(isArchiveDropAllowed('/', ['Files'])).toBe(true);
    expect(isArchiveDropAllowed('/local', ['Files'])).toBe(true);
    expect(isArchiveDropAllowed('/local/sub', ['Files'])).toBe(true);

    expect(isArchiveDropAllowed('/discover', ['Files'])).toBe(false);
    expect(isArchiveDropAllowed('/settings', ['Files'])).toBe(false);
    expect(isArchiveDropAllowed('/manga/123', ['Files'])).toBe(false);
    expect(isArchiveDropAllowed('/watch/123', ['Files'])).toBe(false);
  });

  it('ignores in-page image/link drags even on Library', () => {
    expect(isArchiveDropAllowed('/', ['Files', 'text/html'])).toBe(false);
    expect(isArchiveDropAllowed('/local', ['Files', 'text/uri-list'])).toBe(false);
  });
});

describe('multilingual display language multi-select', () => {
  it('toggles multiple languages and defaults back to all when none selected', () => {
    let value = 'all';
    value = toggleDisplayLanguage(value, 'en');
    expect(value).toBe('en');
    value = toggleDisplayLanguage(value, 'ja');
    expect(value).toBe('en,ja');
    expect(parseDisplayLanguageList(value)).toEqual(['en', 'ja']);
    value = toggleDisplayLanguage(value, 'en');
    expect(value).toBe('ja');
    value = toggleDisplayLanguage(value, 'ja');
    expect(value).toBe('all');
    expect(parseDisplayLanguageList(value)).toEqual([]);

    const multiFilter = [
      {
        label: 'Language',
        value: 'language',
        type: 'multi' as const,
        options: [
          { label: 'English', value: 'en' },
          { label: 'Japanese', value: 'ja' },
        ],
      },
    ];
    expect(sourceLanguageValues(multiFilter, 'en,ja')).toEqual({ language: ['en', 'ja'] });
    expect(sourceLanguageValues(multiFilter, 'all')).toEqual({});
  });

  it('toggles multiple engine language editions and resets to Multilingual when empty', () => {
    const mk = (id: string, lang: string): DisplaySource => ({
      id,
      name: 'MangaDex',
      lang,
      base_url: 'https://mangadex.org',
      isNSFW: false,
      provider: 'suwayomi',
      accent: '#fff',
    });
    const sources = [mk('s:en', 'en'), mk('s:ja', 'ja'), mk('s:fr', 'fr')];

    let choices = toggleEngineLanguageChoice({}, 'mangadex', 's:en');
    choices = toggleEngineLanguageChoice(choices, 'mangadex', 's:ja');
    const folded = collapseEngineLanguages(sources, choices);
    expect(folded.selectedOf.get('s:en')).toEqual(['s:en', 's:ja']);

    choices = clearEngineLanguageChoice(choices, 'mangadex');
    const reset = collapseEngineLanguages(sources, choices, { preferredLanguage: 'fr' });
    expect(reset.selectedOf.get('s:fr')).toEqual([]);
  });
});

describe('ShortcutsPanel, AboutPanel, and SimilarTitles', () => {
  it('omits the redundant Reader shortcuts container', () => {
    render(<ShortcutsPanel />);
    expect(screen.getByRole('heading', { name: 'Mouse and keyboard' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Navigation' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Reader' })).not.toBeInTheDocument();
  });

  it('renders the Support me placeholder on About settings', () => {
    render(<AboutPanel />);
    expect(screen.getByRole('heading', { name: 'Support me' })).toBeInTheDocument();
  });

  it('filters SimilarTitles to anime when viewing an anime', () => {
    render(<SimilarTitles manga={mockLibrary[1]} />);
    expect(screen.getByText('Anime Two')).toBeInTheDocument();
    expect(screen.queryByText('Manga One')).not.toBeInTheDocument();
    expect(screen.queryByText('Anime One')).not.toBeInTheDocument();
  });
});
