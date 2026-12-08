import { z } from 'zod';
import { sourceCursorSchema } from './source.js';
import { separateChapterDates } from './chapterDates.js';

// Accepts numbers and numeric strings without coercing null/""/[] to 0.
const looseNumber = z.union([
  z.number().finite(),
  z
    .string()
    .trim()
    .regex(/^-?\d+(\.\d+)?$/)
    .transform(Number),
]);

export const sourceMangaSchema = z
  .object({
    id: z.string().min(1),
    slug: z.string().min(1),
    title: z.string().min(1),
    source: z.string().optional().default(''),
    thumbnail_url: z.string().optional().default(''),
  })
  .passthrough();

export const sourcePageSchema = z
  .object({
    index: looseNumber,
    image_url: z.string().nullish(),
  })
  .passthrough()
  // Keep `image_url` as a present key (`string | undefined`) to satisfy `Page.image_url`.
  .transform((page) => ({ ...page, image_url: page.image_url ?? undefined }));

export const sourceChapterSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().optional().default(''),
    url: z.string().optional().default(''),
    chapter_number: looseNumber,
    scanlator: z.string().optional(),
    is_read: z.boolean().optional(),
    is_bookmark: z.boolean().optional(),
    last_page_read: looseNumber.optional().default(0),
    fetched_at: z.string().optional(),
    release_date: z.string().optional().default(''),
    page_count: looseNumber.optional(),
    language: z.string().optional(),
    pages: z.array(sourcePageSchema).optional().default([]),
  })
  .passthrough();

export const sourceMangaDetailsSchema = sourceMangaSchema
  .extend({
    url: z.string().optional().catch(undefined),
    author: z.union([z.array(z.string()), z.string().transform((s) => [s])]).optional(),
    artist: z.union([z.array(z.string()), z.string().transform((s) => [s])]).optional(),
    groups: z.union([z.array(z.string()), z.string().transform((s) => [s])]).optional(),
    description: z.string().optional().default(''),
    genres: z
      .union([z.array(z.string()), z.string().transform((s) => (s ? s.split(/\s*,\s*/) : []))])
      .optional()
      .default([]),
    status: z.string().optional().default(''),
    chapters: z
      .array(sourceChapterSchema)
      .optional()
      .default([])
      .transform((chapters) => separateChapterDates(chapters)),
  })
  .passthrough();

export const sourceMangaFilterSchema = z
  .object({
    label: z.string(),
    value: z.string(),
    type: z.enum(['input', 'select', 'checkbox', 'radio', 'multi', 'tri-state']),
    options: z.array(z.object({ label: z.string(), value: z.string() }).passthrough()).optional(),
  })
  .passthrough();

export const sourceMangaListSchema = z.array(sourceMangaSchema);
export const sourceCapabilitiesSchema = z.object({
  latest: z.boolean(),
  search: z.boolean(),
  filters: z.boolean(),
  languageFilter: z.boolean(),
  urlSearch: z.boolean(),
  nativePagination: z.boolean(),
});
export const sourceCataloguePageSchema = z
  .object({
    items: sourceMangaListSchema.max(200),
    hasMore: z.boolean(),
    nextCursor: sourceCursorSchema.optional(),
  })
  .superRefine((page, context) => {
    if (page.hasMore && (!page.items.length || !page.nextCursor)) {
      context.addIssue({ code: 'custom', message: 'A continuing page needs items and a cursor' });
    }
    if (!page.hasMore && page.nextCursor !== undefined) {
      context.addIssue({ code: 'custom', message: 'A terminal page cannot have a cursor' });
    }
  });
export const sourceChapterListSchema = z
  .array(sourceChapterSchema)
  .transform((chapters) => separateChapterDates(chapters));
export const sourceMangaFilterListSchema = z.array(sourceMangaFilterSchema);

export const sourceChapterPagesSchema = z
  .object({
    items: z.array(sourcePageSchema),
    total: looseNumber.optional(),
  })
  .passthrough()
  .transform((result) => ({ ...result, total: result.total ?? result.items.length }));

const httpUrl = z
  .string()
  .trim()
  .url()
  .refine((value) => /^https?:\/\//i.test(value), 'Only http(s) URLs are playable');

const signedTorrentStreamPath = z
  .string()
  .trim()
  .regex(
    /^\/api\/torrents\/stream\/[a-f0-9]{40}\/\d+\?t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
    'Invalid torrent stream path',
  );

export const MAX_EPISODE_STREAMS = 100;
export const MAX_EPISODE_SUBTITLES = 100;

export const sourceEpisodeStreamSchema = z.object({
  url: z.union([httpUrl, signedTorrentStreamPath]),
  type: z.enum(['hls', 'mp4']),
  quality: z.string().trim().max(120).optional().catch(undefined),
  headers: z.record(z.string(), z.string().max(2048)).optional().catch(undefined),
  audioTracks: z
    .array(
      z.object({
        url: httpUrl,
        lang: z.string().trim().min(1).max(60),
        headers: z.record(z.string(), z.string().max(2048)).optional().catch(undefined),
      }),
    )
    .max(20)
    .optional()
    .catch(undefined),
});

export const sourceEpisodeStreamsSchema = z.object({
  streams: z.array(sourceEpisodeStreamSchema).min(1).max(MAX_EPISODE_STREAMS),
  subtitles: z
    .array(
      z.object({
        url: httpUrl,
        lang: z.string().trim().min(1).max(60),
        format: z.enum(['vtt', 'srt']),
        headers: z.record(z.string(), z.string().max(2048)).optional().catch(undefined),
      }),
    )
    .max(MAX_EPISODE_SUBTITLES)
    .optional()
    .catch(undefined),
});

export type SourceMangaOutput = z.infer<typeof sourceMangaSchema>;
export type SourceMangaDetailsOutput = z.infer<typeof sourceMangaDetailsSchema>;
export type SourceChapterOutput = z.infer<typeof sourceChapterSchema>;
