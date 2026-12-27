import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Manga } from '@/lib/manga-data';

const {
  getAvailableTrackers,
  getConnectedTrackers,
  getMangaTrackerLinks,
  searchTrackerMedia,
  linkMangaToTracker,
  unlinkMangaFromTracker,
  syncTrackersNow,
  connectTrackerWithCredentials,
  disconnectTracker,
  getTrackerAuthorizeUrl,
} = vi.hoisted(() => ({
  getAvailableTrackers: vi.fn(),
  getConnectedTrackers: vi.fn(),
  getMangaTrackerLinks: vi.fn(),
  searchTrackerMedia: vi.fn(),
  linkMangaToTracker: vi.fn(),
  unlinkMangaFromTracker: vi.fn(),
  syncTrackersNow: vi.fn(),
  connectTrackerWithCredentials: vi.fn(),
  disconnectTracker: vi.fn(),
  getTrackerAuthorizeUrl: vi.fn(),
}));

vi.mock('@/lib/session-resource', () => ({ useCurrentUser: () => ({ user: { id: 'user-1' } }) }));
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));
vi.mock('@/components/settings/field-controls', () => ({
  Field: ({
    label,
    hint,
    children,
  }: {
    label: string;
    hint?: string;
    children: React.ReactNode;
  }) => (
    <div data-testid={`tracker-row-${label}`}>
      <span>{label}</span>
      <span>{hint}</span>
      {children}
    </div>
  ),
}));
vi.mock('@projekt-manga/api-client', () => ({
  ApiError: class ApiError extends Error {},
  buildImageProxyUrl: (url: string) => `proxy:${url}`,
  getAvailableTrackers,
  getConnectedTrackers,
  getMangaTrackerLinks,
  searchTrackerMedia,
  linkMangaToTracker,
  unlinkMangaFromTracker,
  syncTrackersNow,
  connectTrackerWithCredentials,
  disconnectTracker,
  getTrackerAuthorizeUrl,
}));

const { TrackerLinkButton } = await import('@/components/manga-detail/tracker-link-button');
const { TrackersPanel } = await import('@/components/settings/trackers-panel');

describe('TrackerLinkButton anime vs manga support', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAvailableTrackers.mockResolvedValue([
      {
        tracker: 'ANILIST',
        label: 'AniList',
        auth_kind: 'oauth',
        available: true,
        supported_kinds: ['manga', 'anime'],
      },
      {
        tracker: 'MANGAUPDATES',
        label: 'MangaUpdates',
        auth_kind: 'password',
        available: true,
        supported_kinds: ['manga'],
      },
    ]);
    getConnectedTrackers.mockResolvedValue([
      { tracker: 'ANILIST', tracker_username: 'u1', connected_at: '2026-01-01T00:00:00Z' },
      { tracker: 'MANGAUPDATES', tracker_username: 'u2', connected_at: '2026-01-01T00:00:00Z' },
    ]);
    getMangaTrackerLinks.mockResolvedValue([]);
    searchTrackerMedia.mockResolvedValue([
      { tracker_media_id: '154587', title: 'Frieren', cover_image_url: null },
      {
        tracker_media_id: '30013',
        title: 'Berserk',
        cover_image_url: 'https://img/berserk.jpg',
        format: 'MANGA',
        status: 'RELEASING',
        start_year: 1989,
        total_units: 380,
      },
    ]);
  });

  it('filters out manga-only trackers for anime titles, uses watching copy, and passes anime kind to searchTrackerMedia', async () => {
    const user = userEvent.setup();
    const anime = { id: 'anime-1', title: 'Frieren', kind: 'anime' } as Manga;
    render(<TrackerLinkButton manga={anime} />);

    // Only AniList supports anime, so the button label names AniList directly (single compatible option).
    const trigger = await screen.findByRole('button', { name: 'Link to AniList' });
    await user.click(trigger);

    expect(await screen.findByRole('dialog', { name: 'AniList' })).toBeVisible();
    expect(screen.getByText('Link Frieren to sync watching progress.')).toBeVisible();
    expect(screen.queryByRole('tab', { name: /MangaUpdates/ })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() =>
      expect(searchTrackerMedia).toHaveBeenCalledWith('ANILIST', 'Frieren', 'anime'),
    );
  });

  it('renders nothing for an anime title when only manga-only trackers are connected', async () => {
    getConnectedTrackers.mockResolvedValueOnce([
      { tracker: 'MANGAUPDATES', tracker_username: 'u2', connected_at: '2026-01-01T00:00:00Z' },
    ]);
    const anime = { id: 'anime-1', title: 'Frieren', kind: 'anime' } as Manga;
    const { container } = render(<TrackerLinkButton manga={anime} />);

    await waitFor(() => expect(getAvailableTrackers).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
    expect(getMangaTrackerLinks).not.toHaveBeenCalled();
  });

  it('shows all manga-compatible trackers for manga titles and passes manga kind to searchTrackerMedia', async () => {
    const user = userEvent.setup();
    const manga = { id: 'manga-1', title: 'Berserk', kind: 'manga' } as Manga;
    render(<TrackerLinkButton manga={manga} />);

    const trigger = await screen.findByRole('button', { name: 'Link to a tracker' });
    await user.click(trigger);

    expect(await screen.findByRole('tab', { name: 'AniList' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'MangaUpdates' })).toBeVisible();
    expect(screen.getByText('Link Berserk to sync reading progress.')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() =>
      expect(searchTrackerMedia).toHaveBeenCalledWith('ANILIST', 'Berserk', 'manga'),
    );
    expect(await screen.findByText('Manga · 1989 · Ongoing · 380 chapters')).toBeVisible();
    expect(document.querySelector('img[src="proxy:https://img/berserk.jpg"]')).not.toBeNull();
  });

  it('auto-searches immediately when the AniList link modal opens without requiring input edits', async () => {
    const user = userEvent.setup();
    const manga = {
      id: 'manga-long',
      title: 'I Was Reincarnated as the 7th Prince (Official Colored) - Season 2',
      kind: 'manga',
    } as Manga;
    render(<TrackerLinkButton manga={manga} />);

    await user.click(await screen.findByRole('button', { name: 'Link to a tracker' }));
    await waitFor(() =>
      expect(searchTrackerMedia).toHaveBeenCalledWith(
        'ANILIST',
        'I Was Reincarnated as the 7th Prince (Official Colored) - Season 2',
        'manga',
      ),
    );
    expect(await screen.findByText('Berserk')).toBeVisible();
  });
});

describe('TrackersPanel supported-kind pills', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAvailableTrackers.mockResolvedValue([
      {
        tracker: 'ANILIST',
        label: 'AniList',
        auth_kind: 'oauth',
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
    ]);
    getConnectedTrackers.mockResolvedValue([]);
  });

  it('renders Manga and Anime pills for dual-kind trackers and Manga only for manga-only trackers', async () => {
    render(<TrackersPanel />);

    const anilistRow = await screen.findByTestId('tracker-row-AniList');
    expect(anilistRow).toHaveTextContent('Manga');
    expect(anilistRow).toHaveTextContent('Anime');

    const komgaRow = screen.getByTestId('tracker-row-Komga');
    expect(komgaRow).toHaveTextContent('Manga');
    expect(komgaRow).not.toHaveTextContent('Anime');
  });
});
