import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@projekt-manga/api-client';
import { UNSIGNED_REPOSITORY_ERROR } from '@projekt-manga/schemas';
import type { Mangas } from '@projekt-manga/types';
import { parseChapterListView } from '@/lib/chapter-list-view';
import { withUnsignedConsent } from '@/lib/extension-install-consent';
import { appendSourcePage, StalledSourcePageError } from '@/lib/source-pagination';
import { bestTitleMatch, findInSourceOrder } from '@/lib/title-match';

const manga = (id: string, title: string, slug = id): Mangas => ({
  id,
  slug,
  title,
  thumbnail_url: `https://cdn.example/${id}.jpg`,
});

describe('bestTitleMatch & findInSourceOrder', () => {
  it('scores exact normalized matches at 1, rejects unrelated titles, and handles blank input', () => {
    const results = [
      manga('1', 'Unrelated Series'),
      manga('2', 'Frieren: Beyond Journey’s End!'),
      manga('3', 'Frieren Beyond Journeys End'),
    ];
    const match = bestTitleMatch("frieren: beyond journey's end", results);
    expect(match).not.toBeNull();
    expect(match!.score).toBe(1);
    expect(match!.item.id).toBe('2');

    expect(bestTitleMatch('Chainsaw Man', [manga('1', 'One Piece')])).toBeNull();
    expect(bestTitleMatch('   !!!   ', results)).toBeNull();
  });

  it('searches sources in priority order, tolerates failed lookups, and honors AbortSignal', async () => {
    const visited: string[] = [];
    const found = await findInSourceOrder('Berserk', ['s1', 's2', 's3'], async (src) => {
      visited.push(src);
      if (src === 's1') return null; // source unreachable
      if (src === 's2') return [manga('b-id', 'Berserk', 'berserk-slug')];
      return [manga('late', 'Berserk')];
    });
    expect(visited).toEqual(['s1', 's2']);
    expect(found).toEqual({
      sourceId: 's2',
      slug: 'berserk-slug',
      title: 'Berserk',
      thumbnailUrl: 'https://cdn.example/b-id.jpg',
      score: 1,
    });

    const controller = new AbortController();
    controller.abort(new Error('stopped'));
    await expect(
      findInSourceOrder('Berserk', ['s1'], async () => [], controller.signal),
    ).rejects.toThrow('stopped');
  });
});

describe('appendSourcePage & StalledSourcePageError', () => {
  it('merges new unique items and allows final pages with hasMore=false', () => {
    const initial = [manga('a', 'Alpha')];
    const next = appendSourcePage(
      initial,
      { items: [manga('a', 'Alpha'), manga('b', 'Beta')], hasMore: true, nextCursor: 'p2' },
      new Set(['p1']),
    );
    expect(next.map((m) => m.id)).toEqual(['a', 'b']);

    // Final page with duplicate-only items is valid when hasMore is false.
    const done = appendSourcePage(
      next,
      { items: [manga('b', 'Beta')], hasMore: false, nextCursor: null },
      new Set(['p1', 'p2']),
    );
    expect(done.map((m) => m.id)).toEqual(['a', 'b']);
  });

  it('throws StalledSourcePageError when hasMore=true cannot advance', () => {
    const initial = [manga('a', 'Alpha')];
    // Missing nextCursor
    expect(() =>
      appendSourcePage(
        initial,
        { items: [manga('b', 'Beta')], hasMore: true, nextCursor: null },
        new Set(),
      ),
    ).toThrow(StalledSourcePageError);
    // Repeated cursor
    expect(() =>
      appendSourcePage(
        initial,
        { items: [manga('b', 'Beta')], hasMore: true, nextCursor: 'p1' },
        new Set(['p1']),
      ),
    ).toThrow(StalledSourcePageError);
    // Only duplicate items
    expect(() =>
      appendSourcePage(
        initial,
        { items: [manga('a', 'Alpha')], hasMore: true, nextCursor: 'p2' },
        new Set(['p1']),
      ),
    ).toThrow(StalledSourcePageError);
  });
});

describe('withUnsignedConsent & parseChapterListView', () => {
  it('retries with acknowledge=true only on 409 UNSIGNED_REPOSITORY_ERROR after confirmation', async () => {
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(`${UNSIGNED_REPOSITORY_ERROR}: untrusted`, 409, 'http'))
      .mockResolvedValueOnce({ installed: true });

    const result = await withUnsignedConsent(attempt, () => true);
    expect(result).toEqual({ installed: true });
    expect(attempt).toHaveBeenNthCalledWith(1);
    expect(attempt).toHaveBeenNthCalledWith(2, true);

    // Declined consent rethrows original 409 without retrying.
    const declined = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(`${UNSIGNED_REPOSITORY_ERROR}: untrusted`, 409, 'http'));
    await expect(withUnsignedConsent(declined, () => false)).rejects.toMatchObject({ status: 409 });
    expect(declined).toHaveBeenCalledTimes(1);

    // Unrelated 409 or 500 error never prompts confirm.
    const confirm = vi.fn(() => true);
    const otherErr = vi.fn().mockRejectedValueOnce(new ApiError('Already installed', 409, 'http'));
    await expect(withUnsignedConsent(otherErr, confirm)).rejects.toMatchObject({
      message: 'Already installed',
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it('defaults unknown chapter list views safely to list', () => {
    expect(parseChapterListView('grid')).toBe('grid');
    expect(parseChapterListView('list')).toBe('list');
    expect(parseChapterListView('compact')).toBe('list');
    expect(parseChapterListView(null)).toBe('list');
  });
});
