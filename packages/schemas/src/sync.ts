import { z } from 'zod';
import { CONTENT_KIND_VALUES } from '@projekt-manga/types';
import { SHELF_STATUSES } from './library.js';

const libraryRowSchema = z.object({
  manga_id: z.string().min(1),
  deleted_at: z.string().datetime().nullable(),
  updated_at: z.string().datetime(),
});

const mangaStateRowSchema = z.object({
  manga_id: z.string().min(1),
  is_bookmarked: z.boolean(),
  shelf_status: z.enum(SHELF_STATUSES).nullable(),
  score: z.number().int().min(0).max(100).nullable().optional(),
  notification_read: z.boolean(),
  updated_at: z.string().datetime(),
});

const chapterRef = {
  source: z.string().min(1).max(255),
  manga_slug: z.string().min(1).max(512),
  source_chapter_key: z.string().min(1).max(512),
};

const chapterStateFields = {
  is_read: z.boolean(),
  is_bookmark: z.boolean(),
  last_page_read: z.number().int().min(0),
  last_position_sec: z.number().int().min(0).optional(),
  updated_at: z.string().datetime(),
};

// Accept legacy `chapter_id` rows alongside `chapterRef` for older desktop clients.
const chapterStateRowSchema = z.union([
  z.object({ ...chapterRef, ...chapterStateFields }),
  z.object({ chapter_id: z.string().min(1).max(512), ...chapterStateFields }),
]);

// Categories are matched by name+kind because devices may create them locally before syncing.
const mangaCategoryRowSchema = z.object({
  manga_id: z.string().min(1),
  category_name: z.string().trim().min(1).max(255),
  category_kind: z.enum(CONTENT_KIND_VALUES).default('manga'),
  deleted_at: z.string().datetime().nullable(),
  updated_at: z.string().datetime(),
});

const historyRowSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  manga_id: z.string().min(1).nullable(),
  manga_slug: z.string().min(1),
  source_manga_id: z.string().min(1).nullable().optional(),
  title: z.string().max(1000).nullable(),
  thumbnail_url: z.string().nullable(),
  // Null for title-level entries; legacy clients send `chapter_id` instead.
  source_chapter_key: chapterRef.source_chapter_key.nullable().default(null),
  chapter_id: z.string().min(1).max(512).nullable().optional(),
  read_at: z.string().datetime(),
  last_read: z.string().datetime(),
  pages_read: z.number().int().min(0),
  time_read: z.number().int().min(0),
  deleted_at: z.string().datetime().nullable(),
});

export const syncPushBodySchema = z.object({
  generation: z.number().int().nonnegative().optional(),
  library: z.array(libraryRowSchema).max(1000).optional(),
  manga_state: z.array(mangaStateRowSchema).max(1000).optional(),
  chapter_state: z.array(chapterStateRowSchema).max(5000).optional(),
  manga_category: z.array(mangaCategoryRowSchema).max(1000).optional(),
  history: z.array(historyRowSchema).max(1000).optional(),
});
export type SyncPushBody = z.infer<typeof syncPushBodySchema>;

export const syncPullQuerySchema = z.object({
  since: z.union([z.string().datetime(), z.string().startsWith('v1.').max(4096)]).optional(),
});
export type SyncPullQuery = z.infer<typeof syncPullQuerySchema>;
