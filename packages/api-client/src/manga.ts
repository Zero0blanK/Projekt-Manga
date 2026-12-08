import type { GetMangaOptions, AddMangaPayload } from '@projekt-manga/types';
import { SESSION_COOKIE_NAME } from '@projekt-manga/types';
import { ApiError, fetchAllPages, request, type PageProgress } from './client.js';
import { withPendingProgress } from './progressOutbox.js';
import { localInvoke, usesLocalFirstData } from './runtime.js';
import type {
  Manga,
  MangaOverride,
  MangaOverrideRecord,
  UpdateMangaOverridePayload,
  MangaDetailSummary,
  MangaListItem,
  MangaChapterRecord,
  MangaWithDetails,
  MangaCategoryLink,
  MigrationSummary,
  MigrateMangaOptions,
  LinkedTitle,
  MangaLinkGroup,
} from '@projekt-manga/types';
export type {
  Manga,
  MangaOverride,
  MangaOverrideRecord,
  UpdateMangaOverridePayload,
  MangaDetailSummary,
  MangaListItem,
  MangaChapterRecord,
  MangaWithDetails,
  MangaCategoryLink,
  MigrationSummary,
  MigrateMangaOptions,
  LinkedTitle,
  MangaLinkGroup,
} from '@projekt-manga/types';

/** Server-only library listing (bypasses desktop local-first storage). */
export const getServerManga = (
  options: GetMangaOptions = {},
  signal?: AbortSignal,
  progress?: PageProgress<MangaListItem>,
) =>
  fetchAllPages(
    (page) =>
      request<MangaListItem[]>('/manga', {
        query: { sortBy: options.sortBy, sortOrder: options.sortOrder, ...page },
        signal,
      }),
    progress,
  );

export const getManga = async (
  options: GetMangaOptions = {},
  signal?: AbortSignal,
  progress?: PageProgress<MangaListItem>,
) => {
  if (await usesLocalFirstData()) {
    // localInvoke does not support AbortSignal or sort options.
    return localInvoke<MangaListItem[]>('manga', 'listLibrary');
  }
  return getServerManga(options, signal, progress);
};

export const getMangaById = (mangaId: string, signal?: AbortSignal) =>
  request<Manga | null>(`/manga/${encodeURIComponent(mangaId)}`, { signal });

