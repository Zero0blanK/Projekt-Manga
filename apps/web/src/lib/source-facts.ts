import { buildInstalledExtensionIconUrl, type InstalledExtension } from '@projekt-manga/api-client';
import type { DisplaySource } from '@/lib/manga-data';
import { isMangaDexSource } from '@/lib/source-language';
import { sourceIconUrl, websiteUrl } from '@/lib/source-url';

/**
 * The copy stored with the installed source shows offline; the listing's icon covers a source
 * installed before its repository published one. A Suwayomi source has no record and brings
 * its own icon from that server.
 */
export const sourceIconOf = (
  source: DisplaySource,
  record?: InstalledExtension,
  listingIconUrl?: string | null,
) =>
  record?.icon_url
    ? buildInstalledExtensionIconUrl(record.id)
    : sourceIconUrl(listingIconUrl ?? source.icon_url);

export const sourceWebsiteOf = (source: DisplaySource, record?: InstalledExtension) =>
  websiteUrl(record?.homepage) ??
  (isMangaDexSource(source.id) ? 'https://mangadex.org/' : websiteUrl(source.base_url));

export const sourceRatingOf = (source: DisplaySource, record?: InstalledExtension) =>
  record?.content_rating ?? (source.isNSFW ? 'nsfw' : null);
