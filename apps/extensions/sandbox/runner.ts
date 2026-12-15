// Sandboxed child process entry point (no --allow-net; global fetch is shimmed over IPC).
import { AsyncLocalStorage } from 'node:async_hooks';
import { pathToFileURL } from 'node:url';
import type {
  Source,
  SourceCapabilities,
  SourceCataloguePage,
  SourcePageRequest,
  FilterValue,
} from '@projekt-manga/types';
import type { SourceErrorCode } from '@projekt-manga/types';
import type {
  SourceCallRequest,
  ChildMessage,
  ParentMessage,
  FetchProxyResponse,
  SerializedSourceError,
  UrlKeysRequest,
  UrlKeysResult,
} from './types.js';

// Keep runtime helpers here: the child cannot import host files outside its bundle allowlist.
function catalogueError(source: Source, message: string, reason?: string): Error {
  return Object.assign(new Error(message), { code: 'PARSE_ERROR', sourceId: source.id, reason });
}

export async function sourceCapabilities(source: Source): Promise<SourceCapabilities> {
  const declared = source.getCapabilities
    ? await source.getCapabilities()
    : {
        latest: true,
        search: true,
        filters: true,
        languageFilter: false,
        urlSearch: false,
        nativePagination: false,
      };
  return {
    ...declared,
    urlSearch: declared.urlSearch && typeof source.resolveMangaUrl === 'function',
    nativePagination:
      typeof source.fetchMangaPage === 'function' && typeof source.searchMangaPage === 'function',
  };
}

export async function sourceCataloguePage(
  source: Source,
  search: boolean,
  value?: string,
  pagination: SourcePageRequest = {},
  filters?: Record<string, FilterValue>,
): Promise<SourceCataloguePage> {
  const limit = pagination.limit ?? 20;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    (pagination.cursor !== undefined &&
      (typeof pagination.cursor !== 'string' ||
        !pagination.cursor.length ||
        pagination.cursor.length > 1024))
  ) {
    throw catalogueError(source, 'Invalid catalogue pagination', 'INVALID_PAGINATION');
  }
  const native = search ? source.searchMangaPage : source.fetchMangaPage;
  if (typeof native === 'function') return native.call(source, value, pagination, filters);
  const cursor = pagination.cursor ?? 'legacy:0';
  if (!/^legacy:(0|[1-9]\d*)$/.test(cursor)) {
    throw catalogueError(source, 'Invalid legacy catalogue cursor', 'INVALID_CURSOR');
  }
  const offset = Number(cursor.slice('legacy:'.length));
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(offset + limit)) {
    throw catalogueError(source, 'Invalid legacy catalogue offset', 'INVALID_CURSOR');
  }
  const method = search ? source.searchManga : source.fetchManga;
  const rows = await method.call(source, value, { limit: limit + 1, offset }, filters);
  if (!Array.isArray(rows)) {
    throw catalogueError(source, 'Source returned an invalid catalogue');
  }
  const items = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  return { items, hasMore, ...(hasMore ? { nextCursor: `legacy:${offset + items.length}` } : {}) };
}

const bundlePath = process.argv[2];

// Node's --permission model doesn't gate signals; lock process.kill before loading bundle.
function sealProcess(): void {
  const denied = () => {
    throw new Error('Sandboxed sources cannot signal processes');
  };
  for (const name of ['kill', '_kill']) {
    Object.defineProperty(process, name, { value: denied, writable: false, configurable: false });
  }
}

function send(message: ChildMessage): void {
  process.send?.(message);
}

let nextFetchId = 0;
const pendingFetches = new Map<
  number,
  { resolve: (r: FetchProxyResponse) => void; reject: (error: Error) => void }
>();

// Set during keyFromUrl so pure URL transforms cannot initiate outbound fetches.
let fetchBlocked = false;

export async function normalizeFetchRequest(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<{
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  signal: AbortSignal | undefined;
}> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  const headers: Record<string, string> = {};
  const initHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  if (initHeaders) {
    new Headers(initHeaders).forEach((value, key) => {
      headers[key] = value;
    });
  }

  let body: string | null = null;
  if (init?.body !== undefined && init.body !== null) {
    if (typeof init.body === 'string') {
      body = init.body;
    } else if (init.body instanceof URLSearchParams) {
      body = init.body.toString();
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      }
    } else {
      throw new TypeError('Sandboxed fetch only supports string or URLSearchParams request bodies');
    }
  } else if (init?.body === undefined && input instanceof Request && input.body !== null) {
    body = await input.text();
  }

  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  return { url, method, headers, body, signal };
}

