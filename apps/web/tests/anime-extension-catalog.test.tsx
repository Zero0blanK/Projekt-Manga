import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({
  getAnimeExtensions: vi.fn(),
  getAnimeEngine: vi.fn(),
  installAnimeExtension: vi.fn(),
  removeAnimeExtension: vi.fn(),
  startAnimeEngine: vi.fn(),
}));
const privacy = vi.hoisted(() => ({ hideAdult: true }));
vi.mock('@projekt-manga/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@projekt-manga/api-client')>()),
  ...api,
}));
vi.mock('@/components/discover/content-privacy', () => ({ useContentPrivacy: () => [privacy] }));
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));

const { AnimeExtensionCatalog } = await import('@/components/anime/extension-catalog');
const { queryClient } = await import('@/lib/query-client');

const item = (pkg: string, name: string, installed_version: string | null, extra = {}) => ({
  repository_id: 'repo-a',
  repository_name: 'Yuzono',
  icon_url: `https://raw.example/icon/${pkg}.png`,
  pkg,
  name,
  version: '16.12',
  lang: 'en',
  nsfw: false,
  installed_version,
  ...extra,
});

beforeEach(() => {
  queryClient.clear();
  Object.values(api).forEach((fn) => fn.mockReset());
  privacy.hideAdult = true;
});
afterEach(cleanup);

describe('anime extensions in Discover', () => {
  it('lists installed first, offers updates, installs, and hides adult ones when asked', async () => {
    api.getAnimeExtensions.mockResolvedValue({
      engine: true,
      available: [
        item('a.b.zeta', 'Zeta', null),
        item('a.b.onsen', 'AnimeOnsen', '16.11'),
        item('a.b.adult', 'Adult', null, { nsfw: true }),
      ],
    });
    api.installAnimeExtension.mockResolvedValue({});
    render(<AnimeExtensionCatalog />);

    expect(await screen.findByRole('region', { name: 'Installed' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Update AnimeOnsen to v16.12' })).toBeTruthy();
    expect(screen.queryByText('Adult')).toBeNull();
    expect(screen.getAllByText(/Yuzono/).length).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole('button', { name: 'Install Zeta' }));
    expect(api.installAnimeExtension).toHaveBeenCalledWith('repo-a', 'a.b.zeta');
  });

  it('says the engine is stopped and starts it, keeping installs off meanwhile', async () => {
    api.getAnimeExtensions.mockResolvedValue({
      engine: false,
      available: [item('a.b.z', 'Zeta', null)],
    });
    api.getAnimeEngine.mockResolvedValue({ state: 'stopped' });
    api.startAnimeEngine.mockResolvedValue({ state: 'running' });
    render(<AnimeExtensionCatalog />);

    expect(await screen.findByText(/anime engine is stopped/)).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Install Zeta' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Start engine' }));
    expect(api.startAnimeEngine).toHaveBeenCalled();
  });

  it('points to Settings when there is no anime repository', async () => {
    api.getAnimeExtensions.mockResolvedValue({ engine: true, available: [] });
    render(<AnimeExtensionCatalog />);
    expect(
      (await screen.findByRole('link', { name: 'Add a repository' })).getAttribute('href'),
    ).toBe('/settings#extensions');
  });
});
