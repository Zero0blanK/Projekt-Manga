import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { EpisodeStreams } from '@projekt-manga/types';
import { NavSearch } from '@/components/nav/nav-search';
import { EpisodePlayer } from '@/components/player/episode-player';
import {
  APP_STATE_STORAGE_KEY,
  CORNER_STYLES,
  THEME_INIT_SCRIPT,
  applyAppearance,
} from '@/lib/theme';

vi.mock('@/hooks/use-toast', () => ({
  toast: vi.fn(),
}));

const SAMPLE_STREAMS: EpisodeStreams = {
  streams: [{ url: 'https://cdn.example/ep1.mp4', type: 'mp4', quality: '1080p' }],
  subtitles: [{ url: 'https://cdn.example/ep1.vtt', lang: 'English', format: 'vtt' }],
};

afterEach(() => {
  cleanup();
  document.documentElement.className = '';
  for (const attr of ['data-theme', 'data-ui', 'data-frost', 'data-ink', 'data-corners', 'style']) {
    document.documentElement.removeAttribute(attr);
  }
  document.body.style.overflow = '';
  localStorage.clear();
  Object.defineProperty(document, 'fullscreenElement', {
    configurable: true,
    value: null,
  });
});

describe('No corners appearance option', () => {
  it('includes "No corners" in CORNER_STYLES and stamps data-corners="no-corners" at runtime and init', () => {
    expect(CORNER_STYLES).toContain('No corners');

    applyAppearance({
      theme: 'dark',
      accent: undefined,
      uiScale: '100%',
      reduceMotion: false,
      corners: 'No corners',
    });
    expect(document.documentElement.getAttribute('data-corners')).toBe('no-corners');

    applyAppearance({
      theme: 'dark',
      accent: undefined,
      uiScale: '100%',
      reduceMotion: false,
      corners: 'Style default',
    });
    expect(document.documentElement.hasAttribute('data-corners')).toBe(false);

    localStorage.setItem(
      APP_STATE_STORAGE_KEY,
      JSON.stringify({ settings: { corners: 'No corners' } }),
    );
    new Function(THEME_INIT_SCRIPT)();
    expect(document.documentElement.getAttribute('data-corners')).toBe('no-corners');
  });
});

describe('NavSearch without scope labels', () => {
  it('omits Library/Sources toggle buttons and Settings label text across all scopes', () => {
    for (const [scope, expectedLabel, expectedPlaceholder] of [
      ['library', 'Search library', 'Search library…'],
      ['sources', 'Search sources', 'Search sources…'],
      ['settings', 'Search settings', 'Search settings…'],
    ] as const) {
      const { unmount } = render(
        <NavSearch
          inputRef={createRef<HTMLInputElement>()}
          search=""
          onSearchChange={vi.fn()}
          scope={scope}
          shortcutLabel="Ctrl+K"
          open={false}
          onOpenChange={vi.fn()}
          results={[]}
          onSelect={vi.fn()}
        />,
      );

      const input = screen.getByRole('textbox', { name: expectedLabel });
      expect(input).toHaveAttribute('placeholder', expect.stringContaining(expectedPlaceholder));
      expect(screen.queryByRole('button', { name: /Search scope/i })).not.toBeInTheDocument();
      expect(screen.queryByText('Library')).not.toBeInTheDocument();
      expect(screen.queryByText('Sources')).not.toBeInTheDocument();
      expect(screen.queryByText('Settings')).not.toBeInTheDocument();
      unmount();
    }
  });
});

describe('EpisodePlayer fullscreen and popover portal', () => {
  it('invokes native requestFullscreen on the player container and reflects fullscreenchange', async () => {
    const { container } = render(
      <EpisodePlayer streams={SAMPLE_STREAMS} startAt={0} onTime={vi.fn()} onEnded={vi.fn()} />,
    );

    const playerRoot = container.firstElementChild as HTMLDivElement;
    const requestFullscreen = vi.fn().mockImplementation(() => {
      Object.defineProperty(document, 'fullscreenElement', {
        configurable: true,
        value: playerRoot,
      });
      document.dispatchEvent(new Event('fullscreenchange'));
      return Promise.resolve();
    });
    const exitFullscreen = vi.fn().mockImplementation(() => {
      Object.defineProperty(document, 'fullscreenElement', {
        configurable: true,
        value: null,
      });
      document.dispatchEvent(new Event('fullscreenchange'));
      return Promise.resolve();
    });
    playerRoot.requestFullscreen = requestFullscreen;
    document.exitFullscreen = exitFullscreen;

    fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }));
    expect(requestFullscreen).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Exit fullscreen' })).toBeInTheDocument();
    });
    expect(playerRoot.getAttribute('data-fullscreen')).toBe('native');
    expect(playerRoot.className).not.toContain('aspect-video');

    fireEvent.click(screen.getByRole('button', { name: 'Exit fullscreen' }));
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Fullscreen' })).toBeInTheDocument();
    });
  });

  it('falls back to pseudoFullscreen when requestFullscreen rejects and exits on Escape', async () => {
    const { container } = render(
      <EpisodePlayer streams={SAMPLE_STREAMS} startAt={0} onTime={vi.fn()} onEnded={vi.fn()} />,
    );

    const playerRoot = container.firstElementChild as HTMLDivElement;
    playerRoot.requestFullscreen = vi.fn().mockRejectedValue(new Error('Permission denied'));

    fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }));

    await waitFor(() => {
      expect(playerRoot.getAttribute('data-fullscreen')).toBe('pseudo');
    });
    expect(playerRoot.className).toContain('fixed');
    expect(playerRoot.className).toContain('inset-0');
    expect(document.body.style.overflow).toBe('hidden');
    expect(screen.getByRole('button', { name: 'Exit fullscreen' })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });

    await waitFor(() => {
      expect(playerRoot.hasAttribute('data-fullscreen')).toBe(false);
    });
    expect(document.body.style.overflow).toBe('');
    expect(screen.getByRole('button', { name: 'Fullscreen' })).toBeInTheDocument();
  });

  it('falls back to pseudoFullscreen when requestFullscreen is unavailable and portals popovers inside the player container', async () => {
    const { container } = render(
      <EpisodePlayer streams={SAMPLE_STREAMS} startAt={0} onTime={vi.fn()} onEnded={vi.fn()} />,
    );

    const playerRoot = container.firstElementChild as HTMLDivElement;
    const videoEl = playerRoot.querySelector('video') as HTMLVideoElement;
    // Remove native fullscreen methods so fallback path activates immediately.
    Object.defineProperty(playerRoot, 'requestFullscreen', {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(videoEl, 'requestFullscreen', {
      configurable: true,
      value: undefined,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }));
    await waitFor(() => {
      expect(playerRoot.getAttribute('data-fullscreen')).toBe('pseudo');
    });

    // Open Speed popover and verify it portals INSIDE the player root (visible over fullscreen).
    fireEvent.click(screen.getByRole('button', { name: /Playback speed/i }));
    const speedOption = await screen.findByRole('button', { name: '1.5x' });
    expect(playerRoot.contains(speedOption)).toBe(true);

    // Open Player settings popover and verify it also portals INSIDE the player root.
    fireEvent.click(screen.getByRole('button', { name: 'Player settings' }));
    const subtitleHeading = await screen.findByText('Subtitle size');
    expect(playerRoot.contains(subtitleHeading)).toBe(true);
  });
});
