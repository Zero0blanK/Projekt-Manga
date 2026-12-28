const OWNER_PATH_HOSTS = new Set([
  'raw.githubusercontent.com',
  'github.com',
  'gitlab.com',
  'codeberg.org',
  'bitbucket.org',
]);

/**
 * A readable author/publisher name for an extension repository that publishes none, derived
 * generically from where it is hosted: the account/owner on common code hosts, Pages, or
 * jsDelivr mirrors (never `owner/repo`), else the site's own hostname.
 */
export function repositoryNameFromUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);
  const owner = OWNER_PATH_HOSTS.has(host)
    ? segments[0]
    : host === 'cdn.jsdelivr.net' && segments[0]?.toLowerCase() === 'gh'
      ? segments[1]
      : host.endsWith('.github.io') || host.endsWith('.gitlab.io')
        ? host.split('.')[0]
        : undefined;
  if (owner) return owner.charAt(0).toUpperCase() + owner.slice(1);
  return host.replace(/^www\./, '') || null;
}

/**
 * Normalizes a stored repository display name: if empty or a legacy `owner/repo` slug
 * persisted by an earlier build, derives the author name from `url`.
 */
export function normalizeRepositoryDisplayName(
  name: string | null | undefined,
  url: string,
): string | null {
  const trimmed = name?.trim() ?? '';
  const isLegacySlug =
    trimmed.length > 0 &&
    !/\s/.test(trimmed) &&
    !trimmed.includes('://') &&
    trimmed.split('/').filter(Boolean).length === 2;
  if (!trimmed || isLegacySlug) {
    return repositoryNameFromUrl(url);
  }
  return trimmed;
}
