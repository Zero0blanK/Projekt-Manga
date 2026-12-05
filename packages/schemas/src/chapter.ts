import { z } from 'zod';

/** Partial chapter metadata sent when a chapter may not exist in the DB yet — matches
 * apps/server's `Partial<Chapters> & { source?: string }`. All optional: only what's
 * present gets used to create the placeholder row (chapterRepository.resolveChapter
 * supplies its own defaults for anything missing). As in every chapter payload a client
 * sends, `id` is the source's own id for the chapter, not a stored row id. */
export const chapterMetaSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().optional(),
    url: z.string().optional(),
    chapter_number: z.number().optional(),
    scanlator: z.string().optional(),
    last_page_read: z.number().int().nonnegative().optional(),
    page_count: z.number().int().nonnegative().optional(),
    release_date: z.string().optional(),
    source: z.string().optional(),
  })
  // Passthrough so fields this schema doesn't enumerate (e.g. pages, language) still reach
  // ensureChapterExists as part of chapter_data, unvalidated — tightening this to .strict()
  // would silently drop them instead.
  .passthrough();
export type ChapterMetaBody = z.infer<typeof chapterMetaSchema>;

/** An episode's playback position, with the same chapter metadata as the page routes so a
 * first play can create the row. Whole seconds; a day bounds anything a player reports. */
export const episodePositionBodySchema = chapterMetaSchema.and(
  z.object({
    position_sec: z.number().int().nonnegative().max(86400),
    duration_sec: z.number().int().positive().max(86400).optional(),
  }),
);
export type EpisodePositionBody = z.infer<typeof episodePositionBodySchema>;

export const chaptersBulkBodySchema = z.object({
  // Each chapter is several writes, so this bounds how long one request holds SQLite's
  // single writer. Long enough for the longest-running titles.
  chapters: z.array(chapterMetaSchema).max(5000).optional(),
  source_manga_id: z.string().min(1).optional(),
  /** Manga-level display fields for the history rows this writes. Needed for titles read
   * straight from a source, which have no `manga` row to join a title/cover from — these
   * populate the existing `history.title` / `history.thumbnail_url` columns. Sent once
   * for the batch rather than repeated on every chapter. */
  // Capped at the length the column used to enforce itself. MariaDB's VARCHAR(255)
  // truncated or rejected an over-long title; SQLite's TEXT has no length limit at
  // all, so this schema is now the only thing keeping it bounded.
  title: z.string().max(255).optional(),
  thumbnail_url: z.string().optional(),
});
export type ChaptersBulkBody = z.infer<typeof chaptersBulkBodySchema>;

/** A chapter read before any stored list had it. `id` is the source's own id for the
 * chapter, which only names it within its title — hence `source` + `manga_slug`. */
export const addChapterAsHistoryBodySchema = z.object({
  id: z.string().min(1, 'id is required').max(512),
  source: z.string().min(1).max(255),
  manga_slug: z.string().min(1).max(512),
  name: z.string().default(''),
  url: z.string().default(''),
  chapter_number: z.number().default(0),
  scanlator: z.string().optional(),
  last_page_read: z.number().int().nonnegative().default(0),
  page_count: z.number().int().nonnegative().optional(),
  release_date: z.string().default(''),
  language: z.string().optional(),
  pages: z.array(z.any()).default([]),
});
export type AddChapterAsHistoryBody = z.infer<typeof addChapterAsHistoryBodySchema>;
