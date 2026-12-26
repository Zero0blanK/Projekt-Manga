import { z } from 'zod';

/** Languages a page can be translated into from Japanese, by both supported services. */
export const translateTargets = [
  'en',
  'es',
  'fr',
  'de',
  'it',
  'pt',
  'id',
  'ru',
  'zh',
  'ko',
] as const;
export const translateTargetSchema = z.enum(translateTargets);
export type TranslateTarget = z.infer<typeof translateTargetSchema>;

/**
 * The text of one page's speech bubbles, read on the device, to translate from Japanese.
 * `context` is the end of the previous page, in reading order: models that read a page as a
 * whole use it for who is speaking; the others ignore it.
 */
export const translateBodySchema = z
  .object({
    texts: z.array(z.string().trim().min(1).max(2000)).min(1).max(60),
    target: translateTargetSchema,
    context: z.array(z.string().trim().min(1).max(2000)).max(8).optional(),
  })
  .strict();
export type TranslateBody = z.infer<typeof translateBodySchema>;

/** The models local translation can run, smallest first. */
export const translationModelIds = [
  'fugumt-fp32',
  'plamo-3-translate-0.8b',
  'hy-mt3-1.8b',
  'hy-mt3-7b',
] as const;
export const translationModelIdSchema = z.enum(translationModelIds);
export type TranslationModelId = z.infer<typeof translationModelIdSchema>;

/** Where the llama.cpp models run: the GPU when it fits (auto), or always one or the other. */
export const translationAccelerators = ['auto', 'gpu', 'cpu'] as const;
export const translationAcceleratorSchema = z.enum(translationAccelerators);
export type TranslationAccelerator = z.infer<typeof translationAcceleratorSchema>;

/** Choosing local translation's model, or where it runs. */
export const localTranslationConfigBodySchema = z
  .object({
    model: translationModelIdSchema.optional(),
    accelerator: translationAcceleratorSchema.optional(),
  })
  .strict()
  .refine((body) => body.model || body.accelerator, { message: 'Send a model or accelerator' });
export type LocalTranslationConfigBody = z.infer<typeof localTranslationConfigBodySchema>;

/** A chapter's translations are kept under "ch:<source>:<manga>:<chapter key>" or "local:<archive>". */
const savedScopeSchema = z.string().trim().min(1).max(400);
/** A page in it: "p" and its number. */
const savedPageSchema = z.string().regex(/^p\d{1,5}$/);
const fraction = z.number().min(0).max(1);

/** Saving one page's translation: where each line goes, and the Japanese it came from. */
export const savePageTranslationBodySchema = z
  .object({
    scope: savedScopeSchema,
    page: savedPageSchema,
    target: translateTargetSchema,
    model: z.string().trim().min(1).max(100),
    regions: z
      .array(
        z
          .object({
            text: z.string().max(4000),
            x: fraction,
            y: fraction,
            w: fraction,
            h: fraction,
          })
          .strict(),
      )
      .max(60),
    sourceTexts: z.array(z.string().max(2000)).max(60),
    shown: z.boolean(),
  })
  .strict();
export type SavePageTranslationBody = z.infer<typeof savePageTranslationBodySchema>;

export const savedTranslationsQuerySchema = z
  .object({ scope: savedScopeSchema, target: translateTargetSchema })
  .strict();
export type SavedTranslationsQuery = z.infer<typeof savedTranslationsQuerySchema>;

/** Show original / Show translation on a saved page. */
export const savedTranslationVisibilityBodySchema = z
  .object({
    scope: savedScopeSchema,
    page: savedPageSchema,
    target: translateTargetSchema,
    shown: z.boolean(),
  })
  .strict();
export type SavedTranslationVisibilityBody = z.infer<typeof savedTranslationVisibilityBodySchema>;

/** Clearing saved translations: one page, a chapter, or (neither) all of them. */
export const clearSavedTranslationsQuerySchema = z
  .object({ scope: savedScopeSchema.optional(), page: savedPageSchema.optional() })
  .strict()
  .refine((query) => !query.page || query.scope, { message: 'A page needs its scope' });
export type ClearSavedTranslationsQuery = z.infer<typeof clearSavedTranslationsQuerySchema>;

/** Which model to download or delete; left out, the active one (or, deleting, all of them). */
export const localTranslationModelBodySchema = z
  .object({ model: translationModelIdSchema.optional() })
  .strict();
export type LocalTranslationModelBody = z.infer<typeof localTranslationModelBodySchema>;

/** A bubble image is cropped and downscaled on the device; the model reads it at 224px. */
export const TRANSLATE_READ_MAX_IMAGE_BYTES = 256 * 1024;

/**
 * One page's speech bubbles, cropped on the device, for the server to read the Japanese in
 * (local translation's manga-ocr). PNG, JPEG or WebP, base64.
 */
export const translateReadBodySchema = z
  .object({
    images: z
      .array(
        z
          .string()
          .min(1)
          .max(Math.ceil(TRANSLATE_READ_MAX_IMAGE_BYTES / 3) * 4)
          .regex(/^[A-Za-z0-9+/]+={0,2}$/),
      )
      .min(1)
      .max(60),
  })
  .strict();
export type TranslateReadBody = z.infer<typeof translateReadBodySchema>;

/** A whole page, downscaled on the device: the detector reads it at 640px. */
export const TRANSLATE_PAGE_MAX_IMAGE_BYTES = 3 * 1024 * 1024;

/** One whole page, for the server to find the text on and read it (JPEG, PNG or WebP). */
export const translatePageBodySchema = z
  .object({
    image: z
      .string()
      .min(1)
      .max(Math.ceil(TRANSLATE_PAGE_MAX_IMAGE_BYTES / 3) * 4)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();
export type TranslatePageBody = z.infer<typeof translatePageBodySchema>;

export const translateProviders = ['libretranslate', 'deepl'] as const;
export const translateProviderSchema = z.enum(translateProviders);
export type TranslateProvider = z.infer<typeof translateProviderSchema>;

/**
 * Saving a reader's own translation service. `api_key` is write-only: leaving it out keeps
 * the saved key, `clear_api_key` removes it. The key is never sent back.
 */
export const translateSettingsBodySchema = z
  .object({
    provider: translateProviderSchema,
    url: z
      .string()
      .trim()
      .max(500)
      .url()
      .refine((value) => /^https?:\/\//i.test(value), 'Use an http or https URL')
      .refine((value) => {
        try {
          const parsed = new URL(value);
          return !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
        } catch {
          return false;
        }
      }, 'Use the service URL alone, without credentials or a query')
      .optional(),
    api_key: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .regex(/^[\x21-\x7e]+$/, 'An API key is printable characters without spaces')
      .optional(),
    clear_api_key: z.boolean().optional(),
  })
  .strict()
  .refine((body) => !(body.api_key && body.clear_api_key), {
    message: 'Send a new key or clear it, not both',
  });
export type TranslateSettingsBody = z.infer<typeof translateSettingsBodySchema>;
