import { cookies } from 'next/headers';
import { getMangaDetailsById, ApiError, type MangaChapterRecord } from '@projekt-manga/api-client';
import { SESSION_COOKIE_NAME } from '@projekt-manga/types';
import { fromMangaDetails, type Manga } from './manga-data';

/** Node fetch does not inherit the browser's session cookie during server rendering. */
export async function getRequestMangaWithChapters(
  id: string,
): Promise<{ manga: Manga; chapters: MangaChapterRecord[] } | null> {
  const sessionToken = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  try {
    const details = await getMangaDetailsById(id, undefined, sessionToken);
    return { manga: fromMangaDetails(details), chapters: details.chapters ?? [] };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export async function getRequestManga(id: string): Promise<Manga | null> {
  return (await getRequestMangaWithChapters(id))?.manga ?? null;
}
