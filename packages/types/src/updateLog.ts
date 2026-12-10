import type { SourceErrorCode } from './extension.js';

/** Filter axis for update logs; `UNCLASSIFIED` covers legacy prose rows and non-source errors. */
export type UpdateLogCategory = SourceErrorCode | 'UNCLASSIFIED';

/** Structured diagnostics stored in `update_log.detail` (JSON v1). */
export interface UpdateLogDetail {
  v: 1;
  category: UpdateLogCategory;
  /** Short badge-safe failure label (e.g. "Cloudflare challenge", "HTTP 404"). */
  reason: string;
  summary: string;
  cause?: string;
  status?: number;
  /** Request URL with query string stripped. */
  url?: string;
}

export const UPDATE_LOG_CATEGORIES: UpdateLogCategory[] = [
  'NETWORK_ERROR',
  'TIMEOUT',
  'BLOCKED',
  'CHALLENGE_REQUIRED',
  'RATE_LIMITED',
  'NOT_FOUND',
  'PARSE_ERROR',
  'UPSTREAM_ERROR',
  'UNCLASSIFIED',
];

export const UPDATE_LOG_CATEGORY_LABELS: Record<UpdateLogCategory, string> = {
  NETWORK_ERROR: 'Network',
  TIMEOUT: 'Timeout',
  BLOCKED: 'Blocked',
  CHALLENGE_REQUIRED: 'Browser check',
  RATE_LIMITED: 'Rate limited',
  NOT_FOUND: 'Not found',
  PARSE_ERROR: 'Parse error',
  UPSTREAM_ERROR: 'Server error',
  UNCLASSIFIED: 'Unclassified',
};

export const UPDATE_LOG_CATEGORY_HINTS: Record<UpdateLogCategory, string> = {
  NETWORK_ERROR: "Couldn't reach the source at all — DNS, connection refused, or no route",
  TIMEOUT: 'The source accepted the connection but never finished responding',
  BLOCKED: 'Anti-bot protection rejected the request (Cloudflare, CAPTCHA, or a soft ban)',
  CHALLENGE_REQUIRED:
    'The source wants a browser check (Cloudflare). Pass it by opening the source in the desktop app',
  RATE_LIMITED: 'Too many requests — the source asked us to slow down',
  NOT_FOUND: 'The source returned 404 for this title',
  PARSE_ERROR: "The response arrived but didn't look like what the extension expected",
  UPSTREAM_ERROR: 'The source returned a server error or an unexpected status',
  UNCLASSIFIED: 'Recorded before errors were categorised, or raised outside a source call',
};

function isCategory(value: unknown): value is UpdateLogCategory {
  return typeof value === 'string' && (UPDATE_LOG_CATEGORIES as string[]).includes(value);
}

/** Parses `update_log.detail` JSON or falls back to `UNCLASSIFIED` for legacy plain-text rows. */
export function parseUpdateLogDetail(detail: string): UpdateLogDetail {
  const fallback = (summary: string): UpdateLogDetail => ({
    v: 1,
    category: 'UNCLASSIFIED',
    reason: 'Unclassified',
    summary: summary || 'No further detail was recorded.',
  });

  const trimmed = (detail ?? '').trim();
  if (!trimmed.startsWith('{')) return fallback(trimmed);

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== 'object' || parsed === null) return fallback(trimmed);
    const record = parsed as Record<string, unknown>;
    if (!isCategory(record.category)) return fallback(trimmed);
    return {
      v: 1,
      category: record.category,
      reason:
        typeof record.reason === 'string'
          ? record.reason
          : UPDATE_LOG_CATEGORY_LABELS[record.category],
      summary: typeof record.summary === 'string' ? record.summary : '',
      cause: typeof record.cause === 'string' ? record.cause : undefined,
      status: typeof record.status === 'number' ? record.status : undefined,
      url: typeof record.url === 'string' ? record.url : undefined,
    };
  } catch {
    return fallback(trimmed);
  }
}
