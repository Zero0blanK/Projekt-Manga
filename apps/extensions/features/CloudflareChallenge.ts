/**
 * Deterministic Cloudflare challenge classification and resolution.
 *
 * The old flow guessed from raw HTML and waited on hardcoded timers. This module
 * distinguishes JS interstitials, Turnstile widgets, hard IP blocks, CAPTCHAs and
 * rate limits from both HTTP responses and live DOM probes, then verifies
 * clearance state explicitly instead of sleeping for a fixed duration.
 */

import {
  CAPTCHA_PATTERNS,
  IP_BLOCK_PATTERNS,
  JS_INTERSTITIAL_PATTERNS,
  RATE_LIMIT_PATTERNS,
  TURNSTILE_PATTERNS,
  matchesAny,
} from '../utils/detectionPatterns.js';

export type ChallengeKind =
  'none' | 'js_interstitial' | 'turnstile' | 'captcha' | 'ip_block' | 'rate_limit' | 'unknown';

export interface ChallengeAssessment {
  kind: ChallengeKind;
  blocked: boolean;
  retryable: boolean;
  signals: string[];
  statusCode?: number;
  retryAfterMs?: number;
}

export interface ClearanceCookieLike {
  name: string;
  value?: string;
  expires?: number;
}

export interface ClearanceTokenState {
  present: boolean;
  valid: boolean;
  expiresAtMs: number | null;
}

export interface ChallengeSnapshot {
  url: string;
  kind: ChallengeKind;
  attempt: number;
  timestampMs: number;
  statusCode?: number;
  title?: string;
  href?: string;
  htmlSnippet?: string;
  bodyTextSnippet?: string;
  turnstileSignals?: string[];
  headers?: Record<string, string>;
}

export interface ManualSolveContext {
  url: string;
  kind: ChallengeKind;
  attempt: number;
  proxyUrl?: string | null;
  snapshot?: ChallengeSnapshot;
}

export type ManualSolveHandler = (context: ManualSolveContext) => Promise<boolean> | boolean;

export interface DomChallengeProbe {
  href: string;
  title: string;
  readyState: string;
  htmlSnippet: string;
  bodyTextSnippet: string;
  challengeScript: boolean;
  challengeForm: boolean;
  jsInterstitialMarkers: boolean;
  turnstileIframes: number;
  turnstileWidgets: number;
  turnstileShadowWidgets: number;
  ipBlockMarkers: boolean;
  captchaMarkers: boolean;
}

export interface BrowserChallengeAssessment {
  kind: ChallengeKind;
  clear: boolean;
  retryable: boolean;
  signals: string[];
}

export interface ChallengeResolutionOptions {
  url: string;
  timeoutMs: number;
  evaluateProbe: () => Promise<DomChallengeProbe>;
  getCookies: () => Promise<ClearanceCookieLike[]>;
  onTurnstile?: () => Promise<void>;
  onManualSolve?: ManualSolveHandler | null;
  proxyUrl?: string | null;
  statusCode?: number;
  pollIntervalMs?: number;
  minAttemptsBeforeEscalation?: number;
}

export interface ChallengeResolutionResult {
  solved: boolean;
  kind: ChallengeKind;
  attempts: number;
  latencyMs: number;
  token: ClearanceTokenState;
  snapshot?: ChallengeSnapshot;
  escalated: boolean;
  retryable: boolean;
}

export interface ChallengeLogContext {
  source?: string;
  proxyUrl?: string | null;
}

let manualSolveHandler: ManualSolveHandler | null = null;

/** Registers a hook (for example, a headed-browser prompt) used when automatic solving stalls. */
export function setManualChallengeSolver(handler: ManualSolveHandler | null): void {
  manualSolveHandler = handler;
}

export async function requestManualChallengeSolve(context: ManualSolveContext): Promise<boolean> {
  if (!manualSolveHandler) {
    return false;
  }
  try {
    return await manualSolveHandler(context);
  } catch {
    return false;
  }
}

function truncate(input: string, maxLength: number): string {
  if (input.length <= maxLength) {
    return input;
  }
  return `${input.slice(0, maxLength)}…`;
}

function headerValue(
  headers: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      if (typeof value === 'string') {
        return value;
      }
      if (Array.isArray(value)) {
        return value.map((entry) => String(entry)).join(', ');
      }
      if (value !== undefined && value !== null) {
        return String(value);
      }
    }
  }
  return undefined;
}

function parseRetryAfterMs(headers?: Record<string, unknown>): number | undefined {
  const raw = headerValue(headers, 'retry-after');
  if (!raw) {
    return undefined;
  }
  const seconds = Number.parseInt(raw, 10);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const date = Date.parse(raw);
  if (!Number.isNaN(date)) {
    return Math.max(0, date - Date.now());
  }
  return undefined;
}

