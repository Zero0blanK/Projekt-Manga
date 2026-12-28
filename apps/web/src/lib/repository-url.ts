/** Unwraps `tachiyomi://`, `mihon://`, or `aniyomi://` add-repo deep links if pasted. */
export function unwrapRepoDeepLink(text: string): string {
  if (/^(?:tachiyomi|mihon|aniyomi):\/\//i.test(text)) {
    try {
      const inner = new URL(text).searchParams.get('url')?.trim();
      if (inner) return inner;
    } catch {
      return text;
    }
  }
  return text;
}

/** Returns a reason the text can't be a repository URL, or null when it can. */
export function repositoryUrlProblem(text: string): string | null {
  let url: URL;
  try {
    url = new URL(unwrapRepoDeepLink(text));
  } catch {
    return 'Enter the full address, starting with https://.';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return 'Use an https:// address.';
  }
  return null;
}

/** Hosts whose first path segment is the account that owns the repository. */
const OWNER_PATH_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'gitlab.com',
  'codeberg.org',
  'bitbucket.org',
]);

function ownerFromUrl(text: string | null | undefined): string | null {
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split('/').filter(Boolean);
  if (OWNER_PATH_HOSTS.has(host)) {
    const owner = segments[0];
    if (!owner) return null;
    try {
      return decodeURIComponent(owner);
    } catch {
      return owner;
    }
  }
  // jsDelivr GitHub mirror: cdn.jsdelivr.net/gh/<owner>/<repo>@...
  if (host === 'cdn.jsdelivr.net' && segments[0]?.toLowerCase() === 'gh' && segments[1]) {
    try {
      return decodeURIComponent(segments[1]);
    } catch {
      return segments[1];
    }
  }
  // GitHub / GitLab Pages: <owner>.github.io or <owner>.gitlab.io
  const pages = host.match(/^([^.]+)\.(?:github|gitlab)\.io$/);
  return pages ? pages[1] : null;
}

/** Extracts `<owner>` from a legacy `owner/repo` slug stored before author-only naming. */
function ownerFromSlugName(name: string | null | undefined): string | null {
  const trimmed = name?.trim();
  if (!trimmed || /\s/.test(trimmed) || /^https?:\/\//i.test(trimmed)) return null;
  const parts = trimmed.split('/').filter(Boolean);
  return parts.length === 2 ? parts[0] : null;
}

/** Who publishes a repository's sources: the owning account on a known code host (from the
 * repository's own address first, then its website), else the name the repository gives
 * itself, else its address. */
export function repositoryPublisher(repository: {
  url: string;
  website?: string | null;
  name?: string | null;
}): string {
  return (
    ownerFromUrl(repository.url) ??
    ownerFromUrl(repository.website) ??
    (repository.name || repository.url)
  );
}

/**
 * A repository's author as Discover credits it: `@owner` for an account on a known code
 * host, else the repository's own name or address as it is (an "@" on an address would
 * read as an account that doesn't exist).
 */
export function repositoryAuthor(repository: {
  url: string;
  website?: string | null;
  name?: string | null;
}): string {
  const owner =
    ownerFromUrl(repository.url) ??
    ownerFromUrl(repository.website) ??
    ownerFromSlugName(repository.name);
  return owner ? `@${owner}` : repository.name || repository.url;
}
