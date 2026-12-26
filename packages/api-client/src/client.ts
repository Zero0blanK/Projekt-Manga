export type ApiErrorKind = 'network' | 'aborted' | 'timeout' | 'http';

export class ApiError extends Error {
  /** HTTP status code, or 0 for network/timeout/abort failures. */
  status: number;
  kind: ApiErrorKind;
  /** Server machine-readable error code (e.g. CHALLENGE_REQUIRED). */
  code?: string;

  constructor(message: string, status: number, kind: ApiErrorKind, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.kind = kind;
    if (code) this.code = code;
  }
}

/** Diagnostics record for a failed request (omits bodies, query strings, and headers). */
export interface RequestFailure {
  at: string;
  method: string;
  path: string;
  status: number;
  kind: ApiErrorKind;
  code?: string;
  /** Server X-Request-Id header for correlating backend logs. */
  requestId?: string;
  durationMs: number;
  message: string;
  /** False when the response did not come from the API's JSON envelope. */
  fromApi: boolean;
}

type RequestFailureListener = (failure: RequestFailure) => void;

const failureListeners = new Set<RequestFailureListener>();

/** Subscribes to failed requests (excluding aborts) and returns an unsubscribe callback. */
export function onRequestFailure(listener: RequestFailureListener): () => void {
  failureListeners.add(listener);
  return () => failureListeners.delete(listener);
}

export interface ApiClientConfig {
  /** Origin + path prefix for the server API (e.g. "http://localhost:4000/api"). */
  baseUrl: string;
  /** Awaited before sending each request and starting its timeout (e.g. while desktop API boots). */
  waitUntilReady?: () => Promise<void>;
}

let configuredBaseUrl: string | null = null;
let readyGate: (() => Promise<void>) | null = null;

/** Removes trailing slashes in linear time. */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

/** Overrides the default base URL and optional readiness gate at app startup. */
export function configureApiClient(config: ApiClientConfig): void {
  configuredBaseUrl = trimTrailingSlashes(config.baseUrl);
  readyGate = config.waitUntilReady ?? null;
}

async function waitForGate(signal: AbortSignal | undefined): Promise<void> {
  if (!readyGate) return;
  if (signal?.aborted) throw new ApiError('Request cancelled', 0, 'aborted');
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new ApiError('Request cancelled', 0, 'aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([readyGate().catch(() => undefined), aborted]);
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

const DEFAULT_API_PORT = '4000';

function resolveClientBaseUrl(): string {
  if (configuredBaseUrl) {
    return configuredBaseUrl;
  }
  const envUrl = typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_API_URL : undefined;
  return (envUrl || 'http://localhost:4000/api').replace(/\/+$/, '');
}

// Node SSR fetch requires an absolute URL; keep the `typeof window` guard so client bundles drop the port.
function resolveRequestBaseUrl(): string {
  const base = resolveClientBaseUrl();

  if (base.startsWith('/') && typeof window === 'undefined') {
    const port =
      (typeof process !== 'undefined' ? process.env.PROJEKT_MANGA_API_PORT : undefined) ||
      DEFAULT_API_PORT;
    return `http://127.0.0.1:${port}${base}`;
  }

  return base;
}

function buildUrl(path: string, query?: QueryParams, base = resolveRequestBaseUrl()): string {
  let url = `${base}/${path.replace(/^\/+/, '')}`;

  if (query) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) {
        continue;
      }
      params.set(key, String(value));
    }
    const qs = params.toString();
    if (qs) {
      url += `?${qs}`;
    }
  }

  return url;
}

export type QueryParams = Record<string, string | number | boolean | undefined | null>;

const LIST_PAGE_SIZE = 200;

/** Fetches all pages of a paginated endpoint sequentially. */
export async function fetchAllPages<T>(
  fetchPage: (page: { limit: number; offset: number }) => Promise<T[]>,
  progress: PageProgress<T> = {},
): Promise<T[]> {
  const all: T[] = [];
  let limit = Math.max(1, Math.min(progress.firstPageSize ?? LIST_PAGE_SIZE, LIST_PAGE_SIZE));
  for (let pages = 0; pages < 1000; pages++) {
    const page = await fetchPage({ limit, offset: all.length });
    all.push(...page);
    if (page.length === 0 || page.length < limit) return all;
    progress.onPage?.(all.slice());
    limit = LIST_PAGE_SIZE;
  }
  return all;
}