function hasCloudflareChallengeHeaders(headers?: Record<string, unknown>): boolean {
  return Boolean(
    headerValue(headers, 'cf-mitigated') ||
    headerValue(headers, 'cf-chl-bypass') ||
    headerValue(headers, 'cf-ray'),
  );
}

/**
 * Classifies a raw HTTP response body. Ordering matters: an IP block page can contain
 * generic "access denied" text, and Turnstile markup can appear on ordinary pages.
 */
export function classifyChallengeResponse(input: {
  url: string;
  body: string;
  statusCode?: number;
  headers?: Record<string, unknown>;
}): ChallengeAssessment {
  const { body, statusCode, headers } = input;
  const html = body || '';
  const signals: string[] = [];
  const retryAfterMs = parseRetryAfterMs(headers);
  const cfHeaders = hasCloudflareChallengeHeaders(headers);

  if (matchesAny(IP_BLOCK_PATTERNS, html)) {
    signals.push('ip_block_pattern');
    return {
      kind: 'ip_block',
      blocked: true,
      retryable: false,
      signals,
      statusCode,
    };
  }

  if (statusCode === 1020) {
    signals.push('status_1020');
    return { kind: 'ip_block', blocked: true, retryable: false, signals, statusCode };
  }

  if (statusCode === 429 || retryAfterMs !== undefined || matchesAny(RATE_LIMIT_PATTERNS, html)) {
    signals.push(
      statusCode === 429
        ? 'status_429'
        : retryAfterMs !== undefined
          ? 'retry_after'
          : 'rate_limit_pattern',
    );
    return {
      kind: 'rate_limit',
      blocked: true,
      retryable: true,
      signals,
      statusCode,
      retryAfterMs,
    };
  }

  const turnstile = matchesAny(TURNSTILE_PATTERNS, html);
  const interstitial = matchesAny(JS_INTERSTITIAL_PATTERNS, html);
  const challengeStatus = statusCode === 403 || statusCode === 503 || statusCode === 520;
  const strongPageChallenge =
    challengeStatus ||
    /just\s*a\s*moment|checking\s*your\s*browser|cf-browser-verification|__cf_chl_|cf-chl-|cdn-cgi\/challenge-platform/i.test(
      html,
    );

  if (turnstile && (strongPageChallenge || html.trim().length < 20000)) {
    signals.push('turnstile_markup');
    if (strongPageChallenge) {
      signals.push('challenge_status_or_marker');
    }
    return { kind: 'turnstile', blocked: true, retryable: true, signals, statusCode };
  }

  if (interstitial) {
    signals.push('js_interstitial_marker');
    return { kind: 'js_interstitial', blocked: true, retryable: true, signals, statusCode };
  }

  if (matchesAny(CAPTCHA_PATTERNS, html)) {
    signals.push('captcha_marker');
    return { kind: 'captcha', blocked: true, retryable: true, signals, statusCode };
  }

  // A 403/503 from Cloudflare without a recognizable challenge widget is treated as a
  // managed block rather than a plain HTTP error so callers rotate before retrying.
  if (challengeStatus && cfHeaders) {
    signals.push('cloudflare_blocked_status');
    return { kind: 'unknown', blocked: true, retryable: statusCode !== 403, signals, statusCode };
  }

  if (statusCode === 403 || statusCode === 503) {
    signals.push('blocked_status');
    return { kind: 'unknown', blocked: true, retryable: true, signals, statusCode };
  }

  return { kind: 'none', blocked: false, retryable: false, signals, statusCode };
}

/** Returns true for any non-clear assessment. */
export function isBlockedAssessment(assessment: ChallengeAssessment): boolean {
  return assessment.blocked && assessment.kind !== 'none';
}

/** Extracts a short, debuggable failure snapshot from an HTTP response. */
export function buildHttpChallengeSnapshot(input: {
  url: string;
  kind: ChallengeKind;
  attempt: number;
  body: string;
  statusCode?: number;
  headers?: Record<string, unknown>;
}): ChallengeSnapshot {
  return {
    url: input.url,
    kind: input.kind,
    attempt: input.attempt,
    timestampMs: Date.now(),
    statusCode: input.statusCode,
    htmlSnippet: truncate(input.body || '', 1200),
    headers: input.headers
      ? Object.fromEntries(
          Object.entries(input.headers)
            .filter(([key]) => /^(cf-|server|date|retry-after|location)/i.test(key))
            .map(([key, value]) => [key, truncate(String(value), 200)]),
        )
      : undefined,
  };
}

