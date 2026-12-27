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

const { ExtensionCatalog } = await import('@/components/discover/extension-catalog');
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
  it('uses unified DiscoverFilterBar, Updates/Installed/Available sections, language grouping, and hides adult ones', async () => {
    api.getAnimeExtensions.mockResolvedValue({
      engine: true,
      available: [
        item('a.b.zeta', 'Zeta', null),
        item('a.b.onsen', 'AnimeOnsen', '16.11'),
        item('a.b.current', 'HiAnime', '16.12'),
        item('a.b.adult', 'Adult', null, { nsfw: true }),
      ],
    });
    api.installAnimeExtension.mockResolvedValue({});
    render(<ExtensionCatalog kind="anime" />);

    expect(await screen.findByRole('group', { name: 'Extension filters' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Updates extensions' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Installed extensions' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Available extensions' })).toBeTruthy();
    expect(screen.getAllByRole('region', { name: 'English sources' }).length).toBeGreaterThan(0);

    expect(screen.getByRole('button', { name: 'Update AnimeOnsen to v16.12' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove HiAnime' })).toBeTruthy();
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
    render(<ExtensionCatalog kind="anime" />);

    expect(await screen.findByText(/anime engine is stopped/)).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Install Zeta' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Start engine' }));
    expect(api.startAnimeEngine).toHaveBeenCalled();
  });

  it('updates only the clicked source without disabling or updating other outdated sources', async () => {
    let resolveA!: (value: unknown) => void;
    api.getAnimeExtensions.mockResolvedValue({
      engine: true,
      available: [
        item('a.b.sourcea', 'Source A', '16.11'),
        item('a.b.sourceb', 'Source B', '16.11'),
      ],
    });
    api.installAnimeExtension.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveA = resolve;
        }),
    );
    render(<ExtensionCatalog kind="anime" />);

    const updateA = (await screen.findByRole('button', {
      name: 'Update Source A to v16.12',
    })) as HTMLButtonElement;
    const updateB = screen.getByRole('button', {
      name: 'Update Source B to v16.12',
    }) as HTMLButtonElement;

    await userEvent.click(updateA);

    expect(api.installAnimeExtension).toHaveBeenCalledTimes(1);
    expect(api.installAnimeExtension).toHaveBeenCalledWith('repo-a', 'a.b.sourcea');
    expect(updateA.disabled).toBe(true);
    expect(updateA.textContent).toContain('Updating…');
    expect(updateB.disabled).toBe(false);
    expect(updateB.textContent).toContain('Update');
    expect(updateB.textContent).not.toContain('Updating…');

    resolveA({});
  });

  it('points to Settings when there is no anime repository', async () => {
    api.getAnimeExtensions.mockResolvedValue({ engine: true, available: [] });
    render(<ExtensionCatalog kind="anime" />);
    expect(
      (await screen.findByRole('link', { name: 'Add a repository' })).getAttribute('href'),
    ).toBe('/settings#extensions');
  });
});
