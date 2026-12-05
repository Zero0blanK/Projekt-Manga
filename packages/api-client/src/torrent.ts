import type {
  CreateTorrentIndexerBody,
  ResolveTorrentBody,
  UpdateTorrentIndexerBody,
  UpdateTorrentSettingsBody,
} from '@projekt-manga/schemas';
import type {
  ResolvedTorrent,
  TorrentIndexer,
  TorrentSettings,
  TorrentStatus,
} from '@projekt-manga/types';
import { buildApiUrl, request } from './client.js';

export type {
  ResolvedTorrent,
  ResolvedTorrentFile,
  TorrentIndexer,
  TorrentIndexerFormat,
  TorrentSettings,
  TorrentStatus,
} from '@projekt-manga/types';

export const getTorrentSettings = (signal?: AbortSignal) =>
  request<TorrentSettings>('/torrents/settings', { signal, cache: 'no-store' });

export const updateTorrentSettings = (body: UpdateTorrentSettingsBody) =>
  request<TorrentSettings>('/torrents/settings', { method: 'PATCH', body });

export const testTorrentEngine = () => request<TorrentStatus>('/torrents/test', { method: 'POST' });

export const getTorrentStatus = (signal?: AbortSignal) =>
  request<TorrentStatus>('/torrents/status', { signal, cache: 'no-store' });

export const listTorrentIndexers = (signal?: AbortSignal) =>
  request<TorrentIndexer[]>('/torrents/indexers', { signal, cache: 'no-store' });

export const createTorrentIndexer = (body: CreateTorrentIndexerBody) =>
  request<TorrentIndexer>('/torrents/indexers', { method: 'POST', body });

export const updateTorrentIndexer = (id: string, body: UpdateTorrentIndexerBody) =>
  request<TorrentIndexer>(`/torrents/indexers/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body,
  });

export const deleteTorrentIndexer = (id: string) =>
  request<null>(`/torrents/indexers/${encodeURIComponent(id)}`, { method: 'DELETE' });

function resolveStreamPath(streamUrl: string | null): string | null {
  if (!streamUrl) return null;
  if (streamUrl.startsWith('/api/')) {
    const parsed = new URL(streamUrl, 'http://local.invalid');
    const query: Record<string, string> = {};
    parsed.searchParams.forEach((value, key) => {
      query[key] = value;
    });
    return buildApiUrl(parsed.pathname.slice('/api'.length), query);
  }
  return streamUrl;
}

export const resolveTorrent = async (body: ResolveTorrentBody): Promise<ResolvedTorrent> => {
  const result = await request<ResolvedTorrent>('/torrents/resolve', { method: 'POST', body });
  return {
    ...result,
    files: result.files.map((file) => ({
      ...file,
      stream_url: resolveStreamPath(file.stream_url),
    })),
  };
};
