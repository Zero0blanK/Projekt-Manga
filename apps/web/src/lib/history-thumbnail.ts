import { buildApiUrl, buildImageProxyUrl } from '@projekt-manga/api-client';

/**
 * The cover a history row shows.
 *
 * A title the server has a manga row for is shown through `/cache/thumbnail/:mangaId`.
 * A title read directly from a source (not in the library) is shown through
 * `/cache/history-thumbnail/:source/:slug`, which serves the cover persisted on disk
 * (and warms/refreshes it from the source on cache miss) so it still loads immediately
 * on the next app launch — even offline or before an extension engine finishes starting.
 */
export function historyThumbnailUrl(
  thumbnailUrl: string | null | undefined,
  source: string,
  mangaId: string | null | undefined,
  mangaSlug?: string | null,
): string | null {
  if (mangaId) return buildApiUrl(`/cache/thumbnail/${encodeURIComponent(mangaId)}`);
  if (thumbnailUrl?.startsWith('/extension/thumbnails/')) {
    return source && mangaSlug
      ? buildApiUrl(
          `/cache/legacy-thumbnail/${encodeURIComponent(source)}/${encodeURIComponent(mangaSlug)}`,
        )
      : null;
  }
  if (source && mangaSlug && source !== 'local') {
    return buildApiUrl(
      `/cache/history-thumbnail/${encodeURIComponent(source)}/${encodeURIComponent(mangaSlug)}`,
    );
  }
  return thumbnailUrl && /^https?:\/\//i.test(thumbnailUrl)
    ? buildImageProxyUrl(thumbnailUrl, source)
    : null;
}
