import { z } from 'zod';
import {
  sortBySchema,
  sortOrderSchema,
  limitQuerySchema,
  offsetQuerySchema,
} from './pagination.js';

export const getMangaQuerySchema = z.object({
  sortBy: sortBySchema,
  sortOrder: sortOrderSchema,
  limit: limitQuerySchema,
  offset: offsetQuerySchema,
});
export type GetMangaQuery = z.infer<typeof getMangaQuerySchema>;

// Defaults fill omitted Chapters fields so parsed output satisfies AddMangaPayload directly.
const addMangaChapterSchema = z.object({
  id: z.string().min(1).max(512),
  url: z.string().max(2048).default(''),
  name: z.string().max(500).default(''),
  scanlator: z.string().max(255).optional(),
  chapter_number: z.number().finite(),
  last_page_read: z.number().int().nonnegative().default(0),
  release_date: z.string().max(100).default(''),
  page_count: z.number().int().nonnegative().optional(),
  language: z.string().max(32).optional(),
  pages: z.array(z.any()).max(2000).default([]),
});

export const addMangaBodySchema = z.object({
  source: z.string().min(1).max(255),
  title: z.string().trim().min(1).max(1000),
  slug: z.string().min(1).max(512),
  author: z.string().min(1).max(255).default('Unknown'),
  thumbnail_url: z.string().max(2048).default(''),
  artist: z.string().max(255).optional(),
  description: z.string().max(50_000),
  genres: z.string().max(5_000),
  status: z.string().max(64).default('UNKNOWN'),
  rating: z.number().finite().optional(),
  in_library: z.boolean().optional(),
  chapters: z.array(addMangaChapterSchema).max(10_000).default([]),
});
export type AddMangaBody = z.infer<typeof addMangaBodySchema>;

export const updateLibraryMembershipBodySchema = z.object({
  in_library: z.boolean(),
});
export type UpdateLibraryMembershipBody = z.infer<typeof updateLibraryMembershipBodySchema>;

/** Migrates reading state from the path parameter manga to `to_manga_id` (both must already exist). */
export const migrateMangaBodySchema = z.object({
  to_manga_id: z.string().min(1),
  /** Remove the source entry from the library after migration (default true). */
  remove_old: z.boolean().optional().default(true),
  /** Re-point history rows to `to_manga_id` (default true). */
  move_history: z.boolean().optional().default(true),
});
export type MigrateMangaBody = z.infer<typeof migrateMangaBodySchema>;

// Keep in sync with MANGA_STATUS_VALUES in @projekt-manga/types.
export const mangaStatusSchema = z.enum(['ONGOING', 'COMPLETED', 'HIATUS', 'CANCELLED', 'UNKNOWN']);

/** Per-reader title overrides; omitted fields stay unchanged and `null` clears back to the source value. */
export const updateMangaOverrideBodySchema = z
  .object({
    title: z.string().trim().min(1).max(1000).nullable().optional(),
    author: z.string().trim().min(1).max(255).nullable().optional(),
    description: z.string().max(20_000).nullable().optional(),
    status: mangaStatusSchema.nullable().optional(),
    /** Picked AniList id; 0 disables AniList, null resets to automatic. */
    anilist_id: z.number().int().min(0).max(2_147_483_647).nullable().optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'Nothing to change',
  });
export type UpdateMangaOverrideBody = z.infer<typeof updateMangaOverrideBodySchema>;

export const createMangaLinkBodySchema = z
  .object({ linked_manga_id: z.string().trim().min(1).max(512) })
  .strict();
export type CreateMangaLinkBody = z.infer<typeof createMangaLinkBodySchema>;

export const reorderMangaLinksBodySchema = z
  .object({ link_ids: z.array(z.string().min(1).max(64)).min(1).max(20) })
  .strict();
export type ReorderMangaLinksBody = z.infer<typeof reorderMangaLinksBodySchema>;

/** Maximum raw cover image size in bytes before base64 encoding. */
export const MANGA_COVER_MAX_BYTES = 5 * 1024 * 1024;

export const MANGA_COVER_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
] as const;

/** Custom cover upload encoded as base64 inside JSON (server rejects non-JSON writes). */
export const uploadMangaCoverBodySchema = z
  .object({
    mime: z.enum(MANGA_COVER_MIME_TYPES),
    data: z
      .string()
      .min(1)
      .max(Math.ceil(MANGA_COVER_MAX_BYTES / 3) * 4)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();
export type UploadMangaCoverBody = z.infer<typeof uploadMangaCoverBodySchema>;
