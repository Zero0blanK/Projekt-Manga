import { z } from 'zod';

export const updateLogQuerySchema = z.object({
  // Above the usual page limit: one failing source writes a row per title on every check,
  // and the log page folds those together.
  limit: z.coerce.number().int().positive().max(500).optional(),
});
export type UpdateLogQuery = z.infer<typeof updateLogQuerySchema>;