/** Builds a snapshot from a live DOM probe. */
export function buildBrowserChallengeSnapshot(input: {
  url: string;
  kind: ChallengeKind;
  attempt: number;
  probe: DomChallengeProbe;
  statusCode?: number;
}): ChallengeSnapshot {
  return {
    url: input.url,
    kind: input.kind,
    attempt: input.attempt,
    timestampMs: Date.now(),
    statusCode: input.statusCode,
    title: input.probe.title,
    href: input.probe.href,
    htmlSnippet: input.probe.htmlSnippet,
    bodyTextSnippet: input.probe.bodyTextSnippet,
    turnstileSignals:
      input.probe.turnstileIframes || input.probe.turnstileWidgets
        ? [
            `iframes=${input.probe.turnstileIframes}`,
            `widgets=${input.probe.turnstileWidgets}`,
            `shadow=${input.probe.turnstileShadowWidgets}`,
          ]
        : undefined,
  };
}

/** Inspects `cf_clearance` presence and expiry from browser cookie state. */
export function inspectClearanceCookies(
  cookies: ClearanceCookieLike[],
  nowMs: number = Date.now(),
): ClearanceTokenState {
  const token = cookies.find(
    (cookie) =>
      cookie.name.toLowerCase() === 'cf_clearance' &&
      (cookie.value === undefined || cookie.value.trim().length > 0),
  );
  if (!token) {
    return { present: false, valid: false, expiresAtMs: null };
  }

  const rawExpiry = token.expires;
  if (rawExpiry === undefined || rawExpiry === null || rawExpiry <= 0) {
    // Session-scoped cookies report -1/0 in both Puppeteer and Playwright.
    return { present: true, valid: true, expiresAtMs: null };
  }

  const expiresAtMs = rawExpiry < 1_000_000_000_000 ? rawExpiry * 1000 : rawExpiry;
  return {
    present: true,
    valid: expiresAtMs > nowMs + 1000,
    expiresAtMs,
  };
}

/** Re-evaluates a DOM probe; exported separately so the probe stays serializable. */
export function classifyDomProbe(probe: DomChallengeProbe): BrowserChallengeAssessment {
  const signals: string[] = [];

  if (probe.ipBlockMarkers) {
    signals.push('dom_ip_block');
    return { kind: 'ip_block', clear: false, retryable: false, signals };
  }

  if (
    probe.turnstileIframes > 0 ||
    probe.turnstileWidgets > 0 ||
    probe.turnstileShadowWidgets > 0
  ) {
    signals.push(
      `turnstile_iframes=${probe.turnstileIframes}`,
      `turnstile_widgets=${probe.turnstileWidgets}`,
      `turnstile_shadow=${probe.turnstileShadowWidgets}`,
    );
    return { kind: 'turnstile', clear: false, retryable: true, signals };
  }

  if (probe.jsInterstitialMarkers || probe.challengeForm || probe.challengeScript) {
    if (probe.challengeForm) signals.push('challenge_form');
    if (probe.challengeScript) signals.push('challenge_script');
    if (probe.jsInterstitialMarkers) signals.push('interstitial_marker');
    return { kind: 'js_interstitial', clear: false, retryable: true, signals };
  }

  if (probe.captchaMarkers) {
    signals.push('dom_captcha');
    return { kind: 'captcha', clear: false, retryable: true, signals };
  }

  return { kind: 'none', clear: true, retryable: false, signals };
}

/**
 * Runs inside the page. Kept dependency-free and self-contained because both
 * Puppeteer and Playwright serialize it into the browser.
 */
