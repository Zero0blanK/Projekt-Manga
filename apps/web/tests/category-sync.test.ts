import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  addCategory: vi.fn(),
  deleteCategory: vi.fn(),
  importCategories: vi.fn(),
  setCategoryMembership: vi.fn(),
  updateCategory: vi.fn(),
}));
vi.mock('@projekt-manga/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@projekt-manga/api-client')>()),
  ...api,
}));
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }));

import { actions, getAppState } from '@/lib/app-store';
import { categoriesForKind, categoryMembersForKind } from '@/lib/category-names';
import { applyServerCategories, showCachedCategories } from '@/lib/category-sync';
import { queryClient, queryKeys } from '@/lib/query-client';
import { reportError } from '@/lib/report-error';

const saved = [{ id: 'c1', name: 'Favourites', kind: 'manga' as const, manga_ids: ['m1'] }];

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  // The server's list, as the categories query last answered it.
  queryClient.setQueryData([...queryKeys.categories, null], saved);
  showCachedCategories(null);
  applyServerCategories(null, saved);
});

describe('a category change the server refuses', () => {
  it('says so, and takes the unsaved category back off the screen', async () => {
    api.addCategory.mockRejectedValueOnce(new Error('Injected server failure'));

    actions.addCategory('Not saved');
    expect(getAppState().customCategories).toContain('Not saved');

    await vi.waitFor(() => expect(reportError).toHaveBeenCalled());
    await vi.waitFor(() => expect(getAppState().customCategories).toEqual(['Favourites']));
    expect(getAppState().categoryMembers).toEqual({ Favourites: ['m1'] });
  });

  it('keeps a category the server accepted', async () => {
    api.addCategory.mockResolvedValueOnce({ id: 'c2', name: 'Saved', kind: 'manga' });
    actions.addCategory('Saved');
    await new Promise((r) => setTimeout(r, 20));
    expect(getAppState().customCategories).toContain('Saved');
    expect(api.addCategory).toHaveBeenCalledWith('Saved', 'manga');
    expect(reportError).not.toHaveBeenCalled();
  });
});

describe('per-kind category isolation', () => {
  it('keeps same-named categories separate across manga and anime', async () => {
    const both = [
      { id: 'c-manga', name: 'Favourites', kind: 'manga' as const, manga_ids: ['m1'] },
      { id: 'c-anime', name: 'Favourites', kind: 'anime' as const, manga_ids: ['a1'] },
    ];
    queryClient.setQueryData([...queryKeys.categories, null], both);
    applyServerCategories(null, both);

    expect(categoriesForKind(getAppState(), 'manga')).toEqual(['Favourites']);
    expect(categoriesForKind(getAppState(), 'anime')).toEqual(['Favourites']);
    expect(categoryMembersForKind(getAppState(), 'manga')).toEqual({ Favourites: ['m1'] });
    expect(categoryMembersForKind(getAppState(), 'anime')).toEqual({ Favourites: ['a1'] });

    api.setCategoryMembership.mockResolvedValueOnce(undefined);
    actions.toggleCategoryMember('Favourites', 'a2', 'anime');
    await vi.waitFor(() =>
      expect(api.setCategoryMembership).toHaveBeenCalledWith('c-anime', 'a2', true),
    );
    expect(categoryMembersForKind(getAppState(), 'manga').Favourites).toEqual(['m1']);
    expect(categoryMembersForKind(getAppState(), 'anime').Favourites).toEqual(['a1', 'a2']);
  });

  it('creates and removes an anime category without affecting manga', async () => {
    api.addCategory.mockResolvedValueOnce({ id: 'c-watch', name: 'Watchlist', kind: 'anime' });
    api.deleteCategory.mockResolvedValueOnce(undefined);

    actions.addCategory('Watchlist', 'anime');
    await vi.waitFor(() => expect(api.addCategory).toHaveBeenCalledWith('Watchlist', 'anime'));
    expect(categoriesForKind(getAppState(), 'anime')).toContain('Watchlist');
    expect(categoriesForKind(getAppState(), 'manga')).not.toContain('Watchlist');

    actions.removeCategory('Watchlist', 'anime');
    await vi.waitFor(() => expect(api.deleteCategory).toHaveBeenCalledWith('c-watch'));
    expect(categoriesForKind(getAppState(), 'anime')).not.toContain('Watchlist');
    expect(categoriesForKind(getAppState(), 'manga')).toEqual(['Favourites']);
  });
});
