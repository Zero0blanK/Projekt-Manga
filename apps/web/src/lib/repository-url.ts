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
  if (OWNER_PATH_HOSTS.has(host)) {
    const owner = url.pathname.split('/').find(Boolean);
    if (!owner) return null;
    try {
      return decodeURIComponent(owner);
    } catch {
      return owner;
    }
  }
  // GitHub Pages: <owner>.github.io
  const pages = host.match(/^([^.]+)\.github\.io$/);
  return pages ? pages[1] : null;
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
  const owner = ownerFromUrl(repository.url) ?? ownerFromUrl(repository.website);
  return owner ? `@${owner}` : repository.name || repository.url;
}
