import { z } from 'zod';

export const addHistoryBodySchema = z.object({
  source: z.string().min(1),
  manga_id: z.string().optional(),
  manga_slug: z.string().min(1),
  source_manga_id: z.string().min(1).optional(),
  title: z.string().max(1000).optional(),
  /** The source's own id for the chapter, within `source` + `manga_slug`. */
  source_chapter_key: z.string().min(1).max(512).optional(),
  /** What clients from before keys send: the chapter's row id on this server. */
  chapter_id: z.string().min(1).max(512).optional(),
  thumbnail_url: z.string().optional(),
  pages_read: z.number().int().nonnegative().default(1),
  time_read: z.number().int().nonnegative().optional(),
});
export type AddHistoryBody = z.infer<typeof addHistoryBodySchema>;

export const bulkDeleteHistoryBodySchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(1000),
});
export type BulkDeleteHistoryBody = z.infer<typeof bulkDeleteHistoryBodySchema>;
