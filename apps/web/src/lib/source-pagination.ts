import type { Mangas, SourceCataloguePage } from '@projekt-manga/types';
import { mergeSourceResults } from './source-results';

/** Raised when a source answered 200 OK but returned no new unique items or a repeated cursor.
 * Distinct from a transport/API outage so the UI stops automatic paging without flashing a
 * false "Couldn't reach this source" toast. */
export class StalledSourcePageError extends Error {
  constructor(
    message = 'This source returned a page that cannot advance. Retry to load more results.',
  ) {
    super(message);
    this.name = 'StalledSourcePageError';
  }
}

/** Reject stalled pages before committing their cursor so a retry repeats the same request. */
export function appendSourcePage(
  previous: Mangas[],
  page: SourceCataloguePage,
  usedCursors: ReadonlySet<string>,
): Mangas[] {
  const items = mergeSourceResults(previous, page.items);
  if (
    page.hasMore &&
    (!page.nextCursor || usedCursors.has(page.nextCursor) || items.length === previous.length)
  ) {
    throw new StalledSourcePageError();
  }
  return items;
}