export function probeDomChallengeState(): DomChallengeProbe {
  const doc = document;
  const html = doc.documentElement ? doc.documentElement.outerHTML : '';
  const bodyText = doc.body ? doc.body.innerText || doc.body.textContent || '' : '';
  const roots: Array<Document | ShadowRoot> = [doc];
  const visited = new Set<Document | ShadowRoot>();
  let scannedNodes = 0;

  for (let index = 0; index < roots.length && index < 128; index += 1) {
    const root = roots[index]!;
    if (visited.has(root)) continue;
    visited.add(root);
    let nodes: NodeListOf<Element>;
    try {
      nodes = root.querySelectorAll('*');
    } catch {
      continue;
    }
    for (let i = 0; i < nodes.length && scannedNodes < 5000; i += 1, scannedNodes += 1) {
      const element = nodes[i] as HTMLElement;
      if (element.shadowRoot && roots.length < 128) {
        roots.push(element.shadowRoot);
      }
    }
  }

  const queryAll = (selector: string): Element[] => {
    const results: Element[] = [];
    for (const root of roots) {
      try {
        results.push(...Array.from(root.querySelectorAll(selector)));
      } catch {
        // Ignore selectors unsupported by a shadow root implementation.
      }
    }
    return results;
  };

  const turnstileIframes = queryAll(
    'iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"]',
  ).length;
  const turnstileWidgets = queryAll(
    '.cf-turnstile, [data-turnstile], #cf-challenge-stage .cf-turnstile',
  ).length;
  let turnstileShadowWidgets = 0;
  for (const root of visited) {
    if (root === doc) continue;
    try {
      turnstileShadowWidgets += root.querySelectorAll(
        '.cf-turnstile, iframe[src*="challenges.cloudflare.com"], [data-turnstile]',
      ).length;
    } catch {
      // Ignore inaccessible shadow roots.
    }
  }

  const challengeScript =
    queryAll(
      'script[src*="/cdn-cgi/challenge-platform/"], script[src*="challenges.cloudflare.com/cdn-cgi/"]',
    ).length > 0;
  const challengeForm =
    queryAll(
      '#challenge-form, #challenge-stage, #challenge-running, #cf-challenge-running, #cf-please-wait, #cf-wrapper, .cf-browser-verification',
    ).length > 0;

  const text = `${bodyText}\n${html}`;
  const ipBlockMarkers =
    /error\s*(?:code\s*)?1(?:0(?:0[678]|1[015])|020)\b|sorry,\s*you\s*have\s*been\s*blocked|your\s*ip\s*has\s*been\s*banned|ip\s*(?:address\s*)?(?:is\s*)?blocked|access\s*denied/i.test(
      text,
    );
  const jsInterstitialMarkers =
    /just\s*a\s*moment|checking\s*your\s*browser|cf-browser-verification|__cf_chl_|cf-chl-|enable\s*javascript\s*and\s*cookies/i.test(
      text,
    );
  const captchaMarkers =
    queryAll(
      'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .g-recaptcha, .h-captcha, [data-sitekey]:not(.cf-turnstile)',
    ).length > 0 ||
    /verify\s*you\s*are\s*human|prove\s*you\s*are\s*not\s*a\s*robot/i.test(bodyText);

  const title = doc.title || '';
  return {
    href: typeof location !== 'undefined' ? location.href : '',
    title,
    readyState: doc.readyState,
    htmlSnippet: html.slice(0, 1200),
    bodyTextSnippet: bodyText.slice(0, 500),
    challengeScript,
    challengeForm,
    jsInterstitialMarkers,
    turnstileIframes,
    turnstileWidgets,
    turnstileShadowWidgets,
    ipBlockMarkers,
    captchaMarkers,
  };
}

/**
 * Finds a clickable point on a Turnstile widget, including widgets rendered inside
 * shadow roots. Returns viewport coordinates for the checkbox area.
 */
export function findTurnstileClickPointDom(): { x: number; y: number } | null {
  const doc = document;
  const roots: Array<Document | ShadowRoot> = [doc];
  const visited = new Set<Document | ShadowRoot>();
  for (let index = 0; index < roots.length && index < 64; index += 1) {
    const root = roots[index]!;
    if (visited.has(root)) continue;
    visited.add(root);
    try {
      const all = root.querySelectorAll('*');
      for (let i = 0; i < all.length && roots.length < 64; i += 1) {
        const el = all[i] as HTMLElement;
        if (el.shadowRoot) roots.push(el.shadowRoot);
      }
    } catch {
      // Ignore inaccessible roots.
    }
  }

  const selector =
    '.cf-turnstile, iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], [data-turnstile]';
  for (const root of roots) {
    let candidates: Element[];
    try {
      candidates = Array.from(root.querySelectorAll(selector));
    } catch {
      continue;
    }
    for (const candidate of candidates) {
      const rect = candidate.getBoundingClientRect();
      if (rect.width < 20 || rect.height < 12) continue;
      // Checkbox sits near the left edge of the widget; add a small jitter later.
      return {
        x: Math.max(0, rect.left + Math.min(30, rect.width / 3)),
        y: Math.max(0, rect.top + rect.height / 2),
      };
    }
  }
  return null;
}

