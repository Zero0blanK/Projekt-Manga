import categoryRepository, { type CategoryOwner } from '../repositories/category.repository.js';
import userMangaCategoryRepository from '../repositories/userMangaCategory.repository.js';
import mangaRepository from '../repositories/manga.repository.js';
import { NotFoundError, DuplicateResourceError, ValidationError } from '../utils/customErrors.js';
import type { CategoryImportBody } from '@projekt-manga/schemas';
import { isContentKind, type ContentKind } from '@projekt-manga/types';

const normalizeKind = (kind: string | null | undefined): ContentKind =>
  isContentKind(kind) ? kind : 'manga';

const getCategory = async (owner: CategoryOwner, kind?: ContentKind) => {
  const categories = await categoryRepository.getCategory(owner, kind);
  return categories.map((category) => ({ ...category, kind: normalizeKind(category.kind) }));
};

/** Another account's category reads as missing, so ids can't be probed. */
const getCategoryById = async (category_id: string, owner: CategoryOwner) => {
  const category = await categoryRepository.getCategoryById(category_id, owner);
  if (!category) {
    throw new NotFoundError('Category not found');
  }
  return { ...category, kind: normalizeKind(category.kind) };
};

const assertNameAvailable = async (
  category_name: string,
  kind: ContentKind,
  owner: CategoryOwner,
  renaming?: string,
) => {
  const existing = await categoryRepository.getCategoryByName(category_name, owner, kind);
  // A rename that only changes the case keeps the same key, and collides with itself.
  if (existing && existing.id !== renaming) {
    throw new DuplicateResourceError('Category with the same name already exists');
  }
};

const addCategory = async (category_name: string, kind: ContentKind, owner: CategoryOwner) => {
  await assertNameAvailable(category_name, kind, owner);
  const created = await categoryRepository.addCategory(category_name, owner, kind);
  return { ...created, kind: normalizeKind(created.kind) };
};

const updateCategory = async (category_id: string, category_name: string, owner: CategoryOwner) => {
  const existing = await getCategoryById(category_id, owner);
  await assertNameAvailable(category_name, existing.kind, owner, category_id);
  const updated = await categoryRepository.updateCategory(category_id, category_name);
  return { ...updated, kind: normalizeKind(updated.kind) };
};

const deleteCategory = async (category_id: string, owner: CategoryOwner) => {
  await getCategoryById(category_id, owner);
  return await categoryRepository.deleteCategory(category_id);
};

/** Every category the caller owns, with the titles in each: all the library needs. */
const getCategoryState = async (owner: CategoryOwner, kind?: ContentKind) => {
  const [categories, assignments] = await Promise.all([
    categoryRepository.getCategory(owner, kind),
    owner
      ? userMangaCategoryRepository.getForUser(owner)
      : categoryRepository.getAnonymousAssignments(),
  ]);
  const membersByCategory = new Map<string, string[]>();
  for (const { category_id, manga_id } of assignments) {
    const members = membersByCategory.get(category_id);
    if (members) members.push(manga_id);
    else membersByCategory.set(category_id, [manga_id]);
  }
  return categories.map((category) => ({
    id: category.id,
    name: category.name,
    kind: normalizeKind(category.kind),
    manga_ids: membersByCategory.get(category.id) ?? [],
  }));
};

const setMembership = async (
  category_id: string,
  manga_id: string,
  member: boolean,
  owner: CategoryOwner,
) => {
  const category = await getCategoryById(category_id, owner);
  if (member) {
    const manga = await mangaRepository.getMangaById(manga_id);
    if (!manga) {
      throw new NotFoundError('Manga not found');
    }
    const mangaKind = normalizeKind(manga.kind);
    if (mangaKind !== category.kind) {
      throw new ValidationError(
        `Cannot assign a ${mangaKind} title to a ${category.kind} category`,
      );
    }
  }
  if (owner) {
    await (member
      ? userMangaCategoryRepository.assign(owner, manga_id, category_id)
      : userMangaCategoryRepository.unassign(owner, manga_id, category_id));
  } else {
    await (member
      ? categoryRepository.assignAnonymous(manga_id, category_id)
      : categoryRepository.unassignAnonymous(manga_id, category_id));
  }
};

/** Adds categories a device or backup held locally. Additive by design: an existing name
 * is reused and titles this server doesn't know (or whose kind doesn't match the category)
 * are skipped, so a repeat is harmless. */
const importCategories = async (body: CategoryImportBody, owner: CategoryOwner) => {
  const knownKinds = await mangaRepository.getKindsByIds([
    ...new Set(body.categories.flatMap((category) => category.manga_ids)),
  ]);
  let imported = 0;
  for (const { name, kind = 'manga', manga_ids } of body.categories) {
    const category = await categoryRepository.findOrCreateByName(name, owner, kind);
    const categoryKind = normalizeKind(category.kind);
    for (const manga_id of manga_ids) {
      const mangaKind = knownKinds.get(manga_id);
      if (!mangaKind || mangaKind !== categoryKind) continue;
      await setMembership(category.id, manga_id, true, owner);
      imported++;
    }
  }
  return { categories: body.categories.length, assignments: imported };
};

const categoryService = {
  getCategory,
  getCategoryById,
  getCategoryState,
  addCategory,
  updateCategory,
  deleteCategory,
  setMembership,
  importCategories,
};

export default categoryService;
