import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MangaPage } from '@/components/reader/manga-page';
import type { Manga } from '@/lib/manga-data';

const manga = { id: 'one-piece', title: 'One Piece' } as Manga;
const fetchMock = vi.fn();

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
  });
}

describe('MangaPage Mihon-style streaming progress ring', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('tracks exact byte progress with percentage inside the ring, then fades in the decoded page', async () => {
    let push!: (chunk: Uint8Array) => void;
    let end!: () => void;
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              push = (chunk) => controller.enqueue(chunk);
              end = () => controller.close();
            },
          }),
          { headers: { 'content-type': 'image/webp', 'content-length': '10' } },
        ),
    );
    const ready = vi.fn();

    render(
      <MangaPage
        manga={manga}
        pageNumber={3}
        totalPages={18}
        imageUrl="/api/source/image-proxy?url=https%3A%2F%2Fcdn.example%2Fp3.webp"
        onReady={ready}
      />,
    );
    await flush();

    const ring = screen.getByRole('progressbar', { name: 'Loading page 3' });
    expect(ring).toHaveAttribute('aria-valuenow', '0');
    expect(ring).toHaveTextContent('0%');
    expect(ring).toHaveTextContent('Page 3');

    push(new Uint8Array(4));
    await flush();
    expect(ring).toHaveAttribute('aria-valuenow', '40');
    expect(ring).toHaveTextContent('40%');

    push(new Uint8Array(6));
    end();
    await flush();

    const img = screen.getByRole('img', { name: /page 3 of 18/ });
    expect(img).toHaveAttribute('src', expect.stringMatching(/^blob:/));
    expect(img.className).toContain('opacity-0');

    fireEvent.load(img);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(img.className).toContain('opacity-100');
    expect(img.className).toContain('transition-opacity');
  });

  it('advances smoothly without Content-Length on chunked proxy responses', async () => {
    let push!: (chunk: Uint8Array) => void;
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              push = (chunk) => controller.enqueue(chunk);
            },
          }),
          { headers: { 'content-type': 'image/jpeg' } },
        ),
    );

    render(
      <MangaPage
        manga={manga}
        pageNumber={1}
        totalPages={5}
        imageUrl="/api/source/image-proxy?url=https%3A%2F%2Fcdn.example%2Fchunked.jpg"
      />,
    );
    await flush();

    const ring = screen.getByRole('progressbar', { name: 'Loading page 1' });
    expect(ring).not.toHaveAttribute('aria-valuenow');

    push(new Uint8Array(64 * 1024));
    await flush();
    const first = Number(ring.getAttribute('aria-valuenow'));
    expect(first).toBeGreaterThan(0);

    push(new Uint8Array(128 * 1024));
    await flush();
    const second = Number(ring.getAttribute('aria-valuenow'));
    expect(second).toBeGreaterThan(first);
    expect(second).toBeLessThan(100);
  });

  it('shows the retry alert on proxy failure and retries with a cache-busted URL', async () => {
    fetchMock
      .mockImplementationOnce(async () => new Response(null, { status: 502 }))
      .mockImplementationOnce(
        async () =>
          new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { 'content-type': 'image/png', 'content-length': '4' },
          }),
      );

    render(
      <MangaPage
        manga={manga}
        pageNumber={2}
        totalPages={10}
        imageUrl="/api/source/image-proxy?url=https%3A%2F%2Fcdn.example%2Fp2.png"
      />,
    );
    await flush();

    expect(screen.getByRole('alert')).toHaveTextContent('Page 2 could not load.');

    fireEvent.click(screen.getByRole('button', { name: 'Retry page 2' }));
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toContain('_pm_retry=');
    const img = screen.getByRole('img', { name: /page 2 of 10/ });
    fireEvent.load(img);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
