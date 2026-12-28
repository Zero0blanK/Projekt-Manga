/**
 * Single source of truth for "does this response body look like a bot-block". Deliberately
 * has zero imports: sourceError.ts pulls it in and must stay dependency-free because every
 * source imports it.
 */
export const BAN_PATTERNS: RegExp[] = [
  /access\s*denied/i,
  /forbidden/i,
  /blocked/i,
  /banned/i,
  /rate\s*limit/i,
  /too\s*many\s*requests/i,
  /ip\s*blocked/i,
  /your\s*ip\s*has\s*been\s*banned/i,
  /please\s*try\s*again\s*later/i,
  /temporarily\s*unavailable/i,
];

export const CLOUDFLARE_PATTERNS: RegExp[] = [
  /cf-browser-verification/i,
  /cf-challenge/i,
  /just\s*a\s*moment/i,
  /checking\s*your\s*browser/i,
  /you\s*are\s*being\s*redirected/i,
  /ddos-guard/i,
  /__cf_chl_/i,
  /cdn-cgi\/challenge-platform/i,
  /cf-chl-bypass/i,
];

export const JS_INTERSTITIAL_PATTERNS: RegExp[] = [
  ...CLOUDFLARE_PATTERNS,
  /enable\s*javascript\s*and\s*cookies/i,
  /please\s*wait\s*while\s*we\s*verify/i,
  /id="challenge-running"/i,
  /id="challenge-stage"/i,
  /id="challenge-form"/i,
  /id="cf-please-wait"/i,
];

export const TURNSTILE_PATTERNS: RegExp[] = [
  /cf-turnstile/i,
  /challenges\.cloudflare\.com\/(?:turnstile|cdn-cgi\/challenge-platform)/i,
  /turnstile\.render/i,
  /data-turnstile/i,
];

export const IP_BLOCK_PATTERNS: RegExp[] = [
  /error\s*(?:code\s*)?1(?:0(?:0[678]|1[015])|020)\b/i,
  /sorry,\s*you\s*have\s*been\s*blocked/i,
  /your\s*ip\s*has\s*been\s*banned/i,
  /ip\s*(?:address\s*)?(?:is\s*)?blocked/i,
  /you\s*have\s*been\s*blocked/i,
  /access\s*denied/i,
  /cf-error-code[^0-9]*1(?:0(?:0[678]|1[015])|020)\b/i,
  /banned\s*ip/i,
];

export const RATE_LIMIT_PATTERNS: RegExp[] = [
  /too\s*many\s*requests/i,
  /rate\s*limit/i,
  /error\s*(?:code\s*)?1015\b/i,
];

export const CAPTCHA_PATTERNS: RegExp[] = [
  /recaptcha/i,
  /hcaptcha/i,
  /captcha/i,
  /g-recaptcha/i,
  /h-captcha/i,
  /verify\s*you\s*are\s*human/i,
  /prove\s*you\s*are\s*not\s*a\s*robot/i,
];

export function matchesAny(patterns: RegExp[], html: string): boolean {
  return patterns.some((pattern) => pattern.test(html));
}
