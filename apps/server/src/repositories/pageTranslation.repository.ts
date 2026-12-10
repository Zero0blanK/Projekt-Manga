import type {
  ClearSavedTranslationsQuery,
  SavePageTranslationBody,
  SavedTranslationVisibilityBody,
} from '@projekt-manga/schemas';
import type { SavedPageTranslation } from '@projekt-manga/types';
import prisma from '../configs/prisma.config.js';

/**
 * Saved page translations (Reader › Translate page), one row per page and language for each
 * identity: the anonymous library ("local") or an account ("user:<id>"). Each identity keeps
 * its most recent pages, up to MAX_PAGES.
 */

const MAX_PAGES = 10_000;

const ownerKey = (user_id: string | null) => (user_id ? `user:${user_id}` : 'local');

function parse<T>(json: string, fallback: T): T {
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

async function list(
  user_id: string | null,
  scope: string,
  target: string,
): Promise<SavedPageTranslation[]> {
  const rows = await prisma.page_translation.findMany({
    where: { owner_key: ownerKey(user_id), scope_key: scope, target },
  });
  return rows.map((row) => ({
    page: row.page_key,
    target: row.target,
    model: row.model,
    regions: parse(row.regions_json, []),
    sourceTexts: parse(row.source_texts_json, []),
    shown: row.shown,
    updatedAt: row.updated_at.toISOString(),
  }));
}

async function save(user_id: string | null, body: SavePageTranslationBody): Promise<void> {
  const owner_key = ownerKey(user_id);
  const data = {
    model: body.model,
    regions_json: JSON.stringify(body.regions),
    source_texts_json: JSON.stringify(body.sourceTexts),
    shown: body.shown,
  };
  await prisma.page_translation.upsert({
    where: {
      owner_key_scope_key_page_key_target: {
        owner_key,
        scope_key: body.scope,
        page_key: body.page,
        target: body.target,
      },
    },
    create: {
      owner_key,
      user_id,
      scope_key: body.scope,
      page_key: body.page,
      target: body.target,
      ...data,
    },
    update: data,
  });
  // The oldest pages go once there are too many.
  const stale = await prisma.page_translation.findMany({
    where: { owner_key },
    orderBy: { updated_at: 'desc' },
    skip: MAX_PAGES,
    select: { id: true },
  });
  if (stale.length) {
    await prisma.page_translation.deleteMany({ where: { id: { in: stale.map((row) => row.id) } } });
  }
}

/** Show original / Show translation; false when the page isn't saved. */
async function setShown(
  user_id: string | null,
  body: SavedTranslationVisibilityBody,
): Promise<boolean> {
  const { count } = await prisma.page_translation.updateMany({
    where: {
      owner_key: ownerKey(user_id),
      scope_key: body.scope,
      page_key: body.page,
      target: body.target,
    },
    data: { shown: body.shown },
  });
  return count > 0;
}

async function clear(user_id: string | null, query: ClearSavedTranslationsQuery): Promise<number> {
  const { count } = await prisma.page_translation.deleteMany({
    where: {
      owner_key: ownerKey(user_id),
      ...(query.scope ? { scope_key: query.scope } : {}),
      ...(query.page ? { page_key: query.page } : {}),
    },
  });
  return count;
}

const count = (user_id: string | null) =>
  prisma.page_translation.count({ where: { owner_key: ownerKey(user_id) } });

const pageTranslationRepository = { list, save, setShown, clear, count };

export default pageTranslationRepository;
