/** Plain-JSON IPC contract between the parent process and the sandboxed child. */

import type { SourceErrorCode } from '@projekt-manga/types';

/** Subset of `Source` methods executed inside the sandboxed child. */
export type SandboxedMethod =
  | 'getCapabilities'
  | 'fetchMangaPage'
  | 'searchMangaPage'
  | 'resolveMangaUrl'
  | 'fetchManga'
  | 'searchManga'
  | 'fetchMangaDetails'
  | 'fetchMangaThumbnail'
  | 'fetchChapters'
  | 'fetchChapterPages'
  | 'fetchEpisodeStreams'
  | 'getFilters'
  | 'fetchMangaUpdates'
  | 'keysFromUrls';

export interface UrlKeysRequest {
  manga: string[];
  chapters: string[];
}

/** One key per requested URL in order, or null if unrecognized. */
export interface UrlKeysResult {
  supported: boolean;
  manga: Array<string | null>;
  chapters: Array<string | null>;
}

export interface SourceCallRequest {
  kind: 'source-call';
  id: number;
  method: SandboxedMethod;
  args: unknown[];
}

/** Flattened `SourceError` payload validated against `SourceErrorCode` before crossing IPC. */
export interface SerializedSourceError {
  message: string;
  code?: SourceErrorCode;
  sourceId?: string;
  statusCode?: number;
  reason?: string;
  detail?: string;
  url?: string;
}

export type SourceCallResponse =
  | { kind: 'source-call'; id: number; ok: true; result: unknown }
  | { kind: 'source-call'; id: number; ok: false; error: SerializedSourceError };

export interface FetchProxyRequest {
  kind: 'fetch';
  id: number;
  url: string;
  method: string;
  headers: Record<string, string>;
  /** UTF-8 string bodies only; binary request bodies are not supported. */
  body: string | null;
  callId?: number;
}

export interface FetchProxyAbort {
  kind: 'fetch-abort';
  id: number;
}

export type FetchProxyResponse =
  | {
      kind: 'fetch';
      id: number;
      ok: true;
      status: number;
      statusText: string;
      headers: Record<string, string>;
      bodyBase64: string;
    }
  | { kind: 'fetch'; id: number; ok: false; error: string };

export type ParentMessage = SourceCallRequest | FetchProxyResponse;
export type ChildMessage = SourceCallResponse | FetchProxyRequest | FetchProxyAbort;
