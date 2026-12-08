// `resolution-mode` is required: this package is Node16 CommonJS while api-client is ESM.
// Keep all imports type-only so api-client is not bundled into the main process.
import type {
  MangaListItem,
  MangaWithDetails,
  HistoryEntry,
} from '@projekt-manga/api-client' with { 'resolution-mode': 'import' };
import type { LocalMangaListItem, LocalMangaDetails, LocalHistoryEntry } from './local-store';

type AssertSatisfies<Contract, Actual extends Contract> = Actual;

// GET /manga always populates manga_detail, unlike GET /manga/category/:id.
type GetMangaListItem = Omit<MangaListItem, 'manga_detail'> & {
  manga_detail: NonNullable<MangaListItem['manga_detail']>;
};

export type LocalMangaListItemSatisfiesContract = AssertSatisfies<
  GetMangaListItem,
  LocalMangaListItem
>;

export type LocalMangaDetailsSatisfiesContract = AssertSatisfies<
  MangaWithDetails,
  LocalMangaDetails
>;

export type LocalHistoryEntrySatisfiesContract = AssertSatisfies<HistoryEntry, LocalHistoryEntry>;
