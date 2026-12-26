import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SplashIntro } from '@/components/splash-intro';
import { SPLASH_SKIP_ATTR } from '@/lib/splash';

describe('SplashIntro', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.documentElement.removeAttribute(SPLASH_SKIP_ATTR);
  });

  afterEach(() => {
    cleanup();
    document.documentElement.removeAttribute(SPLASH_SKIP_ATTR);
    vi.useRealTimers();
  });

  it('skips immediately when SPLASH_SKIP_ATTR is present on <html>', () => {
    document.documentElement.setAttribute(SPLASH_SKIP_ATTR, '1');
    const onFinish = vi.fn();

    const { container } = render(<SplashIntro ready={false} onFinish={onFinish} />);

    expect(container.querySelector('.splash-root')).toBeNull();
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it('renders the manga panel lockup and transitions in -> hold -> out -> done when ready', () => {
    const onFinish = vi.fn();
    const { container, rerender } = render(<SplashIntro ready={false} onFinish={onFinish} />);

    const root = container.querySelector('.splash-root');
    expect(root).not.toBeNull();
    expect(root?.getAttribute('data-phase')).toBe('in');
    expect(root?.getAttribute('data-ready')).toBe('false');
    expect(container.querySelector('img.splash-chibi-img')?.getAttribute('src')).toBe(
      '/assets/peek-chibi.webp',
    );
    expect(container.querySelector('.splash-kicker-text')?.textContent).toBe('PROJEKT');
    expect(container.querySelector('.splash-wordmark')?.textContent).toBe('MANGA');

    // Enters hold after entrance choreography completes.
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(root?.getAttribute('data-phase')).toBe('hold');
    expect(onFinish).not.toHaveBeenCalled();

    // Flipping ready completes the short tail, then exits and unmounts cleanly.
    rerender(<SplashIntro ready={true} onFinish={onFinish} />);
    expect(root?.getAttribute('data-ready')).toBe('true');

    act(() => {
      vi.advanceTimersByTime(320);
    });
    expect(root?.getAttribute('data-phase')).toBe('out');

    act(() => {
      vi.advanceTimersByTime(420);
    });
    expect(container.querySelector('.splash-root')).toBeNull();
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it('allows immediate skip on pointerdown or keydown without calling onFinish twice', () => {
    const onFinish = vi.fn();
    const { container } = render(<SplashIntro ready={false} onFinish={onFinish} />);

    fireEvent.pointerDown(window);
    fireEvent.keyDown(window, { key: 'Escape' });

    expect(container.querySelector('.splash-root')?.getAttribute('data-phase')).toBe('out');

    act(() => {
      vi.advanceTimersByTime(420);
    });
    expect(container.querySelector('.splash-root')).toBeNull();
    expect(onFinish).toHaveBeenCalledTimes(1);
  });
});
