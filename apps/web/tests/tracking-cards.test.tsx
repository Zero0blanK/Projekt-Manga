import { render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

vi.mock('@projekt-manga/api-client', () => ({
  buildImageProxyUrl: (url: string) => `proxy:${url}`,
  getAvailableTrackers: vi.fn(async () => [
    {
      tracker: 'ANILIST',
      label: 'AniList',
      auth_kind: 'oauth',
      available: true,
      supported_kinds: ['manga', 'anime'],
    },
    {
      tracker: 'MYANIMELIST',
      label: 'MyAnimeList',
      auth_kind: 'oauth',
      available: false,
      supported_kinds: ['manga', 'anime'],
    },
    {
      tracker: 'KITSU',
      label: 'Kitsu',
      auth_kind: 'password',
      available: true,
      supported_kinds: ['manga', 'anime'],
    },
    {
      tracker: 'KOMGA',
      label: 'Komga',
      auth_kind: 'api_key',
      available: true,
      supported_kinds: ['manga'],
    },
  ]),
  getConnectedTrackers: vi.fn(async () => [{ tracker: 'ANILIST' }]),
  getMangaTrackerEntries: vi.fn(async () => [
    {
      tracker: 'ANILIST',
      label: 'AniList',
      linked: true,
      tracker_media_id: '1',
      shelf_status: 'READING',
      progress: 4,
      score: 85,
      error: null,
    },
  ]),
}));
vi.mock('@/lib/session-resource', () => ({ useCurrentUser: () => ({ user: { id: 'user-1' } }) }));
vi.mock('@/lib/use-anime-metadata', () => ({ useTitleRelations: () => ({ data: null }) }));
vi.mock('@/components/media/title-facts', () => ({ TitleFacts: () => null }));
vi.mock('@/components/manga-detail/tracker-link-button', () => ({
  TrackerLinkButton: ({ tracker }: { tracker: string }) => (
    <button type="button">Track {tracker}</button>
  ),
}));
vi.mock('@/components/manga-detail/anilist-match', () => ({
  entryName: (entry: { titleEnglish: string }) => entry.titleEnglish,
}));

const { TitleSidePanel } = await import('@/components/manga-detail/title-side-panel');

const anime = {
  id: 'a1',
  title: 'Frieren',
  type: 'ANIME',
  kind: 'anime',
  inLibrary: true,
  thumbnailUrl: null,
} as never;
const metadata = {
  anilistId: 154587,
  malId: 52991,
  titleEnglish: 'Frieren: Beyond Journey’s End',
  bannerImage: 'https://img/banner.jpg',
  status: 'FINISHED',
  studios: [],
  genres: [],
} as never;

it('gives connected trackers a card on the artwork, and the rest a compact two-column grid', async () => {
  render(<TitleSidePanel manga={anime} metadata={metadata} />);
  const linked = await screen.findByRole('list', { name: 'Connected trackers' });
  const others = screen.getByRole('list', { name: 'Other trackers' });
  // Komga is manga-only, so an anime gets three: AniList connected, the other two not.
  await waitFor(() => expect(within(others).getAllByRole('listitem')).toHaveLength(2));
  expect(others).toHaveClass('grid-cols-2');

  const [anilist] = within(linked).getAllByRole('listitem');
  expect(await within(anilist).findByText('Watching')).toBeInTheDocument();
  expect(within(anilist).getByText(/4 episodes · Score 8.5/)).toBeInTheDocument();
  expect(within(anilist).getByRole('button', { name: 'Track ANILIST' })).toBeInTheDocument();
  expect(within(anilist).getByRole('link', { name: 'Open on AniList' })).toHaveAttribute(
    'href',
    'https://anilist.co/anime/154587',
  );
  expect(anilist.querySelector('img')).toHaveAttribute('src', 'proxy:https://img/banner.jpg');

  const [mal, kitsu] = within(others).getAllByRole('listitem');
  expect(mal.querySelector('img')).toBeNull();
  expect(within(mal).getByText('Not set up')).toBeInTheDocument();
  expect(within(mal).getByRole('link', { name: 'Open on MyAnimeList' })).toBeInTheDocument();
  expect(within(kitsu).getByText('Not connected')).toBeInTheDocument();
  expect(within(kitsu).getByRole('link', { name: 'Connect Kitsu' })).toHaveAttribute(
    'href',
    '/settings#account',
  );
});
