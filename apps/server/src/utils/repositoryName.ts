/**
 * A readable name for an extension repository that publishes none, from where it is hosted:
 * the owner of a GitHub-hosted index ("yuzono" in raw.githubusercontent.com/yuzono/anime-repo/…
 * becomes "Yuzono"), else the site's own host name. Mihon and Aniyomi indexes carry no name
 * of their own, and a raw URL is a poor label.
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
  const owner =
    host === 'raw.githubusercontent.com' || host === 'github.com'
      ? segments[0]
      : host === 'cdn.jsdelivr.net' && segments[0] === 'gh'
        ? segments[1]
        : host.endsWith('.github.io') || host.endsWith('.gitlab.io')
          ? host.split('.')[0]
          : undefined;
  if (owner) return owner.charAt(0).toUpperCase() + owner.slice(1);
  return host.replace(/^www\./, '') || null;
}
