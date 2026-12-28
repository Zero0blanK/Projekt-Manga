import type {
  ContentKind,
  DevicePlatform,
  NotificationChannelKind,
  ShelfStatus,
  TrackerService,
  TranslateProvider,
  UpdateLogKind,
} from './enums.js';
import type { Chapters } from './extension.js';
import type { RestoreState } from './restore.js';

export interface PublicUser {
  id: string;
  email: string;
  display_name: string | null;
  created_at: string;
}

export interface RegisterPayload {
  email: string;
  password: string;
  display_name?: string;
}

export interface LoginPayload {
  email: string;
  password: string;
}

export interface CacheSyncResult {
  updated: boolean;
  cached?: boolean;
  hostedUrl?: string;
  sha256?: string;
}

export interface CacheStatus {
  exists: boolean;
  manga_id: string;
  thumbnail_url: string;
  sha256_url: string;
}

export interface Category {
  id: string;
  name: string;
  kind: ContentKind;
  created_at: string;
  updated_at: string;
}

export interface CategoryWithMembers {
  id: string;
  name: string;
  kind: ContentKind;
  manga_ids: string[];
}

/** Chapter payloads use the source's key (`source_chapter_key`) as `id`, never a stored row id. */
export type ChapterBulkPayload = Partial<Chapters> & { source?: string };

export type ChapterProgressMeta = Partial<Chapters> & { source: string };

export interface UpdateResult {
  count: number;
}

export interface BulkMarkResult {
  count: number;
  failed_source_chapter_keys: string[];
}

export interface ChapterProgress {
  last_page_read: number;
  is_read: boolean;
  /** Episodes only. */
  last_position_sec?: number;
  duration_sec?: number | null;
}

export interface ChapterReadStatus {
  is_read: boolean;
}

export interface RecentChapter extends MangaChapterRecord {
  manga: {
    id: string;
    slug: string;
    title: string;
    thumbnail_url: string;
    source?: string;
    kind?: ContentKind;
  };
}

/** Fallback manga metadata for history rows when no library row exists. */
export interface BulkMarkMangaMeta {
  /** Used by desktop's local chapter/history rows; ignored by the server schema. */
  manga_id?: string;
  source_manga_id?: string;
  title?: string;
  thumbnail_url?: string;
}

export interface InitiateDownloadChapter {
  /** Source's own id for the chapter (`source_chapter_key`). */
  id: string;
  name?: string;
  chapter_number: number;
}

export interface InitiateDownloadInput {
  sourceId: string;
  mangaSlug: string;
  mangaTitle: string;
  chapter: InitiateDownloadChapter;
  downloadPath?: string;
}

export interface InitiateDownloadResult {
  id: string;
  status: string;
  progress: number;
  message: string;
}

export interface DownloadStatusResponse {
  id: string;
  status: string;
  mangaTitle: string;
  chapterTitle: string;
  filePath: string;
  completedAt: string | null;
}

