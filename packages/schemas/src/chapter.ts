import { z } from 'zod';

/** Partial chapter metadata; `id` is the source's chapter key, not a stored row id. */
export const chapterMetaSchema = z.object({
  id: z.string().max(512).optional(),
  name: z.string().max(500).optional(),
  url: z.string().max(2048).optional(),
  chapter_number: z.number().finite().optional(),
  scanlator: z.string().max(255).optional(),
  last_page_read: z.number().int().nonnegative().optional(),
  page_count: z.number().int().nonnegative().optional(),
  release_date: z.string().max(100).optional(),
  source: z.string().max(255).optional(),
  pages: z
    .array(
      z.object({
        index: z.number().int().nonnegative(),
        image_url: z.string().max(2048),
      }),
    )
    .max(2000)
    .optional(),
  language: z.string().max(32).optional(),
});
export type ChapterMetaBody = z.infer<typeof chapterMetaSchema>;

/** Episode playback position in whole seconds (max 24h), paired with chapter metadata. */
export const episodePositionBodySchema = chapterMetaSchema.and(
  z.object({
    position_sec: z.number().int().nonnegative().max(86400),
    duration_sec: z.number().int().positive().max(86400).optional(),
  }),
);
export type EpisodePositionBody = z.infer<typeof episodePositionBodySchema>;

export const chaptersBulkBodySchema = z.object({
  chapters: z.array(chapterMetaSchema).max(5000).optional(),
  source_manga_id: z.string().min(1).optional(),
  /** Fallback manga metadata for history rows when no `manga` row exists. */
  title: z.string().max(1000).optional(),
  thumbnail_url: z.string().optional(),
});
export type ChaptersBulkBody = z.infer<typeof chaptersBulkBodySchema>;

/** Chapter read before any stored list had it; `id` is the source's key within `source` + `manga_slug`. */
export const addChapterAsHistoryBodySchema = z.object({
  id: z.string().min(1, 'id is required').max(512),
  source: z.string().min(1).max(255),
  manga_slug: z.string().min(1).max(512),
  name: z.string().max(500).default(''),
  url: z.string().max(2048).default(''),
  chapter_number: z.number().finite().default(0),
  scanlator: z.string().max(255).optional(),
  last_page_read: z.number().int().nonnegative().default(0),
  page_count: z.number().int().nonnegative().optional(),
  release_date: z.string().max(100).default(''),
  language: z.string().max(32).optional(),
  pages: z.array(z.any()).max(2000).default([]),
});
export type AddChapterAsHistoryBody = z.infer<typeof addChapterAsHistoryBodySchema>;