function installFetchShim(): void {
  const proxiedFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    if (fetchBlocked) throw new TypeError('fetch is not available while converting URLs');
    const { url, method, headers, body, signal } = await normalizeFetchRequest(input, init);
    if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError');

    const id = nextFetchId++;
    let resolveResponse: (response: FetchProxyResponse) => void = () => undefined;
    let rejectResponse: (error: Error) => void = () => undefined;
    const trackedResponse = new Promise<FetchProxyResponse>((resolve, reject) => {
      resolveResponse = resolve;
      rejectResponse = reject;
    });
    pendingFetches.set(id, { resolve: resolveResponse, reject: rejectResponse });
    const onAbort = () => {
      pendingFetches.delete(id);
      send({ kind: 'fetch-abort', id });
      rejectResponse(new DOMException('The operation was aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    send({ kind: 'fetch', id, url, method, headers, body, callId: currentCall.getStore() });

    let response: FetchProxyResponse;
    try {
      response = await trackedResponse;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      pendingFetches.delete(id);
    }
    if (!response.ok) {
      throw new TypeError(response.error);
    }
    const bodyBytes = Buffer.from(response.bodyBase64, 'base64');
    const isNullBodyStatus =
      response.status === 204 || response.status === 205 || response.status === 304;
    return new Response(isNullBodyStatus ? null : bodyBytes, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };

  globalThis.fetch = proxiedFetch as typeof fetch;
}

function pathToFileUrl(filePath: string): string {
  return pathToFileURL(filePath).href;
}

let sourcePromise: Promise<Source> | null = null;

function getSource(): Promise<Source> {
  if (!sourcePromise) {
    sourcePromise = (async () => {
      if (!bundlePath) {
        throw new Error('Sandbox runner started with no bundle path');
      }
      const mod = (await import(pathToFileUrl(bundlePath))) as { default?: unknown };
      const candidate = mod.default;
      if (!candidate || typeof (candidate as Partial<Source>).fetchManga !== 'function') {
        throw new Error('Bundle does not default-export a valid Source implementation');
      }
      return candidate as Source;
    })();
  }
  return sourcePromise;
}

// Compile-time exhaustive against @projekt-manga/types SourceErrorCode: the child runs under
// --permission and cannot runtime-import workspace packages outside its bundle allowlist.
const SOURCE_ERROR_CODE_MAP: Record<SourceErrorCode, true> = {
  NETWORK_ERROR: true,
  TIMEOUT: true,
  NOT_FOUND: true,
  BLOCKED: true,
  CHALLENGE_REQUIRED: true,
  RATE_LIMITED: true,
  PARSE_ERROR: true,
  UPSTREAM_ERROR: true,
};
const SOURCE_ERROR_CODES: ReadonlySet<string> = new Set(Object.keys(SOURCE_ERROR_CODE_MAP));

// Clamp untrusted error strings from extension code before sending over IPC.
const MAX_FIELD_LENGTH = 4000;

function clamp(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0
    ? value.slice(0, MAX_FIELD_LENGTH)
    : undefined;
}

// Match SourceError structurally because bundles carry their own error class copies.
function serializeError(error: unknown): SerializedSourceError {
  const message = error instanceof Error ? error.message : String(error);
  const payload: SerializedSourceError = { message: message.slice(0, MAX_FIELD_LENGTH) };

  if (typeof error !== 'object' || error === null) {
    return payload;
  }

  const candidate = error as {
    code?: unknown;
    sourceId?: unknown;
    statusCode?: unknown;
    reason?: unknown;
    detail?: unknown;
    url?: unknown;
  };

  if (typeof candidate.code !== 'string' || !SOURCE_ERROR_CODES.has(candidate.code)) {
    return payload;
  }

  payload.code = candidate.code as SourceErrorCode;
  payload.sourceId = clamp(candidate.sourceId);
  payload.reason = clamp(candidate.reason);
  payload.detail = clamp(candidate.detail);
  payload.url = clamp(candidate.url);
  if (typeof candidate.statusCode === 'number' && Number.isFinite(candidate.statusCode)) {
    payload.statusCode = candidate.statusCode;
  }

  return payload;
}

/** Maximum number of URLs accepted in a single `keysFromUrls` batch. */
export const URL_KEYS_LIMIT = 5_000;

/** Runs `source.keyFromUrl` over a batch of URLs, returning null for unrecognized entries. */
export function sourceUrlKeys(source: Source, request: unknown): UrlKeysResult {
  const value = request as Partial<UrlKeysRequest> | null;
  const manga: unknown[] = Array.isArray(value?.manga) ? value.manga : [];
  const chapters: unknown[] = Array.isArray(value?.chapters) ? value.chapters : [];
  if (manga.length + chapters.length > URL_KEYS_LIMIT) {
    throw new Error(`At most ${URL_KEYS_LIMIT} URLs can be converted at once`);
  }
  const keyFromUrl = source.keyFromUrl;
  if (typeof keyFromUrl !== 'function') {
    return { supported: false, manga: manga.map(() => null), chapters: chapters.map(() => null) };
  }
  const convert = (url: unknown, kind: 'manga' | 'chapter') => {
    if (typeof url !== 'string' || !url || url.length > 2048) return null;
    try {
      const key: unknown = keyFromUrl.call(source, url, kind);
      return typeof key === 'string' && key.length > 0 && key.length <= 512 ? key : null;
    } catch {
      return null;
    }
  };
  fetchBlocked = true;
  try {
    return {
      supported: true,
      manga: manga.map((url) => convert(url, 'manga')),
      chapters: chapters.map((url) => convert(url, 'chapter')),
    };
  } finally {
    fetchBlocked = false;
  }
}

const ALLOWED_METHODS: ReadonlySet<SourceCallRequest['method']> = new Set([
  'getCapabilities',
  'fetchMangaPage',
  'searchMangaPage',
  'resolveMangaUrl',
  'fetchManga',
  'searchManga',
  'fetchMangaDetails',
  'fetchMangaThumbnail',
  'fetchChapters',
  'fetchChapterPages',
  'fetchEpisodeStreams',
  'getFilters',
  'fetchMangaUpdates',
  'keysFromUrls',
]);

const currentCall = new AsyncLocalStorage<number>();

async function handleSourceCall(request: SourceCallRequest): Promise<void> {
  try {
    if (!ALLOWED_METHODS.has(request.method)) {
      throw new Error(`Unknown or disallowed Source method: ${request.method}`);
    }
    const source = await getSource();
    if (request.method === 'getCapabilities') {
      send({
        kind: 'source-call',
        id: request.id,
        ok: true,
        result: await sourceCapabilities(source),
      });
      return;
    }
    if (request.method === 'fetchMangaPage' || request.method === 'searchMangaPage') {
      const [value, pagination, filters] = request.args as Parameters<
        NonNullable<Source['fetchMangaPage']>
      >;
      const result = await sourceCataloguePage(
        source,
        request.method === 'searchMangaPage',
        value ?? undefined,
        pagination ?? {},
        filters ?? {},
      );
      send({ kind: 'source-call', id: request.id, ok: true, result });
      return;
    }
    if (request.method === 'keysFromUrls') {
      send({
        kind: 'source-call',
        id: request.id,
        ok: true,
        result: sourceUrlKeys(source, request.args[0]),
      });
      return;
    }
    const contentMethod = { fetchChapterPages: 'manga', fetchEpisodeStreams: 'anime' } as const;
    const wanted = contentMethod[request.method as keyof typeof contentMethod];
    const kind = source.kind === 'anime' ? 'anime' : 'manga';
    if (wanted && kind !== wanted) {
      throw new Error(`A ${kind} source does not implement ${request.method}`);
    }
    if (request.method === 'resolveMangaUrl' && !(await sourceCapabilities(source)).urlSearch) {
      throw new Error('This source does not support URL search');
    }
    const method = (source as unknown as Record<string, unknown>)[request.method] as
      ((...args: unknown[]) => Promise<unknown>) | undefined;
    if (typeof method !== 'function') {
      throw new Error(`This source does not implement ${request.method}`);
    }
    const result = await method.apply(source, request.args);
    send({ kind: 'source-call', id: request.id, ok: true, result });
  } catch (error) {
    send({
      kind: 'source-call',
      id: request.id,
      ok: false,
      error: serializeError(error),
    });
  }
}

if (process.argv[1] && pathToFileUrl(process.argv[1]) === import.meta.url) {
  sealProcess();
  installFetchShim();

  process.on('message', (message: ParentMessage) => {
    if (message.kind === 'source-call') {
      void currentCall.run(message.id, () => handleSourceCall(message));
      return;
    }
    const pending = pendingFetches.get(message.id);
    if (pending) {
      pendingFetches.delete(message.id);
      pending.resolve(message);
    }
  });

  // Exit when parent disconnects so the child doesn't become an orphan.
  process.on('disconnect', () => {
    process.exit(0);
  });

  process.on('uncaughtException', (error) => {
    console.error('[sandbox runner] Uncaught exception:', error);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[sandbox runner] Unhandled rejection:', reason);
  });
}
