import { z } from 'zod';
import { CONTENT_KIND_VALUES } from '@projekt-manga/types';

export const contentKindSchema = z.enum(CONTENT_KIND_VALUES);

export const categoryCreateBodySchema = z.object({
  category_name: z.string().trim().min(1, 'category_name is required').max(100),
  kind: contentKindSchema,
});
export type CategoryCreateBody = z.infer<typeof categoryCreateBodySchema>;

export const categoryNameBodySchema = z.object({
  category_name: z.string().trim().min(1, 'category_name is required').max(100),
});
export type CategoryNameBody = z.infer<typeof categoryNameBodySchema>;

export const categoryQuerySchema = z.object({
  kind: contentKindSchema.optional(),
});
export type CategoryQuery = z.infer<typeof categoryQuerySchema>;

/** Categories a device or backup held locally, added to the caller's own list. */
export const categoryImportBodySchema = z.object({
  categories: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(100),
        kind: contentKindSchema.default('manga'),
        manga_ids: z.array(z.string().min(1).max(100)).max(20000),
      }),
    )
    .max(500),
});
export type CategoryImportBody = z.infer<typeof categoryImportBodySchema>;