export const getMangaDetailsById = async (
  mangaId: string,
  signal?: AbortSignal,
  sessionToken?: string,
) => {
  if (await usesLocalFirstData()) {
    return localInvoke<MangaWithDetails>('manga', 'getDetails', { mangaId });
  }
  const details = await request<MangaWithDetails>(`/manga/details/${encodeURIComponent(mangaId)}`, {
    signal,
    headers: sessionToken
      ? { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}` }
      : undefined,
    cache: 'no-store',
  });
  return details?.chapters
    ? {
        ...details,
        chapters: withPendingProgress(details.chapters, details.slug, details.source),
      }
    : details;
};

// Best-effort sync to desktop local DB after an authoritative HTTP write.
async function mirrorLibraryWrite(mangaId: string, inLibrary: boolean): Promise<boolean> {
  if (!(await usesLocalFirstData())) return true;
  try {
    if (inLibrary) {
      return await localInvoke<boolean>('manga', 'syncOne', { mangaId });
    } else {
      await localInvoke('manga', 'setInLibrary', { mangaId, inLibrary: false });
      return true;
    }
  } catch {
    // The server write may already have succeeded; callers must not report it as failed.
    return false;
  }
}

export const addManga = async (payload: AddMangaPayload) => {
  let created: Manga;
  try {
    created = await request<Manga>('/manga/add', { method: 'POST', body: payload });
  } catch (error) {
    // An earlier desktop add may have reached the server while its local mirror was
    // unavailable. Recover only when this exact source/slug is already in this library.
    if (
      !(error instanceof ApiError) ||
      error.status !== 409 ||
      payload.in_library === false ||
      !(await usesLocalFirstData())
    ) {
      throw error;
    }
    const existing = (await getServerManga()).find(
      (manga) => manga.source === payload.source && manga.slug === payload.slug,
    );
    if (!existing || !(await mirrorLibraryWrite(existing.id, true))) throw error;
    return existing;
  }
  // `in_library: false` is the shadow-row case (a preview download/read needs a manga_id
  // without the title joining the library), so it must not be mirrored as a member.
  if (payload.in_library !== false) {
    await mirrorLibraryWrite(created.id, true);
  }
  return created;
};

/** Toggles library membership without deleting the manga row or its chapters/history. */
export const setMangaInLibrary = async (mangaId: string, inLibrary: boolean) => {
  const updated = await request<Manga>(`/manga/${encodeURIComponent(mangaId)}/library`, {
    method: 'PATCH',
    body: { in_library: inLibrary },
  });
  await mirrorLibraryWrite(mangaId, inLibrary);
  return updated;
};

export const addMangaToCategory = (categoryId: string, mangaSlug: string) =>
  request<MangaCategoryLink>(
    `/manga/${encodeURIComponent(categoryId)}/${encodeURIComponent(mangaSlug)}/add`,
    { method: 'POST' },
  );

/** Migrates reading progress, shelf, rating, and categories from one existing manga row to another. */
export const migrateManga = (
  fromMangaId: string,
  toMangaId: string,
  options: MigrateMangaOptions = {},
) =>
  request<MigrationSummary>(`/manga/${encodeURIComponent(fromMangaId)}/migrate`, {
    method: 'POST',
    body: { to_manga_id: toMangaId, ...options },
  });

export const deleteManga = (mangaId: string) =>
  request<boolean>(`/manga/${encodeURIComponent(mangaId)}/delete`, { method: 'DELETE' });

export const getMangaByCategoryId = (
  categoryId: string,
  options: GetMangaOptions = {},
  signal?: AbortSignal,
) =>
  request<MangaListItem[]>(`/manga/category/${encodeURIComponent(categoryId)}`, {
    query: { sortBy: options.sortBy, sortOrder: options.sortOrder },
    signal,
  });

export const updateMangaOverride = (mangaId: string, payload: UpdateMangaOverridePayload) =>
  request<MangaOverrideRecord | null>(`/manga/${encodeURIComponent(mangaId)}/override`, {
    method: 'PATCH',
    body: payload,
  });

export const resetMangaOverride = (mangaId: string) =>
  request<null>(`/manga/${encodeURIComponent(mangaId)}/override`, { method: 'DELETE' });

const toBase64 = async (file: Blob) => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  // Chunked to avoid call-stack overflow on multi-megabyte covers.
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
};

/** Uploads a custom cover (JPEG, PNG, GIF, WebP, or AVIF, max 5 MB) as base64 JSON. */
export const uploadMangaCover = async (mangaId: string, file: Blob) =>
  request<MangaOverrideRecord | null>(`/manga/${encodeURIComponent(mangaId)}/override/cover`, {
    method: 'POST',
    body: { mime: file.type, data: await toBase64(file) },
    timeoutMs: 120_000,
  });

export const removeMangaCover = (mangaId: string) =>
  request<MangaOverrideRecord | null>(`/manga/${encodeURIComponent(mangaId)}/override/cover`, {
    method: 'DELETE',
  });

const linksPath = (mangaId: string) => `/manga/${encodeURIComponent(mangaId)}/links`;

export const getMangaLinks = (mangaId: string, signal?: AbortSignal) =>
  request<MangaLinkGroup>(linksPath(mangaId), { signal });

export const getAllMangaLinks = (signal?: AbortSignal) =>
  request<Array<{ primary_id: string; linked: LinkedTitle[] }>>('/manga/links/all', { signal });

export const linkMangaSource = (mangaId: string, linkedMangaId: string) =>
  request<MangaLinkGroup>(linksPath(mangaId), {
    method: 'POST',
    body: { linked_manga_id: linkedMangaId },
  });

export const reorderMangaLinks = (mangaId: string, linkIds: string[]) =>
  request<MangaLinkGroup>(`${linksPath(mangaId)}/order`, {
    method: 'PUT',
    body: { link_ids: linkIds },
  });

export const unlinkMangaSource = (mangaId: string, linkId: string) =>
  request<MangaLinkGroup>(`${linksPath(mangaId)}/${encodeURIComponent(linkId)}`, {
    method: 'DELETE',
  });
