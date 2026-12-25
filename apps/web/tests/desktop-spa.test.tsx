import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@projekt-manga/api-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '@/lib/query-client';
import { navigateTo, useRouter, useSearchParams } from '@/spa/next-shims/navigation';
import { SpaRouter } from '@/spa/routes';

const api = vi.hoisted(() => ({
  getMangaDetailsById: vi.fn(),
  getSourceMangaDetails: vi.fn(),
  getSources: vi.fn(),
}));

vi.mock('@projekt-manga/api-client', async (original) => ({
  ...(await original<typeof import('@projekt-manga/api-client')>()),
  ...api,
}));

vi.mock('@/app/discover/preview/[sourceId]/[mangaId]/client', () => ({
  SourcePreviewClient: ({ details }: { details: { title: string } }) => <h1>{details.title}</h1>,
}));

function open(path: string) {
  window.history.replaceState(null, '', path);
  return render(
    <QueryClientProvider client={queryClient}>
      <SpaRouter />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('desktop title routes', () => {
  it('retries a source outage with the exact source and title keys', async () => {
    const source = 'source:one';
    const key = 'title / literal%2F #?!';
    api.getSources.mockResolvedValue([{ id: source }]);
    api.getSourceMangaDetails
      .mockRejectedValueOnce(new ApiError('Source unavailable', 503, 'http'))
      .mockResolvedValueOnce({ title: 'Recovered title' });

    open(`/discover/preview/${encodeURIComponent(source)}/${encodeURIComponent(key)}`);
    expect(await screen.findByRole('heading', { name: "This title didn't load" })).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Recovered title' })).toBeVisible();
    expect(api.getSourceMangaDetails.mock.calls.map(([s, k]) => [s, k])).toEqual([
      [source, key],
      [source, key],
    ]);
  });

  it('shows a missing library title when the API actually returns 404', async () => {
    api.getMangaDetailsById.mockRejectedValue(new ApiError('Missing', 404, 'http'));
    open('/manga/missing');
    expect(
      await screen.findByRole('heading', { name: "This title isn't in your library" }),
    ).toBeVisible();
  });

  it('opens a missing page for a malformed link and keeps navigation working', async () => {
    api.getMangaDetailsById.mockRejectedValue(new ApiError('Missing', 404, 'http'));
    open('/manga/%ZZ');
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeVisible();
    expect(api.getMangaDetailsById).not.toHaveBeenCalled();
    act(() => navigateTo('/manga/another-title'));
    await waitFor(() =>
      expect(api.getMangaDetailsById).toHaveBeenCalledWith(
        'another-title',
        expect.any(AbortSignal),
      ),
    );
  });

  it('keeps relative links on the current route and excludes query text within a hash', async () => {
    function NavigationFixture() {
      const router = useRouter();
      const query = useSearchParams();
      return (
        <>
          <output>{query.get('section') ?? 'No query'}</output>
          <button type="button" onClick={() => router.push('#details?section=history')}>
            Show details
          </button>
          <button type="button" onClick={() => router.push('?section=library')}>
            Show library
          </button>
        </>
      );
    }

    window.history.replaceState(null, '', '/manga/title');
    render(<NavigationFixture />);
    await userEvent.click(screen.getByRole('button', { name: 'Show details' }));
    expect(window.location.pathname).toBe('/manga/title');
    expect(window.location.hash).toBe('#details?section=history');
    expect(screen.getByText('No query')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Show library' }));
    expect(window.location.pathname).toBe('/manga/title');
    expect(screen.getByText('library')).toBeVisible();
  });
});
