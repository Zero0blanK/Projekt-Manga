import { RateLimitedError, UnauthorizedError, UpstreamError } from '../../utils/customErrors.js';

const MAX_ATTEMPTS = 3;
const FALLBACK_BACKOFF_MS = [1_000, 5_000];
// Cap wait so one rate-limited entry doesn't stall a poll cycle or user sync request.
const MAX_WAIT_MS = 30_000;

type ResponseHeaders = Record<string, unknown> | undefined;

/** Extracts HTTP status via duck-typing (safe when axios is partially mocked in tests). */
export function statusOf(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }
  const response = (error as { response?: { status?: unknown } }).response;
  if (typeof response !== 'object' || response === null) {
    return null;
  }
  const status = (response as { status?: unknown }).status;
  return typeof status === 'number' ? status : null;
}

function headersOf(error: unknown): ResponseHeaders {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const response = (error as { response?: { headers?: unknown } }).response;
  if (typeof response !== 'object' || response === null) {
    return undefined;
  }
  const headers = (response as { headers?: unknown }).headers;
  return typeof headers === 'object' && headers !== null
    ? (headers as Record<string, unknown>)
    : undefined;
}

export function isRateLimited(error: unknown): boolean {
  return statusOf(error) === 429;
}

function headerValue(headers: ResponseHeaders, name: string): string | null {
  if (!headers) {
    return null;
  }
  // Axios lowercases response header names, but a mocked or proxied response might not.
  const raw = headers[name] ?? headers[name.toUpperCase()];
  if (typeof raw === 'string' || typeof raw === 'number') {
    return String(raw);
  }
  return null;
}

/** Parses `Retry-After` (seconds or HTTP date) or `X-RateLimit-Reset` (unix seconds) into ms. */
export function retryAfterMs(headers: ResponseHeaders, now: number = Date.now()): number | null {
  const retryAfter = headerValue(headers, 'retry-after');
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) {
      return Math.max(0, seconds * 1000);
    }
    const asDate = Date.parse(retryAfter);
    if (!Number.isNaN(asDate)) {
      return Math.max(0, asDate - now);
    }
  }

  const reset = Number(headerValue(headers, 'x-ratelimit-reset'));
  if (Number.isFinite(reset) && reset > 0) {
    return Math.max(0, reset * 1000 - now);
  }
  return null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retries `fn` only on HTTP 429 up to `MAX_ATTEMPTS` within `MAX_WAIT_MS`. */
export async function requestWithRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const isLastAttempt = attempt >= MAX_ATTEMPTS - 1;
      if (!isRateLimited(error) || isLastAttempt) {
        throw error;
      }
      const wait = retryAfterMs(headersOf(error)) ?? FALLBACK_BACKOFF_MS[attempt] ?? MAX_WAIT_MS;
      if (wait > MAX_WAIT_MS) {
        throw error;
      }
      await sleep(wait);
    }
  }
}

/** Maps a failed tracker HTTP call to `UnauthorizedError`, `RateLimitedError`, or `UpstreamError`. */
export function toTrackerError(error: unknown, label: string): never {
  if (statusOf(error) === 401) {
    throw new UnauthorizedError(`${label} authorization expired — reconnect it in Settings.`);
  }
  if (isRateLimited(error)) {
    throw new RateLimitedError(
      `${label} is rate-limiting this app right now — try again in a minute.`,
    );
  }
  throw new UpstreamError(
    `${label} request failed: ${error instanceof Error ? error.message : String(error)}`,
  );
}

/** Maps 400/401/403 credential failures to `UnauthorizedError` without echoing upstream text. */
export function toCredentialError(error: unknown, label: string): never {
  const status = statusOf(error);
  if (status === 400 || status === 401 || status === 403) {
    throw new UnauthorizedError(`${label} didn't accept those credentials.`);
  }
  if (isRateLimited(error)) {
    toTrackerError(error, label);
  }
  throw new UpstreamError(
    status === null ? `Couldn't reach ${label}.` : `${label} sign-in failed (HTTP ${status}).`,
  );
}
