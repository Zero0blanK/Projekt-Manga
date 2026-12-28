import { describe, expect, it } from 'vitest';
import { historyThumbnailUrl } from '../src/lib/history-thumbnail';
import { coverAtWidth } from '../src/lib/cover-url';

describe('historyThumbnailUrl', () => {
  it('recovers a legacy public thumbnail through the cache endpoint for a persisted manga', () => {
    expect(
      historyThumbnailUrl('/extension/thumbnails/old.jpg', 'fixture', 'manga/with space'),
    ).toContain('/api/cache/thumbnail/manga%2Fwith%20space');
  });

  it('does not proxy a relative path without an id or slug, and uses a known slug otherwise', () => {
    expect(historyThumbnailUrl('/extension/thumbnails/old.jpg', 'fixture', null)).toBeNull();
    expect(
      historyThumbnailUrl('/extension/thumbnails/old.jpg', 'fixture', null, 'known-slug'),
    ).toContain('/api/cache/legacy-thumbnail/fixture/known-slug');
  });

  it('shows a title the server has a row for through its cover cache', () => {
    expect(historyThumbnailUrl('https://covers.example/a.jpg', 'fixture', 'manga-1')).toContain(
      '/api/cache/thumbnail/manga-1',
    );
  });

  it('routes non-library history titles with source + slug through the persistent history cover cache', () => {
    const url = historyThumbnailUrl('https://covers.example/a.jpg', 'suwayomi-1', null, 'slug/42');
    expect(url).toContain('/api/cache/history-thumbnail/suwayomi-1/slug%2F42');
    expect(coverAtWidth(url!, 200)).toContain('w=200');
  });

  it('still resolves a non-library history cover via cache even when thumbnail_url is empty', () => {
    expect(historyThumbnailUrl('', 'suwayomi-1', null, 'slug-42')).toContain(
      '/api/cache/history-thumbnail/suwayomi-1/slug-42',
    );
    expect(historyThumbnailUrl('', 'local', null, 'local-only')).toBeNull();
  });

  it('falls back to the image proxy when a non-library entry has a URL but no slug', () => {
    expect(historyThumbnailUrl('https://covers.example/a.jpg', 'fixture', null)).toContain(
      '/api/source/image-proxy?',
    );
  });
});
