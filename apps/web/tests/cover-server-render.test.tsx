import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { Cover } from '@/components/cover';

vi.mock('@/components/discover/content-privacy', () => ({
  useContentPrivacy: () => [{ blurAdult: false }],
  isAdultSource: () => false,
}));
vi.mock('@/lib/extensions-store', () => ({ useInstalledExtensions: () => ({ installed: [] }) }));
vi.mock('@/lib/library-store', () => ({ useSources: () => ({ sources: [] }) }));

afterEach(() => vi.unstubAllGlobals());

// A title page's cover is a priority one; touching window while the server renders it threw,
// and the whole page fell back to client rendering (React error #419).
it('server-renders a priority cover', () => {
  vi.stubGlobal('window', undefined);
  expect(() =>
    renderToString(<Cover src="/api/cache/manga-1/thumbnail" alt="Cover" priority />),
  ).not.toThrow();
});
