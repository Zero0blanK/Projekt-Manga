import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/lib/client-diagnostics', () => ({
  recordClientError: vi.fn(),
}));

import { RouteError } from '@/components/route-error';

const originalOnLine = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');

afterEach(() => {
  cleanup();
  if (originalOnLine) {
    Object.defineProperty(Navigator.prototype, 'onLine', originalOnLine);
  }
});

describe('RouteError', () => {
  it('renders the error alert, hint, back link, and invokes retry on Try again', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const retry = vi.fn();
    const user = userEvent.setup();

    try {
      render(
        <RouteError
          error={Object.assign(new Error('Network timeout'), { digest: 'err-1' })}
          retry={retry}
          title="Could not load title"
          hint="The source server did not respond in time."
          backHref="/discover"
          backLabel="Back to Discover"
        />,
      );

      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Could not load title' })).toBeInTheDocument();
      expect(screen.getByText('The source server did not respond in time.')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Back to Discover' })).toHaveAttribute(
        'href',
        '/discover',
      );

      await user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(retry).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('shows offline guidance and a Downloads link when navigator.onLine is false', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    Object.defineProperty(Navigator.prototype, 'onLine', {
      configurable: true,
      get: () => false,
    });

    try {
      render(
        <RouteError
          error={new Error('Failed to fetch')}
          retry={vi.fn()}
          title="Library unavailable"
          hint="Fallback hint"
        />,
      );

      expect(screen.getByText(/You're offline/i)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Downloads' })).toHaveAttribute('href', '/downloads');
    } finally {
      consoleError.mockRestore();
    }
  });
});
