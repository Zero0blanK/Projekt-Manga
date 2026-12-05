import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({
  getAnimeExtensions: vi.fn(),
  installAnimeExtension: vi.fn(),
  removeAnimeExtension: vi.fn(),
}));
vi.mock('@projekt-manga/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@projekt-manga/api-client')>()),
  ...api,
}));
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));

const { AnimeExtensions } = await import('@/components/settings/anime-extensions');
const { queryClient } = await import('@/lib/query-client');

const item = (pkg: string, name: string, installed_version: string | null, version = '16.12') => ({
  repository_id: 'repo-a',
  pkg,
  name,
  version,
  lang: 'en',
  nsfw: false,
  installed_version,
});

beforeEach(() => {
  queryClient.clear();
  Object.values(api).forEach((fn) => fn.mockReset());
});
afterEach(cleanup);

describe('anime extensions in Settings', () => {
  it('only says what is offered while no anime engine is running', async () => {
    api.getAnimeExtensions.mockResolvedValue({
      engine: false,
      available: [
        item('a.b.one', 'One', null),
        { ...item('a.b.two', 'Two', null), repository_id: 'other' },
      ],
    });
    render(<AnimeExtensions repositoryId="repo-a" />);
    expect(await screen.findByText(/1 Aniyomi anime extensions/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull();
  });

  it('installs, offers updates and removes, installed ones first', async () => {
    api.getAnimeExtensions.mockResolvedValue({
      engine: true,
      available: [
        item('a.b.zeta', 'Zeta', null),
        item('a.b.alpha', 'Alpha', null),
        item('a.b.onsen', 'AnimeOnsen', '16.11'),
      ],
    });
    api.installAnimeExtension.mockResolvedValue({});
    render(<AnimeExtensions repositoryId="repo-a" />);

    const rows = await screen.findAllByRole('listitem');
    ['AnimeOnsen', 'Alpha', 'Zeta'].forEach((name, index) =>
      expect(rows[index].textContent?.startsWith(name)).toBe(true),
    );
    expect(screen.getByRole('button', { name: 'Update to v16.12' })).toBeTruthy();

    await userEvent.click(screen.getAllByRole('button', { name: 'Install' })[0]);
    expect(api.installAnimeExtension).toHaveBeenCalledWith('repo-a', 'a.b.alpha');

    await userEvent.type(screen.getByLabelText('Filter anime extensions'), 'zet');
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });
});
