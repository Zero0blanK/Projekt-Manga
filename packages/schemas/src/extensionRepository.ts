import { z } from 'zod';

export const addExtensionRepositoryBodySchema = z.object({
  url: z.string().trim().url(),
});
export type AddExtensionRepositoryBody = z.infer<typeof addExtensionRepositoryBodySchema>;

export const installExtensionBodySchema = z.object({
  repository_id: z.string().min(1),
  source_key: z.string().min(1),
  /** Confirms the caller knows this repository is not signed by a trusted key. */
  acknowledge_unsigned: z.boolean().optional(),
});
export const installAnimeExtensionBodySchema = z.object({
  repository_id: z.string().min(1).max(64),
  pkg: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]*([.][A-Za-z0-9_]+)+$/)
    .max(255),
});
export type InstallAnimeExtensionBody = z.infer<typeof installAnimeExtensionBodySchema>;

/** Prefix of the 409 message returned when an install needs `acknowledge_unsigned`. */
export const UNSIGNED_REPOSITORY_ERROR = 'Unsigned repository';
export type InstallExtensionBody = z.infer<typeof installExtensionBodySchema>;

/** Highest repository `format_version` this app supports; higher versions are rejected. */
export const SUPPORTED_INDEX_FORMAT_VERSION = 1;

/** Highest `@projekt-manga/types` `Source` contract version this app supports. */
export const SUPPORTED_EXTENSION_API_VERSION = 1;

const allowedHostSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(253)
  .refine(
    (h) =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(h) &&
      !h.endsWith('.localhost') &&
      !/^\d+(?:\.\d+){3}$/.test(h),
    'Allowed host must be a valid public domain name (no wildcards, single labels, or IP literals)',
  );

export const extensionListingEntrySchema = z.object({
  source_key: z.string().trim().min(1).max(100),
  /** Language editions belonging to the same source, scoped to their repository. */
  family_key: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,99}$/)
    .optional(),
  name: z.string().trim().min(1).max(255),
  lang: z.string().trim().min(1).max(20),
  version: z.string().trim().min(1).max(50),
  entry_url: z.string().trim().url(),
  base_url: z.string().trim().url(),
  allowed_hosts: z.array(allowedHostSchema).min(1).max(20),
  isNSFW: z.boolean(),

  /** Defaults to `isNSFW`-derived rating when omitted by older repositories. */
  content_rating: z.enum(['safe', 'mixed', 'nsfw']).optional(),

  // Duplicated from CONTENT_KIND_VALUES in @projekt-manga/types; this package doesn't depend on it.
  /** Defaults to `manga` when omitted. */
  kind: z.enum(['manga', 'anime']).optional(),

  description: z.string().trim().max(200).optional(),
  homepage: z.string().trim().url().optional(),
  icon_url: z.string().trim().url().optional(),

  /** Extension contract version; omitted means 1. */
  api_version: z.number().int().positive().optional(),

  /** `major*1e6 + minor*1e3 + patch` for version ordering; falls back to parsing `version`. */
  version_code: z.number().int().nonnegative().optional(),

  /** Integrity digest and byte size for the bundle at `entry_url`. */
  bundle: z
    .object({
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      size: z.number().int().positive(),
    })
    .optional(),

  /** Expiration timestamp for signed listings to prevent replay of old versions. */
  expires_at: z.string().datetime({ offset: true }).optional(),

  /** Ed25519 signature over the canonical listing envelope (see docs/extension-repository.md). */
  signature: z
    .object({
      algorithm: z.literal('ed25519'),
      key_id: z.string().trim().min(1).max(100),
      value: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
    })
    .optional(),
});
export type ExtensionListingEntry = z.infer<typeof extensionListingEntrySchema>;

export const extensionRepositoryIndexSchema = z.object({
  /** Defaults to 1 when omitted by older repositories. */
  format_version: z.number().int().positive().optional(),

  repository: z
    .object({
      name: z.string().trim().min(1).max(255),
      badge_label: z.string().trim().max(6).optional(),
      description: z.string().trim().max(500).optional(),
      website: z.string().trim().url().optional(),
    })
    .optional(),

  sources: z.array(extensionListingEntrySchema).max(200),
});
export type ExtensionRepositoryIndex = z.infer<typeof extensionRepositoryIndexSchema>;

export const EXTENSION_REPOSITORY_FORMATS = ['projekt', 'mihon', 'aniyomi'] as const;
export type ExtensionRepositoryFormat = (typeof EXTENSION_REPOSITORY_FORMATS)[number];

/** Loose schema for Mihon/Aniyomi `index.min.json` arrays; the extension engine validates details. */
export const apkRepositoryIndexSchema = z
  .array(
    z
      .object({
        name: z.string().min(1),
        pkg: z.string().min(1),
        apk: z.string().min(1),
      })
      .passthrough(),
  )
  .min(1);

export const apkIndexFormat = (entries: Array<{ pkg: string }>): 'mihon' | 'aniyomi' =>
  entries.some((entry) => entry.pkg.includes('.animeextension.')) ? 'aniyomi' : 'mihon';
