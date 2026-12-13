import { describe, expect, it } from 'vitest';
import { CONTENT_KIND_VALUES } from '@projekt-manga/types';
import {
  KIND_META,
  kindOf,
  newUnitsLabel,
  unitCounts,
  metaOf,
  sourceKindOf,
  titleHref,
  toContentKind,
} from '@/lib/content-kinds';

describe('content kinds', () => {
  it("opens a library title on its own kind's page", () => {
    expect(titleHref({ id: 'a 1', kind: 'anime' })).toBe('/anime/a%201');
    expect(titleHref({ id: 'm1', kind: 'manga' })).toBe('/manga/m1');
    // Rows from before kinds existed are manga.
    expect(titleHref({ id: 'old' })).toBe('/manga/old');
  });

  it('has metadata for every kind', () => {
    expect(Object.keys(KIND_META).sort()).toEqual([...CONTENT_KIND_VALUES].sort());
  });

  it('treats titles and sources without a kind as manga', () => {
    expect(kindOf({})).toBe('manga');
    expect(kindOf({ kind: null })).toBe('manga');
    expect(kindOf({ kind: 'anime' })).toBe('anime');
    expect(metaOf({}).unit).toBe('Chapter');
    expect(metaOf({ kind: 'anime' }).unit).toBe('Episode');
  });

  it('reads unknown kinds from untrusted data as manga', () => {
    expect(toContentKind('anime')).toBe('anime');
    expect(toContentKind('novel')).toBe('manga');
    expect(toContentKind(undefined)).toBe('manga');
    expect(toContentKind(3)).toBe('manga');
  });

  it("decides a source's kind, anime engine sources included", () => {
    expect(sourceKindOf({})).toBe('manga');
    expect(sourceKindOf({ kind: 'anime' })).toBe('anime');
    expect(sourceKindOf({ provider: 'anime-engine' })).toBe('anime');
    expect(sourceKindOf({ provider: 'suwayomi', kind: 'manga' })).toBe('manga');
  });

  it('opens a chapter in the reader at the page it was left on', () => {
    const open = KIND_META.manga.openUnit;
    expect(open('m1', { id: 'c 1', number: 4, read: false, lastPage: 7 })).toBe(
      '/reader/m1?ch=4&page=7&chapterId=c%201',
    );
    // A finished or unstarted chapter opens at its start.
    expect(open('m1', { id: 'c1', number: 4, read: true, lastPage: 7 })).toBe(
      '/reader/m1?ch=4&chapterId=c1',
    );
    expect(open('m1', { id: 'c1', number: 4 })).toBe('/reader/m1?ch=4&chapterId=c1');
  });

  it('opens an episode on the watch page', () => {
    expect(KIND_META.anime.openUnit('a1', { id: 'ep/2', number: 2, lastPage: 9 })).toBe(
      '/watch/a1?ep=ep%2F2',
    );
  });

  it('resumes each kind where the viewer is up to', () => {
    expect(KIND_META.manga.resumeHref('m1', {})).toBe('/reader/m1?ch=1');
    expect(KIND_META.manga.resumeHref('m1', { unit: 3, page: 5 })).toBe('/reader/m1?ch=3&page=5');
    expect(KIND_META.manga.resumeLabel({})).toBe('Start Reading');
    expect(KIND_META.manga.resumeLabel({ unit: 3 })).toBe('Continue Ch. 3');

    expect(KIND_META.anime.resumeHref('a1', { unit: 3 })).toBe('/watch/a1');
    expect(KIND_META.anime.resumeLabel({})).toBe('Start Watching');
    expect(KIND_META.anime.resumeLabel({ unit: 3 })).toBe('Continue Ep. 3');
  });
});

describe('what a library update found', () => {
  const kinds: Record<string, 'manga' | 'anime'> = { m: 'manga', a: 'anime' };
  const kindOfId = (id: string) => kinds[id];

  it('names chapters, episodes, or both by the titles that had something new', () => {
    expect(newUnitsLabel(1, { m: 1 }, kindOfId)).toBe('1 new chapter');
    expect(newUnitsLabel(3, { a: 3, m: 0 }, kindOfId)).toBe('3 new episodes');
    expect(newUnitsLabel(4, { a: 1, m: 3 }, kindOfId)).toBe('4 new chapters and episodes');
    expect(newUnitsLabel(2, { other: 2 }, () => undefined)).toBe('2 new chapters');
    expect(unitCounts([{ kind: 'manga' }, {}, { kind: 'anime' }])).toBe('2 chapters and 1 episode');
    expect(unitCounts([{ kind: 'anime' }, { kind: 'anime' }])).toBe('2 episodes');
    expect(unitCounts([])).toBe('');
  });
});
