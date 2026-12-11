import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Toaster } from '@/components/ui/toaster';
import { toast, useToast } from '@/hooks/use-toast';

function Harness() {
  const { dismiss, toasts } = useToast();
  return (
    <>
      <button onClick={() => dismiss()}>Dismiss all</button>
      <output aria-label="Retained notifications">{toasts.length}</output>
      <Toaster />
    </>
  );
}

describe('toast dismissal', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss all' }));
    act(() => vi.runAllTimers());
    vi.useRealTimers();
  });
  it('automatically hides a normal toast after five seconds', () => {
    render(<Harness />);
    act(() => {
      toast({ description: 'Saved' });
    });
    expect(screen.getByText('Saved')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(5000));
    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
  });
  it.each([0, 1000])(
    'automatically dismisses a new toast %i ms after a paused toast is closed',
    (delay) => {
      render(<Harness />);
      let first: ReturnType<typeof toast>;
      act(() => {
        first = toast({ description: 'First' });
      });
      fireEvent(window, new Event('blur'));
      act(() => first.dismiss());
      act(() => vi.advanceTimersByTime(delay));
      fireEvent(window, new Event('focus'));
      act(() => {
        toast({ description: 'Second' });
      });
      act(() => vi.advanceTimersByTime(5000));
      expect(screen.queryByText('Second')).not.toBeInTheDocument();
    },
  );
  it('keeps custom durations independent when another toast closes', () => {
    render(<Harness />);
    act(() => {
      toast({ description: 'Short', duration: 1000 });
      toast({ description: 'Long', duration: 8000 });
    });
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.queryByText('Short')).not.toBeInTheDocument();
    expect(screen.getByText('Long')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(6999));
    expect(screen.getByText('Long')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText('Long')).not.toBeInTheDocument();
  });
  it('pauses while the window is blurred and resumes on focus', () => {
    render(<Harness />);
    act(() => {
      toast({ description: 'Reading' });
    });
    act(() => vi.advanceTimersByTime(2000));
    fireEvent(window, new Event('blur'));
    act(() => vi.advanceTimersByTime(10000));
    expect(screen.getByText('Reading')).toBeInTheDocument();
    fireEvent(window, new Event('focus'));
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.queryByText('Reading')).not.toBeInTheDocument();
  });
  it('closes manually and removes dismissed state after one second', () => {
    render(<Harness />);
    act(() => {
      toast({ description: 'Dismiss me' });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close notification' }));
    expect(screen.queryByText('Dismiss me')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Retained notifications')).toHaveTextContent('1');
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByLabelText('Retained notifications')).toHaveTextContent('0');
  });

  it('offers to copy only an error that came with details', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    render(<Harness />);
    act(() => {
      toast({ variant: 'destructive', description: "You're offline." });
      toast({
        variant: 'destructive',
        description: 'Install failed.',
        copyText: 'Install failed: VerifyError: Stack map mismatch',
      });
    });

    const copyButtons = screen.getAllByRole('button', { name: 'Copy error' });
    expect(copyButtons).toHaveLength(1);

    await act(async () => {
      fireEvent.click(copyButtons[0]!);
    });
    expect(writeText).toHaveBeenCalledWith('Install failed: VerifyError: Stack map mismatch');
    expect(screen.getByRole('button', { name: 'Error copied' })).toBeInTheDocument();
  });

  it('stacks the newest in front, and closes the gap when it leaves', () => {
    render(<Harness />);
    act(() => {
      toast({ description: 'Older' });
      toast({ description: 'Newer' });
    });
    const at = (text: string) => screen.getByText(text).closest<HTMLElement>('[data-toast]')!;
    expect(at('Newer').dataset.front).toBe('true');
    expect(at('Older').style.getPropertyValue('--index')).toBe('1');
    fireEvent.click(screen.getAllByRole('button', { name: 'Close notification' })[0]!);
    expect(at('Older').dataset.front).toBe('true');
  });
});
