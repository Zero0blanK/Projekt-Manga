import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Cover } from '@/components/cover';

describe('Cover title-switch bleed regression', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('never retains an anime cover when switching to a manga with a missing or failing cover', () => {
    vi.useFakeTimers();

    const { rerender, container } = render(
      <Cover
        src="/api/cache/thumbnail/anime-1.jpg"
        alt="Anime Title"
        mangaId="anime-1"
        sourceId="aniwatch"
      />,
    );

    const animeImg = screen.getByAltText('Anime Title') as HTMLImageElement;
    fireEvent.load(animeImg);
    expect(animeImg.getAttribute('src')).toContain('/api/cache/thumbnail/anime-1.jpg');

    // Switch to a manga with no cover URL at all.
    rerender(<Cover src={null} alt="Manga Without Cover" mangaId="manga-1" sourceId="mangadex" />);
    expect(container.querySelectorAll('img')).toHaveLength(0);
    expect(container.querySelector('.lucide-image-off')).toBeInTheDocument();

    // Switch back to the anime, load it, then switch directly to a manga whose cover fails.
    rerender(
      <Cover
        src="/api/cache/thumbnail/anime-1.jpg"
        alt="Anime Title"
        mangaId="anime-1"
        sourceId="aniwatch"
      />,
    );
    fireEvent.load(screen.getByAltText('Anime Title'));

    rerender(
      <Cover
        src="/api/cache/thumbnail/broken-manga.jpg"
        alt="Broken Manga Cover"
        mangaId="manga-2"
        sourceId="mangadex"
      />,
    );

    // Even before the broken manga cover fails, the previous anime image must NOT be retained.
    const initialImgs = Array.from(container.querySelectorAll('img'));
    expect(initialImgs.some((img) => img.getAttribute('src')?.includes('anime-1.jpg'))).toBe(false);

    // Exhaust all retry attempts and confirm fallback renders with zero anime image bleed.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const current = container.querySelector('img');
      if (!current) break;
      expect(current.getAttribute('src')).not.toContain('anime-1.jpg');
      fireEvent.error(current);
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
    }

    expect(container.querySelectorAll('img')).toHaveLength(0);
    expect(container.querySelector('.lucide-image-off')).toBeInTheDocument();
  });
});
