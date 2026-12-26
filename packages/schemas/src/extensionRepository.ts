import { z } from 'zod';

const httpUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .url()
  .refine((value) => /^https?:\/\//i.test(value), 'URL must use http or https');

export const addExtensionRepositoryBodySchema = z.object({
  url: httpUrlSchema,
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
  acknowledge_unsigned: z.boolean().optional(),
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
  entry_url: httpUrlSchema,
  base_url: httpUrlSchema,
  allowed_hosts: z.array(allowedHostSchema).min(1).max(20),
  isNSFW: z.boolean(),

  /** Defaults to `isNSFW`-derived rating when omitted by older repositories. */
  content_rating: z.enum(['safe', 'mixed', 'nsfw']).optional(),

  // Duplicated from CONTENT_KIND_VALUES in @projekt-manga/types; this package doesn't depend on it.
  /** Defaults to `manga` when omitted. */
  kind: z.enum(['manga', 'anime']).optional(),

  description: z.string().trim().max(200).optional(),
  homepage: httpUrlSchema.optional(),
  icon_url: httpUrlSchema.optional(),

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
      website: httpUrlSchema.optional(),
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
        name: z.string().min(1).max(255),
        pkg: z.string().min(1).max(255),
        apk: z.string().min(1).max(512),
      })
      .passthrough(),
  )
  .min(1)
  .max(10_000);

export interface NormalizedApkEntry {
  name: string;
  pkg: string;
  apk: string;
  apk_url?: string;
  icon_url?: string;
  version?: string | number;
  lang?: string;
  nsfw?: boolean | number;
  [key: string]: unknown;
}

export interface ParsedApkRepositoryIndex {
  format: 'mihon' | 'aniyomi';
  entries: NormalizedApkEntry[];
  repository: {
    name: string | null;
    badge_label: string | null;
    description: string | null;
    website: string | null;
  };
}

export const apkIndexFormat = (entries: Array<{ pkg: string }>): 'mihon' | 'aniyomi' =>
  entries.some((entry) => entry.pkg.includes('.animeextension.')) ? 'aniyomi' : 'mihon';

function inferV2Lang(entry: Record<string, unknown>, pkg: string): string {
  const sources = Array.isArray(entry.sources) ? entry.sources : [];
  const langs = new Set<string>();
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    const rec = src as Record<string, unknown>;
    const lang =
      typeof rec.language === 'string'
        ? rec.language
        : typeof rec.lang === 'string'
          ? rec.lang
          : '';
    if (lang.trim()) langs.add(lang.trim());
  }
  if (langs.size === 1) return [...langs][0]!;
  if (langs.size > 1) return 'all';
  const parts = pkg.split('.');
  if (parts.length >= 6 && (parts[3] === 'extension' || parts[3] === 'animeextension')) {
    return parts[4]!;
  }
  return 'all';
}

/**
 * Parses either a classic v1 Mihon/Aniyomi JSON array (`index.min.json`) or a v2
 * Keiyoushi/Mihon object index (`{ name, badgeLabel, extensionList: { extensions: [...] } }`).
 */
export function parseApkRepositoryIndex(input: unknown): ParsedApkRepositoryIndex | null {
  if (Array.isArray(input)) {
    const parsed = apkRepositoryIndexSchema.safeParse(input);
    if (!parsed.success) return null;
    return {
      format: apkIndexFormat(parsed.data),
      entries: parsed.data as NormalizedApkEntry[],
      repository: { name: null, badge_label: null, description: null, website: null },
    };
  }
  if (!input || typeof input !== 'object') return null;
  const root = input as Record<string, unknown>;
  const extList = root.extensionList;
  if (!extList || typeof extList !== 'object') return null;
  const rawExtensions = (extList as Record<string, unknown>).extensions;
  if (!Array.isArray(rawExtensions)) return null;

  const entries: NormalizedApkEntry[] = [];
  for (const raw of rawExtensions.slice(0, 10_000)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const pkg = String(item.packageName ?? item.pkg ?? '')
      .trim()
      .slice(0, 255);
    const name = String(item.name ?? '')
      .trim()
      .slice(0, 255);
    const resources =
      item.resources && typeof item.resources === 'object'
        ? (item.resources as Record<string, unknown>)
        : null;
    const apkUrl = typeof resources?.apkUrl === 'string' ? resources.apkUrl.trim() : '';
    if (!pkg || !name || apkUrl.length > 2048 || !/^https?:\/\//i.test(apkUrl)) continue;
    let apkFile = `${pkg}.apk`;
    try {
      const seg = new URL(apkUrl).pathname.split('/').filter(Boolean).pop();
      if (seg && seg.length <= 512) apkFile = seg;
    } catch {
      // Keep fallback filename
    }
    const iconUrl =
      typeof resources?.iconUrl === 'string' &&
      resources.iconUrl.trim().length <= 2048 &&
      /^https?:\/\//i.test(resources.iconUrl.trim())
        ? resources.iconUrl.trim()
        : undefined;
    const version = String(item.versionName ?? item.version ?? '').slice(0, 100);
    const nsfw =
      String(item.contentWarning ?? '').toUpperCase() === 'CONTENT_WARNING_NSFW' ||
      item.nsfw === true ||
      item.nsfw === 1;
    entries.push({
      pkg,
      name,
      apk: apkFile,
      apk_url: apkUrl,
      ...(iconUrl ? { icon_url: iconUrl } : {}),
      version,
      lang: inferV2Lang(item, pkg),
      nsfw,
    });
  }
  if (entries.length === 0) return null;

  const contact =
    root.contact && typeof root.contact === 'object'
      ? (root.contact as Record<string, unknown>)
      : null;
  const website =
    typeof contact?.website === 'string' && /^https?:\/\//i.test(contact.website.trim())
      ? contact.website.trim()
      : null;

  return {
    format: apkIndexFormat(entries),
    entries,
    repository: {
      name: typeof root.name === 'string' && root.name.trim() ? root.name.trim() : null,
      badge_label:
        typeof root.badgeLabel === 'string' && root.badgeLabel.trim()
          ? root.badgeLabel.trim()
          : null,
      description: null,
      website,
    },
  };
}
