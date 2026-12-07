import { z } from 'zod';
import { CONTENT_KIND_VALUES } from '@projekt-manga/types';

export const torrentIndexerFormatSchema = z.enum(['torznab', 'rss']);
export type TorrentIndexerFormatInput = z.infer<typeof torrentIndexerFormatSchema>;

export const torrentHttpUrlSchema = z
  .string()
  .trim()
  .max(1000)
  .url('Use a valid http or https URL')
  .refine((value) => /^https?:\/\//i.test(value), 'Use an http or https URL');

/**
 * TorrServer base URL. Empty string disables TorrServer; non-empty values must be a plain
 * http(s) origin/path without embedded credentials, query string, or fragment.
 */
export const torrServerUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine((value) => {
    if (value === '') return true;
    try {
      const parsed = new URL(value);
      return (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        !parsed.username &&
        !parsed.password &&
        !parsed.search &&
        !parsed.hash
      );
    } catch {
      return false;
    }
  }, 'Use a plain http or https server URL without credentials or a query string');

export const torrentIndexerParamsSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'Invalid torrent indexer id'),
});
export type TorrentIndexerParams = z.infer<typeof torrentIndexerParamsSchema>;

export const createTorrentIndexerBodySchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(120),
    url: torrentHttpUrlSchema,
    format: torrentIndexerFormatSchema.optional().default('torznab'),
    kind: z.enum(CONTENT_KIND_VALUES).optional().default('anime'),
    lang: z.string().trim().min(1).max(20).optional().default('en'),
    isNSFW: z.boolean().optional().default(false),
    enabled: z.boolean().optional().default(true),
    api_key: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .regex(/^[^\r\n]*$/, 'API key cannot contain a line break')
      .optional(),
  })
  .strict();
export type CreateTorrentIndexerBody = z.input<typeof createTorrentIndexerBodySchema>;
export type CreateTorrentIndexerParsed = z.infer<typeof createTorrentIndexerBodySchema>;

export const updateTorrentIndexerBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    url: torrentHttpUrlSchema.optional(),
    format: torrentIndexerFormatSchema.optional(),
    kind: z.enum(CONTENT_KIND_VALUES).optional(),
    lang: z.string().trim().min(1).max(20).optional(),
    isNSFW: z.boolean().optional(),
    enabled: z.boolean().optional(),
    api_key: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .regex(/^[^\r\n]*$/, 'API key cannot contain a line break')
      .optional(),
    clear_api_key: z.boolean().optional(),
  })
  .strict()
  .refine((body) => !(body.api_key && body.clear_api_key), {
    message: 'Send a new API key or clear it, not both',
  });
export type UpdateTorrentIndexerBody = z.infer<typeof updateTorrentIndexerBodySchema>;

export const updateTorrentSettingsBodySchema = z
  .object({
    torrserver_url: torrServerUrlSchema.optional(),
    username: z
      .string()
      .trim()
      .max(200)
      .regex(/^[^:\r\n]*$/, 'A username cannot contain a colon or a line break')
      .nullable()
      .optional(),
    password: z
      .string()
      .min(1)
      .max(500)
      .regex(/^[^\r\n]*$/, 'A password cannot contain a line break')
      .optional(),
    clear_password: z.boolean().optional(),
    allow_local_indexers: z.boolean().optional(),
  })
  .strict()
  .refine((body) => !(body.password && body.clear_password), {
    message: 'Send a new password or clear it, not both',
  });
export type UpdateTorrentSettingsBody = z.infer<typeof updateTorrentSettingsBodySchema>;

export const resolveTorrentBodySchema = z
  .object({
    magnet: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      .refine((value) => value.toLowerCase().startsWith('magnet:?'), 'Must be a magnet URI')
      .optional(),
    torrentUrl: torrentHttpUrlSchema.optional(),
    title: z.string().trim().max(1000).optional(),
  })
  .strict()
  .refine((body) => Boolean(body.magnet || body.torrentUrl), {
    message: 'Provide either a magnet URI or a torrentUrl',
  });
export type ResolveTorrentBody = z.infer<typeof resolveTorrentBodySchema>;

export const torrentStreamParamsSchema = z.object({
  hash: z.string().regex(/^[a-fA-F0-9]{40}$/, 'Invalid torrent info hash'),
  index: z.string().regex(/^\d{1,6}$/, 'Invalid file index'),
});
export type TorrentStreamParams = z.infer<typeof torrentStreamParamsSchema>;

export const torrentStreamQuerySchema = z.object({
  t: z.string().min(1).max(4096),
  audio: z.enum(['compat']).optional(),
});
export type TorrentStreamQuery = z.infer<typeof torrentStreamQuerySchema>;