export interface DownloadSummary {
  id: string;
  manga_id: string;
  chapter_id: string;
  /** Source's own id for the chapter. */
  source_chapter_key: string;
  source_id: string;
  mangaSlug: string;
  status: string;
  mangaTitle: string;
  /** `manga` or `anime`; a download of an `anime` title is an episode. */
  kind: ContentKind;
  /** Where this account got to in it. */
  is_read: boolean;
  last_page_read: number;
  last_position_sec: number;
  duration_sec: number | null;
  chapterTitle: string;
  chapterNumber: number;
  pages_total: number;
  pages_downloaded: number;
  current_page: number;
  filePath: string;
  downloaded_path: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface DownloadStats {
  total: number;
  completed: number;
  inProgress: number;
  failed: number;
  totalSize: number;
  /** Disk use of finished downloads, by kind of title. */
  sizeByKind?: Partial<Record<ContentKind, number>>;
  storageLimit: number;
  /** How many downloads run side by side. */
  atOnce: number;
  freeBytes: number | null;
}

export interface OrphanedDownloadFolder {
  id: string;
  title: string;
  chapterFolder: string;
  pageCount: number;
  sizeBytes: number;
  modifiedAt: string;
}

/** Restore status for an untracked download folder; `needs-source` means an unkeyed folder needs its source installed first. */
export type RestorableTitleStatus =
  'ready' | 'needs-source' | 'not-found' | 'lookup-failed' | 'nothing-to-restore';

export interface RestorableTitle {
  /** Stable across scans of the same folder. */
  id: string;
  source: string;
  sourceName: string | null;
  title: string;
  thumbnailUrl: string | null;
  folder: string;
  status: RestorableTitleStatus;
  chapters: {
    ready: number;
    incomplete: number;
    alreadyInApp: number;
    /** Lacks recorded identity and was not found on the source. */
    unmatched: number;
  };
  sizeBytes: number;
}

export interface DownloadRestoreScan {
  roots: string[];
  titles: RestorableTitle[];
  restorableChapters: number;
}

export interface DownloadRestoreResult {
  restored: number;
  /** Chapters relinked to existing records. */
  relinked: number;
  titles: { id: string; mangaId: string; title: string }[];
}

export interface DownloadedPage {
  index: number;
  retryable: boolean;
}

export interface DownloadWorkerStatus {
  queueLength: number;
  activeDownloads: number;
  pausedDownloads: number;
  maxConcurrent: number;
  threadCount: number;
}

export interface DownloadProgressEvent {
  downloadId: string;
  currentPage: number;
  totalPages: number;
  pagesDownloaded: number;
}

export interface ExtensionRepository {
  id: string;
  url: string;
  name: string | null;
  badge_label: string | null;
  description: string | null;
  website: string | null;
  added_at: string;
  last_fetched_at: string | null;
  enabled: boolean;
  /** Defaults to `projekt` on older servers. */
  format?: 'projekt' | 'mihon' | 'aniyomi';
}

export interface InstalledExtension {
  id: string;
  repository_id: string;
  source_key: string;
  name: string;
  lang: string;
  base_url: string;
  is_nsfw: boolean;
  /** `safe` | `mixed` | `nsfw`; null on older installs (falls back to `is_nsfw`). */
  content_rating: string | null;
  allowed_hosts: string[];
  version: string;
  api_version: number;
  version_code: number | null;
  entry_url: string;
  description: string | null;
  homepage: string | null;
  icon_url: string | null;
  source_code_hash: string;
  installed_at: string;
  updated_at: string;
  enabled: boolean;
}

export interface HealthStatus {
  status: string;
  timestamp: string;
  endpoints: string[];
}

/** Subset of GET /api/health/scraper; `recentBans` entries are intentionally opaque. */
export interface ScraperHealth {
  available?: boolean;
  reason?: string;
  enabled: boolean;
  proxy: {
    totalProxies: number;
    healthyProxies: number;
    coolingDownProxies: number;
  };
  detection?: Record<string, unknown>;
  htmlCache: {
    hits: number;
    misses: number;
  };
  recentBans: unknown[];
  userAgent: {
    usingRemoteProfile: boolean;
    profileCount: number;
  };
  circuitBreakers?: Array<{
    source: string;
    consecutiveFailures: number;
    isOpen: boolean;
    openRemainingMs: number;
  }>;
}

export interface ServerDiagnosticEvent {
  at: string;
  level: 'info' | 'warn' | 'error';
  area: 'api' | 'download' | 'restore' | 'sync';
  event: string;
  requestId: string | null;
  jobId: string | null;
  code: string | null;
  counts: Record<string, number>;
}

/** Admin-only GET /api/health/runtime payload; counts are null if a table was unreadable. */
export interface ServerRuntimeDiagnostics {
  node: string;
  platform: string;
  nodeEnv: string | null;
  uptimeSeconds: number;
  memoryMb: { rss: number; heapUsed: number; heapTotal: number };
  features: {
    adminToken: boolean;
    tokenEncryptionKey: boolean;
    clientUrl: boolean;
    trustProxy: boolean;
    translate: string | null;
  };
  migrations: { applied: number; latest: string | null; failed: number } | null;
  counts: Record<string, number | null>;
  downloads: Record<string, number> | null;
}

export interface HistoryEntry {
  id: string;
  source: string;
  manga_id?: string;
  in_library?: boolean;
  manga_slug: string;
  source_manga_id?: string;
  /** Absent on pre-anime responses (defaults to `manga`). */
  kind?: ContentKind;
  /** Stored chapter row id. */
  chapter_id?: string;
  /** Source-scoped chapter key. */
  source_chapter_key?: string;
  pages_read: number;
  time_read: number;
  last_read: string;
  read_at: string;
  title?: string;
  thumbnail_url?: string;
  chapter_number?: number;
  name?: string;
  is_read?: boolean;
  last_page_read: number;
  /** Episodes only. */
  last_position_sec?: number;
  duration_sec?: number | null;
  page_count: number;
}

export interface HistoryRecord {
  id: string;
  source: string;
  manga_id: string | null;
  manga_slug: string;
  source_manga_id?: string | null;
  chapter_id: string | null;
  thumbnail_url: string | null;
  read_at: string;
  last_read: string;
  pages_read: number;
  time_read: number;
}

export interface HistoryByMangaSlugEntry extends HistoryRecord {
  chapter: {
    id: string;
    source_chapter_key: string;
    chapter_number: number;
    name: string | null;
    is_read: boolean;
    last_page_read: number;
    page_count: number | null;
  } | null;
}

export interface LibraryState {
  manga_id: string;
  is_bookmarked: boolean;
  shelf_status: ShelfStatus | null;
  /** Personal rating, 0–100 (omitted on anonymous/no-account paths). */
  score?: number | null;
  notification_read: boolean;
  created_at: string;
  updated_at: string;
}

export interface UpdateLibraryStatePayload {
  is_bookmarked?: boolean;
  shelf_status?: ShelfStatus | null;
  score?: number | null;
  notification_read?: boolean;
}

export interface ReleaseEstimate {
  manga_id: string;
  interval_days: number;
  next_expected_at: string;
  last_chapter_at: string;
}

export interface Manga {
  id: string;
  /** False for shadow rows backing source previews or downloads. */
  in_library: boolean;
  slug: string;
  title: string;
  author: string;
  source: string;
  thumbnail_url: string;
  /** Absent on pre-anime responses (defaults to `manga`). */
  kind?: ContentKind;
  cache?: { sha256_url: string } | null;
  /** Reader's local edits merged into the fields above; null if none, absent on unmerged desktop DB reads. */
  override?: MangaOverride | null;
  created_at: string;
  updated_at: string;
}

/** Reader's local edits; null fields fall back to source values. */
export interface MangaOverride {
  title: string | null;
  author: string | null;
  description: string | null;
  status: string | null;
  /** True when a custom cover exists at /cache/thumbnail/:id. */
  has_cover: boolean;
  /** Picked AniList id; 0 disables AniList, null/absent uses automatic matching. */
  anilist_id?: number | null;
  updated_at: string;
  original: {
    title: string;
    author: string;
    description: string | null;
    status: string | null;
  };
}

export type MangaOverrideRecord = Omit<MangaOverride, 'original'> & { manga_id: string };

/** Omit a field to keep it; pass null to clear back to the source value. */
export interface UpdateMangaOverridePayload {
  title?: string | null;
  author?: string | null;
  description?: string | null;
  status?: string | null;
  anilist_id?: number | null;
}

export interface MangaDetailSummary {
  status: string;
  genres: string;
  description: string;
  /** Null when omitted by source; treat legacy "Unknown" DB defaults as unset. */
  artist: string | null;
  rating: number | null;
}

export interface MangaListItem extends Manga {
  chapter_count: number;
  latest_chapter_date: string | null;
  unread_count: number;
  /** Populated by GET /manga; omitted by GET /manga/category/:id. */
  manga_detail?: MangaDetailSummary | null;
}

/** Stored chapter: `id` is the app row id for reads, while `source_chapter_key` is the source-scoped id for writes. */
export interface MangaChapterRecord {
  id: string;
  source: string;
  manga_slug: string;
  source_chapter_key: string;
  manga_id: string | null;
  url: string;
  name: string | null;
  scanlator: string | null;
  is_read: boolean;
  is_bookmark: boolean;
  chapter_number: number;
  last_page_read: number;
  /** Episodes only. */
  last_position_sec?: number;
  duration_sec?: number | null;
  page_count: number | null;
  fetched_at: string | null;
  release_date: string | null;
  created_at: string;
  updated_at: string;
}

export interface MangaWithDetails extends Manga {
  status: string;
  genres: string;
  description: string;
  rating: number | null;
  artist: string | null;
  chapters: MangaChapterRecord[];
}

export interface MangaCategoryLink {
  manga_id: string;
  category_id: string;
}

export interface MigrationSummary {
  /** Furthest chapter number read on the old entry, or 0. */
  progress: number;
  chapters_marked: number;
  categories_moved: number;
  history_moved: number;
  state_copied: boolean;
  old_entry_removed: boolean;
}

export interface MigrateMangaOptions {
  /** Remove the old entry from the library after migration (defaults to true server-side). */
  remove_old?: boolean;
  /** Re-point history rows to the new entry (defaults to true server-side). */
  move_history?: boolean;
}

export interface LinkedTitle {
  id: string;
  title: string;
  author: string;
  slug: string;
  source: string;
  thumbnail_url: string;
}

/** Primary library entry (`primary_id`) and linked source entries in fallback order. */
export interface MangaLinkGroup {
  primary_id: string;
  links: Array<{ id: string; priority: number; linked: LinkedTitle }>;
}

/** Alert destination without secrets (only the host/destination is exposed). */
export interface NotificationChannel {
  id: string;
  kind: NotificationChannelKind;
  name: string;
  enabled: boolean;
  destination: string;
  last_sent_at: string | null;
  last_error: string | null;
}

export type RestoreJob = {
  id: string;
  state: RestoreState;
  result: { restoredManga: number; restoredProgress: number; restoredHistory: number } | null;
  progress: { phase: string; completed: number; total: number } | null;
};

export type RestorePreview = {
  matchingTitles: number;
  addedTitles: number;
  importedTitles: number;
  catalogRowsUpdated: number;
  catalogUpdateExamples: string[];
  retainedHistory: number;
  addedHistory: number;
};

export interface SourceSummary {
  id: string;
  name: string;
  lang: string;
  base_url: string;
  isNSFW: boolean;
  /** Defaults to `extension` when omitted by older servers. */
  provider?: 'extension' | 'suwayomi' | 'anime-engine' | 'torrent';
  /** Absent means `manga`. */
  kind?: ContentKind;
  icon_url?: string | null;
  /** Repository index URL for Suwayomi sources, when reported. */
  repo?: string | null;
}

export interface SourceOperationHealth {
  lastAttemptAt: string;
  lastSuccessAt: string | null;
  lastErrorCode: string | null;
  retryAfterAt: string | null;
}

export interface SourceHealth {
  sourceId: string;
  browse: SourceOperationHealth | null;
  update: SourceOperationHealth | null;
}

export interface FetchMangaUpdatesResult {
  newChapters: number;
  /** Absent on older servers. */
  newChapterList?: Array<{
    source_chapter_key: string;
    chapter_number: number;
    name: string | null;
  }>;
  /** Non-new chapter changes (relinked, updated, or removed); absent on older servers. */
  changedChapters?: number;
  thumbnail_url: string;
  /** Only `true` indicates a failed check; omitted on older servers. */
  failed?: boolean;
  /** Failure reason (e.g. CHALLENGE_REQUIRED); omitted on older servers. */
  errorCode?: string;
}

export interface CheckLibraryUpdatesResult {
  failed: number;
  checked: number;
  mangaWithNewChapters: number;
  totalNewChapters: number;
}

export interface SourceUrlKeys {
  /** False if the source cannot map external backup URLs. */
  supported: boolean;
  /** Title slugs parallel to requested manga URLs (null if unrecognised). */
  manga: Array<string | null>;
  /** Chapter keys parallel to requested chapter URLs (null if unrecognised). */
  chapters: Array<string | null>;
}

/** Host Suwayomi settings; password is redacted to `has_password`. */
export interface SuwayomiSettings {
  mode: SuwayomiMode;
  enabled: boolean;
  url: string;
  username: string | null;
  has_password: boolean;
  /** False if the saved password can no longer be decrypted. */
  password_readable: boolean;
}

export type SuwayomiMode = 'built-in' | 'external' | 'off';

export interface EngineDownloadProgress {
  step: 'runtime' | 'server' | 'flaresolverr' | 'verifying' | 'unpacking' | 'finishing';
  received: number;
  total: number | null;
}

export interface ExtensionEngineStatus {
  state: 'not-installed' | 'downloading' | 'stopped' | 'starting' | 'running' | 'error';
  /** Whether a Java runtime is published for this platform. */
  supported: boolean;
  installed: { server: string; runtime: string } | null;
  download: EngineDownloadProgress | null;
  /** Available updates; `flareSolverr` is omitted on older servers. */
  update: { server: string; runtime: string; flareSolverr?: string | null } | null;
  error: string | null;
  /** Tail of engine output on failure. */
  lastLines: string[];
  diskBytes: number;
  memoryMb: number | null;
  startWithServer: boolean | null;
  autoUpdate?: boolean | null;
  licenses: ReadonlyArray<{ name: string; license: string; url: string }>;
  /** FlareSolverr sidecar status. */
  cloudflareBypass: {
    supported: boolean;
    installed: string | null;
    enabled?: boolean;
    autoUpdate?: boolean | null;
    running: boolean;
    error: string | null;
    downloadBytes: number | null;
    license: { name: string; license: string; url: string };
  };
}

export interface SuwayomiConnectionTest {
  name: string;
  version: string;
  sources: number;
}

export type ExtensionLifecycleStatus =
  'available' | 'installed' | 'update' | 'orphaned' | 'obsolete' | 'incompatible';

export interface ExtensionSubSourceInfo {
  id: string;
  name: string;
  lang: string;
  base_url?: string | null;
  is_nsfw?: boolean;
}

export interface SuwayomiExtension {
  pkg_name: string;
  name: string;
  lang: string;
  version: string;
  icon_url: string | null;
  is_nsfw: boolean;
  installed: boolean;
  has_update: boolean;
  obsolete: boolean;
  repo: string | null;
  /** Version currently installed locally, when installed. */
  installed_version?: string | null;
  /** Latest version offered by an active repository, when available. */
  available_version?: string | null;
  /** Resolved lifecycle state computed by the server. */
  status?: ExtensionLifecycleStatus;
  /** Installed locally, all active repositories loaded cleanly, and none list this package. */
  orphaned?: boolean;
  /** Installed locally, missing from the current listing, but at least one repository failed to load. */
  repo_offline?: boolean;
  /** Extension's runtime API version is outside the engine's supported range. */
  incompatible?: boolean;
  /** Extension originates from an unsigned repository without cryptographic verification. */
  unverified?: boolean;
  /** Number of sub-sources bundled inside this extension package. */
  source_count?: number;
  /** Sub-source metadata for the extension details drawer. */
  sources?: ExtensionSubSourceInfo[];
  /** Originating repository URL recorded when the extension was installed. */
  installed_repo?: string | null;
  /** Additional repositories that also publish this same package ID. */
  duplicate_repos?: string[];
}

export interface SyncPullResult {
  generation: number;
  server_time: string;
  next_since: string;
  has_more: boolean;
  library: {
    id: string;
    user_id: string;
    manga_id: string;
    deleted_at: string | null;
    updated_at: string;
  }[];
  manga_state: {
    id: string;
    user_id: string;
    manga_id: string;
    is_bookmarked: boolean;
    shelf_status: string | null;
    notification_read: boolean;
    updated_at: string;
  }[];
  chapter_state: {
    id: string;
    user_id: string;
    source: string;
    manga_slug: string;
    source_chapter_key: string;
    is_read: boolean;
    is_bookmark: boolean;
    last_page_read: number;
    updated_at: string;
  }[];
  manga_category: {
    id: string;
    user_id: string;
    manga_id: string;
    category_id: string;
    deleted_at: string | null;
    updated_at: string;
  }[];
  history: {
    id: string;
    source: string;
    manga_id: string | null;
    manga_slug: string;
    title: string | null;
    thumbnail_url: string | null;
    source_chapter_key: string | null;
    read_at: string;
    last_read: string;
    pages_read: number;
    time_read: number;
    deleted_at: string | null;
  }[];
  categories: { id: string; name: string; kind: ContentKind }[];
}

/** `failed` lists row ids that could not be applied without aborting the rest of the batch. */
export interface DomainPushResult {
  applied: number;
  failed: string[];
}

export interface SyncPushResult {
  library: DomainPushResult;
  manga_state: DomainPushResult;
  chapter_state: DomainPushResult;
  manga_category: DomainPushResult;
  history: DomainPushResult;
}

export type TrackerName = TrackerService;

export type TrackerAuthKind = 'oauth' | 'password' | 'api_key';

export interface TrackerAvailability {
  tracker: TrackerName;
  label: string;
  auth_kind: TrackerAuthKind;
  /** False when required server configuration is missing. */
  available: boolean;
  /** Omitted on older servers (manga only). */
  supported_kinds?: ContentKind[];
}

export interface ConnectedTracker {
  tracker: TrackerName;
  tracker_username: string;
  connected_at: string;
}

export interface TrackerSearchResult {
  tracker_media_id: string;
  title: string;
  cover_image_url: string | null;
  /** What the tracker says about the entry; absent or null when it doesn't. */
  format?: string | null;
  status?: string | null;
  start_year?: number | null;
  /** Chapters, or episodes for anime. */
  total_units?: number | null;
  /** The newest one out, while the total isn't known. */
  latest_unit?: number | null;
}

export interface TrackerLink {
  id: string;
  user_id: string;
  manga_id: string;
  tracker: TrackerName;
  tracker_media_id: string;
  sync_enabled: boolean;
  last_synced_at: string | null;
}

export interface TrackerEntry {
  tracker: TrackerName;
  label: string;
  linked: boolean;
  tracker_media_id: string | null;
  shelf_status: ShelfStatus | null;
  progress: number | null;
  /** 0–100. */
  score: number | null;
  error: string | null;
}

export interface TrackerSyncResult {
  checked: number;
  updated: number;
}

export interface TranslateStatus {
  enabled: boolean;
  /** `local` uses the server's built-in models (English only). */
  provider: TranslateProvider | 'local' | null;
  /** Omitted on older servers. */
  origin?: 'account' | 'server' | 'local' | null;
  /** Omitted on older servers. */
  server_configured?: boolean;
  source: 'ja';
}

/** A page's saved translation, as GET /translate/saved returns it. */
export interface SavedPageTranslation {
  /** "p" and the page number. */
  page: string;
  target: string;
  /** The model or service that translated it: local:<model id>, deepl or libretranslate. */
  model: string;
  regions: Array<{ text: string; x: number; y: number; w: number; h: number }>;
  sourceTexts: string[];
  shown: boolean;
  updatedAt: string;
}

export type LocalTranslationModelId =
  'fugumt-fp32' | 'plamo-3-translate-0.8b' | 'hy-mt3-1.8b' | 'hy-mt3-7b';

/** One model local translation can run, as Settings › Page translation lists it. */
export interface LocalTranslationModel {
  id: LocalTranslationModelId;
  name: string;
  /** Bytes to download for it, OCR and runtime included, when nothing is here yet. */
  size: number;
  license: string;
  /** Languages it translates Japanese into. */
  targets: readonly string[];
  installed: boolean;
  /** The one that suits this computer's memory and GPU best. */
  recommended: boolean;
  /** Present while this model is downloading. */
  downloading?: { downloaded: number; total: number };
}

/**
 * Local translation on the server. `state`, `size` and `targets` are the active model's;
 * the rest are omitted by older servers.
 */
export type LocalTranslationStatus =
  | { enabled: false }
  | ({
      enabled: true;
      size: number;
      targets: readonly string[];
      activeModel?: LocalTranslationModelId;
      accelerator?: 'auto' | 'gpu' | 'cpu';
      models?: LocalTranslationModel[];
      hardware?: { ramBytes: number; gpus: Array<{ name: string; vramBytes: number }> };
    } & (
      | { state: 'missing' }
      | { state: 'downloading'; downloaded: number; total: number }
      | { state: 'ready' }
      | { state: 'error'; message: string }
    ));

/** Reader's translation settings; API key is redacted to `has_key`. */
export interface TranslateSettings {
  provider: TranslateProvider;
  url: string | null;
  has_key: boolean;
  /** False if the saved key can no longer be decrypted. */
  key_readable: boolean;
  updated_at: string;
}

export interface UpdateLogEntry {
  id: string;
  source_id: string;
  manga_id: string | null;
  kind: UpdateLogKind;
  message: string;
  detail: string;
  created_at: string;
  manga: { id: string; slug: string; title: string; thumbnail_url: string } | null;
}

export interface DownloadedEpisodeMedia {
  chapterId: string;
  offline: true;
  remuxed: boolean;
  streams: Array<{
    url: string;
    type: 'hls' | 'mp4';
    quality?: string;
  }>;
  subtitles: Array<{
    url: string;
    lang: string;
    format: 'vtt';
  }>;
}

export type TorrentIndexerFormat = 'torznab' | 'rss';

export interface TorrentIndexer {
  id: string;
  name: string;
  url: string;
  format: TorrentIndexerFormat;
  kind: ContentKind;
  lang: string;
  isNSFW: boolean;
  enabled: boolean;
  has_api_key: boolean;
  created_at: string;
}

export interface TorrentSettings {
  /** Base URL of an optional TorrServer instance for sequential HTTP streaming. */
  torrserver_url: string;
  has_auth: boolean;
  username: string | null;
  allow_local_indexers: boolean;
}

export interface TorrentStatus {
  engine: 'torrserver' | 'unconfigured';
  connected: boolean;
  version: string | null;
  error: string | null;
  indexer_count: number;
  enabled_indexer_count: number;
}

export interface ResolvedTorrentFile {
  index: number;
  path: string;
  length: number;
  stream_url: string | null;
}

export interface ResolvedTorrent {
  info_hash: string;
  name: string;
  magnet: string;
  files: ResolvedTorrentFile[];
}

export interface AnimeMetadata {
  anilistId: number;
  malId?: number | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
  bannerImage?: string | null;
  coverImage?: string | null;
  description?: string | null;
  format?: string | null;
  status?: string | null;
  season?: string | null;
  seasonYear?: number | null;
  episodes?: number | null;
  duration?: number | null;
  averageScore?: number | null;
  studios: string[];
  genres: string[];
  nextAiringEpisode?: { episode: number; airingAt: number } | null;
  trailer?: { id: string; site: string } | null;
  /** Manga entries only. */
  chapters?: number | null;
  volumes?: number | null;
  /** ISO country code (JP, KR, CN, TW) distinguishing manga/manhwa/manhua. */
  countryOfOrigin?: string | null;
  startYear?: number | null;
  /** Manga only. */
  staff?: Array<{ name: string; role: string }>;
  synonyms?: string[];
  isAdult?: boolean | null;
  /** Populated for non-AniList fallbacks (`anilistId` is 0). */
  source?: { tracker: 'MANGAUPDATES' | 'KITSU'; name: string; url: string } | null;
}

export type TitleMetadata = AnimeMetadata;

export interface TitleRelation {
  anilistId: number;
  title: string;
  coverImage: string | null;
  format: string | null;
  type: 'ANIME' | 'MANGA';
  startYear: number | null;
  episodes: number | null;
  averageScore: number | null;
  /** AniList relation type (e.g. SEQUEL, ADAPTATION); null for recommendations. */
  relation: string | null;
  /** Marks the current title inside `seasons`. */
  current?: boolean;
}

export interface TitleRelations {
  /** Prequels and sequels of the same type, oldest first (includes current title). */
  seasons: TitleRelation[];
  related: TitleRelation[];
  recommendations: TitleRelation[];
  characters: TitleCharacter[];
}

export interface TitleCharacter {
  anilistId: number;
  name: string;
  image: string | null;
  role: 'MAIN' | 'SUPPORTING' | 'BACKGROUND';
}