export interface PageProgress<T> {
  firstPageSize?: number;
  onPage?: (soFar: T[]) => void;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  query?: QueryParams;
  body?: unknown;
  signal?: AbortSignal;
  headers?: HeadersInit;
  cache?: RequestCache;
  /** Overrides default 45s timeout in ms; pass 0 to disable. */
  timeoutMs?: number;
}

interface ResponseEnvelope<T> {
  success: boolean;
  message?: string;
  code?: string;
  data?: T;
}

// Comfortably exceeds the server's 15s per-source timeout so slow scrapes aren't cut off prematurely.
const DEFAULT_TIMEOUT_MS = 45_000;

function withDeadline(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal | undefined {
  if (timeoutMs <= 0) return signal;
  const deadline = AbortSignal.timeout(timeoutMs);
  if (!signal) return deadline;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, deadline]) : signal;
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const {
    method = 'GET',
    query,
    body,
    signal,
    headers,
    cache,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;
  await waitForGate(signal);
  const url = buildUrl(path, query);
  const startedAt = Date.now();
  const fail = (error: ApiError, response?: Response, fromApi = false): ApiError => {
    if (error.kind === 'aborted' || failureListeners.size === 0) return error;
    const failure: RequestFailure = {
      at: new Date(startedAt).toISOString(),
      method,
      path: path.split('?')[0] ?? path,
      status: error.status,
      kind: error.kind,
      durationMs: Date.now() - startedAt,
      message: error.message,
      fromApi,
    };
    if (error.code) failure.code = error.code;
    const requestId = response?.headers.get('x-request-id');
    if (requestId) failure.requestId = requestId;
    for (const listener of failureListeners) {
      try {
        listener(failure);
      } catch {
        // A diagnostics listener must never change what the caller sees.
      }
    }
    return error;
  };

  // Include credentials for cross-origin cookie auth between web and API ports.
  const init: RequestInit = {
    method,
    signal: withDeadline(signal, timeoutMs),
    credentials: 'include',
    headers,
    cache,
  };
  if (body !== undefined) {
    const requestHeaders = new Headers(headers);
    requestHeaders.set('Content-Type', 'application/json');
    init.headers = requestHeaders;
    init.body = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw fail(
        new ApiError(
          'This took too long to respond. The source may be slow or unreachable — try again.',
          0,
          'timeout',
        ),
      );
    }
    if (error instanceof Error && error.name === 'AbortError') {
      // If the caller's signal wasn't aborted, the composite deadline triggered this AbortError.
      if (signal?.aborted !== true) {
        throw fail(
          new ApiError(
            'This took too long to respond. The source may be slow or unreachable — try again.',
            0,
            'timeout',
          ),
        );
      }
      throw new ApiError('Request cancelled', 0, 'aborted');
    }
    throw fail(new ApiError(describeNetworkFailure(), 0, 'network'));
  }

  let envelope: ResponseEnvelope<T> | null = null;
  try {
    envelope = (await response.json()) as ResponseEnvelope<T>;
  } catch {
    // No/invalid JSON body — fall through and report using the HTTP status alone.
  }

  if (!response.ok || !envelope?.success) {
    throw fail(
      new ApiError(
        envelope?.message || `Request failed with status ${response.status}`,
        response.status,
        'http',
        typeof envelope?.code === 'string' ? envelope.code : undefined,
      ),
      response,
      envelope !== null && typeof envelope === 'object' && 'success' in envelope,
    );
  }

  return envelope.data as T;
}

function describeNetworkFailure(): string {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return "You're offline. Check your internet connection and try again.";
  }
  return 'Unable to reach the server. It may be down, or unreachable from your network — try again shortly.';
}

/** Builds a browser-facing API URL using the client base (keeps relative `/api` paths intact during SSR). */
export function buildApiUrl(path: string, query?: QueryParams): string {
  return buildUrl(path, query, resolveClientBaseUrl());
}
