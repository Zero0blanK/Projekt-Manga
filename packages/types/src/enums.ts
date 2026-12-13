/** Persisted string enums (stored as `String` in SQLite); renaming values requires a data migration. */
export const MANGA_STATUS_VALUES = [
  'ONGOING',
  'COMPLETED',
  'HIATUS',
  'CANCELLED',
  'UNKNOWN',
] as const;
export type MangaStatus = (typeof MANGA_STATUS_VALUES)[number];

export const DOWNLOAD_STATUS_VALUES = [
  'PENDING',
  'PAUSED',
  'IN_PROGRESS',
  'COMPLETED',
  'FAILED',
] as const;
export type DownloadStatus = (typeof DOWNLOAD_STATUS_VALUES)[number];

export const SHELF_STATUS_VALUES = ['READING', 'COMPLETED', 'ON_HOLD', 'PLAN', 'DROPPED'] as const;
export type ShelfStatus = (typeof SHELF_STATUS_VALUES)[number];

export const UPDATE_LOG_KIND_VALUES = ['NEW_CHAPTER', 'ERROR'] as const;
export type UpdateLogKind = (typeof UPDATE_LOG_KIND_VALUES)[number];

export const DEVICE_PLATFORM_VALUES = ['WEB', 'DESKTOP'] as const;
export type DevicePlatform = (typeof DEVICE_PLATFORM_VALUES)[number];

export const TRACKER_SERVICE_VALUES = [
  'ANILIST',
  'MYANIMELIST',
  'KITSU',
  'MANGAUPDATES',
  'SHIKIMORI',
  'BANGUMI',
  'KOMGA',
  'KAVITA',
] as const;
export type TrackerService = (typeof TRACKER_SERVICE_VALUES)[number];

export const NOTIFICATION_CHANNEL_KIND_VALUES = ['ntfy', 'discord', 'telegram', 'webhook'] as const;
export type NotificationChannelKind = (typeof NOTIFICATION_CHANNEL_KIND_VALUES)[number];

export const CONTENT_KIND_VALUES = ['manga', 'anime'] as const;
export type ContentKind = (typeof CONTENT_KIND_VALUES)[number];

export const TRANSLATE_PROVIDER_VALUES = ['libretranslate', 'deepl'] as const;
export type TranslateProvider = (typeof TRANSLATE_PROVIDER_VALUES)[number];

function isMember<T extends readonly string[]>(values: T, value: unknown): value is T[number] {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

export const isMangaStatus = (v: unknown): v is MangaStatus => isMember(MANGA_STATUS_VALUES, v);
export const isDownloadStatus = (v: unknown): v is DownloadStatus =>
  isMember(DOWNLOAD_STATUS_VALUES, v);
export const isShelfStatus = (v: unknown): v is ShelfStatus => isMember(SHELF_STATUS_VALUES, v);
export const isUpdateLogKind = (v: unknown): v is UpdateLogKind =>
  isMember(UPDATE_LOG_KIND_VALUES, v);
export const isDevicePlatform = (v: unknown): v is DevicePlatform =>
  isMember(DEVICE_PLATFORM_VALUES, v);
export const isTrackerService = (v: unknown): v is TrackerService =>
  isMember(TRACKER_SERVICE_VALUES, v);
export const isContentKind = (v: unknown): v is ContentKind => isMember(CONTENT_KIND_VALUES, v);

/** An episode counts as watched once this much of it has played: the credits and the next
 * episode preview usually fill the rest. The server marks it watched; the player drops its
 * download on leaving it. */
export const EPISODE_WATCHED_FRACTION = 0.9;