/** Exponential backoff with full jitter, bounded so retries never storm an origin. */
export function computeBackoffMs(attempt: number, baseMs = 500, maxMs = 10000): number {
  const exponent = Math.max(0, attempt - 1);
  const cap = Math.min(maxMs, baseMs * 2 ** exponent);
  const floor = Math.ceil(cap / 2);
  return floor + Math.floor(Math.random() * (cap - floor + 1));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Waits for a browser-loaded challenge to clear, using explicit probe/token checks.
 * Turnstile widgets get one realistic interaction attempt; stalls escalate to the
 * manual-solve hook when one is registered.
 */
export async function resolveBrowserChallenge(
  options: ChallengeResolutionOptions,
): Promise<ChallengeResolutionResult> {
  const start = Date.now();
  const deadline = start + Math.max(0, options.timeoutMs);
  const pollIntervalMs = Math.max(100, options.pollIntervalMs ?? 300);
  const escalationAttempt = Math.max(1, options.minAttemptsBeforeEscalation ?? 2);
  const handler = options.onManualSolve === undefined ? manualSolveHandler : options.onManualSolve;

  let attempts = 0;
  let kind: ChallengeKind = 'unknown';
  let lastProbe: DomChallengeProbe | null = null;
  let lastToken: ClearanceTokenState = { present: false, valid: false, expiresAtMs: null };
  let retryable = true;
  let interactedWithTurnstile = false;
  let escalated = false;

  const check = async (): Promise<{
    done: boolean;
    clear: boolean;
    assessment: BrowserChallengeAssessment;
  }> => {
    attempts += 1;
    const probe = await options.evaluateProbe();
    lastProbe = probe;
    const cookies = await options.getCookies();
    lastToken = inspectClearanceCookies(cookies);
    const assessment = classifyDomProbe(probe);
    kind = assessment.kind;
    retryable = assessment.retryable;

    if (assessment.clear) {
      // A page that looks clear is accepted even if cf_clearance is absent; some
      // challenges render the target document without setting the cookie.
      return { done: true, clear: true, assessment };
    }

    if (assessment.kind === 'ip_block') {
      return { done: true, clear: false, assessment };
    }

    if (assessment.kind === 'turnstile' && !interactedWithTurnstile && options.onTurnstile) {
      interactedWithTurnstile = true;
      try {
        await options.onTurnstile();
      } catch {
        // Interaction failures fall through to polling and escalation.
      }
      // Give the widget a chance to react before re-probing.
      await delay(Math.min(400, Math.max(0, deadline - Date.now())));
    }

    if (handler && !escalated && attempts >= escalationAttempt) {
      escalated = true;
      const snapshot = lastProbe
        ? buildBrowserChallengeSnapshot({
            url: options.url,
            kind: assessment.kind,
            attempt: attempts,
            probe: lastProbe,
            statusCode: options.statusCode,
          })
        : undefined;
      try {
        await handler({
          url: options.url,
          kind: assessment.kind,
          attempt: attempts,
          proxyUrl: options.proxyUrl,
          snapshot,
        });
      } catch {
        // Manual-solve failures are reported by the surrounding flow.
      }
    }

    return { done: false, clear: false, assessment };
  };

  let finalAssessment: BrowserChallengeAssessment = {
    kind: 'unknown',
    clear: false,
    retryable: true,
    signals: [],
  };

  while (Date.now() < deadline) {
    try {
      const outcome = await check();
      finalAssessment = outcome.assessment;
      if (outcome.done) {
        const snapshot =
          !outcome.clear && lastProbe
            ? buildBrowserChallengeSnapshot({
                url: options.url,
                kind,
                attempt: attempts,
                probe: lastProbe,
                statusCode: options.statusCode,
              })
            : undefined;
        return {
          solved: outcome.clear,
          kind,
          attempts,
          latencyMs: Date.now() - start,
          token: lastToken,
          snapshot,
          escalated,
          retryable,
        };
      }
    } catch {
      retryable = true;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(pollIntervalMs + Math.floor(Math.random() * 100), remaining));
  }

  return {
    solved: false,
    kind,
    attempts,
    latencyMs: Date.now() - start,
    token: lastToken,
    snapshot: lastProbe
      ? buildBrowserChallengeSnapshot({
          url: options.url,
          kind,
          attempt: attempts,
          probe: lastProbe,
          statusCode: options.statusCode,
        })
      : undefined,
    escalated,
    retryable: finalAssessment.retryable && retryable,
  };
}

/** Maps a challenge kind to a stable short label for structured logs. */
export function challengeKindLabel(kind: ChallengeKind): string {
  switch (kind) {
    case 'js_interstitial':
      return 'JS interstitial';
    case 'turnstile':
      return 'Turnstile';
    case 'captcha':
      return 'CAPTCHA';
    case 'ip_block':
      return 'IP block';
    case 'rate_limit':
      return 'Rate limit';
    case 'none':
      return 'None';
    default:
      return 'Cloudflare challenge';
  }
}
