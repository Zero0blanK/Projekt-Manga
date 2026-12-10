import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ReaderProgressBar } from '@/components/reader/reader-progress-bar';

/** Gives the track a 200px box starting at x = 0. */
function sizeTrack(track: HTMLElement) {
  track.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 200, height: 28, right: 200, bottom: 28, x: 0, y: 0 }) as DOMRect;
}

describe('the reader footer', () => {
  it('goes to the page whose stretch of the track was pressed', () => {
    const onSeek = vi.fn();
    render(<ReaderProgressBar page={1} totalPages={10} onSeek={onSeek} />);
    const track = screen.getByRole('slider', { name: 'Page' });
    sizeTrack(track);
    // 10 pages over 200px: page 5 is 80–100px; 99px is still page 5, 100px is page 6.
    fireEvent.pointerDown(track, { button: 0, clientX: 99, pointerId: 1 });
    fireEvent.pointerUp(track, { button: 0, clientX: 99, pointerId: 1 });
    expect(onSeek).toHaveBeenLastCalledWith(5);
    fireEvent.pointerDown(track, { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerUp(track, { button: 0, clientX: 100, pointerId: 1 });
    expect(onSeek).toHaveBeenLastCalledWith(6);
    fireEvent.pointerDown(track, { button: 0, clientX: 200, pointerId: 1 });
    fireEvent.pointerUp(track, { button: 0, clientX: 200, pointerId: 1 });
    expect(onSeek).toHaveBeenLastCalledWith(10);
  });

  it('takes a typed page number, kept within the chapter', async () => {
    const user = userEvent.setup();
    const onSeek = vi.fn();
    render(<ReaderProgressBar page={3} totalPages={12} onSeek={onSeek} />);
    await user.click(screen.getByRole('button', { name: /Page 3 of 12/ }));
    await user.keyboard('7{Enter}');
    expect(onSeek).toHaveBeenLastCalledWith(7);
    await user.click(screen.getByRole('button', { name: /Page 3 of 12/ }));
    await user.keyboard('40{Enter}');
    expect(onSeek).toHaveBeenLastCalledWith(12);
  });

  it('moves a page at a time with the arrow keys', async () => {
    const user = userEvent.setup();
    const onSeek = vi.fn();
    render(<ReaderProgressBar page={4} totalPages={12} onSeek={onSeek} />);
    screen.getByRole('slider', { name: 'Page' }).focus();
    await user.keyboard('{ArrowRight}');
    expect(onSeek).toHaveBeenLastCalledWith(5);
    await user.keyboard('{End}');
    expect(onSeek).toHaveBeenLastCalledWith(12);
  });
});
