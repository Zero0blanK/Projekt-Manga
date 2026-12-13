import { buildApiUrl } from '@projekt-manga/api-client';
import { Cover } from '@/components/cover';
import type { DownloadRow } from '@/components/downloads/row-data';

/** Cover thumbnail for a download row. The title beside it already names it. */
export function DownloadCover({ row, className }: { row: DownloadRow; className: string }) {
  return (
    <Cover
      sourceId={row.sourceId}
      mangaId={row.mangaId}
      src={row.thumbnailUrl ?? buildApiUrl(`/cache/thumbnail/${encodeURIComponent(row.mangaId)}`)}
      alt=""
      className={className}
    />
  );
}
