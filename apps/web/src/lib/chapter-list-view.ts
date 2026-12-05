export type ChapterListView = 'list' | 'grid';

export const parseChapterListView = (raw: unknown): ChapterListView =>
  raw === 'grid' ? 'grid' : 'list';
