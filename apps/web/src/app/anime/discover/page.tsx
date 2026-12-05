import { redirect } from 'next/navigation';

/**
 * `/anime/discover` is retired in favour of the unified `/discover?kind=anime`.
 * Redirects while preserving any query parameters (`view`, `source`, `tab`, `q`).
 */
export default async function AnimeDiscoverRedirectPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const incoming = await searchParams;
  const next = new URLSearchParams();
  next.set('kind', 'anime');
  for (const [key, value] of Object.entries(incoming)) {
    if (key === 'kind' || value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) next.append(key, item);
    } else {
      next.set(key, value);
    }
  }
  redirect(`/discover?${next.toString()}`);
}
