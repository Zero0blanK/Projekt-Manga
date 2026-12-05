import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const buildDiagnosticReport = vi.fn();
vi.mock('@/lib/diagnostics', () => ({ buildDiagnosticReport: () => buildDiagnosticReport() }));
vi.mock('@/lib/clipboard', () => ({ copyToClipboard: vi.fn() }));
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }));

const { DiagnosticReportButton } = await import('@/components/settings/diagnostic-report-button');

const SAMPLE_REPORT = [
  '## Projekt Manga diagnostic report',
  '',
  '### Likely problems',
  '- API check failed with `502`',
  '',
  '| Engine | State |',
  '| --- | --- |',
  '| Anime engine | running |',
].join('\n');

describe('diagnostic report dialog', () => {
  beforeEach(() => {
    buildDiagnosticReport.mockReset();
    buildDiagnosticReport.mockResolvedValue(SAMPLE_REPORT);
  });

  it('defaults to Markdown preview, toggles to raw Markdown, and restores focus on close', async () => {
    const user = userEvent.setup();
    render(<DiagnosticReportButton />);
    const trigger = screen.getByRole('button', { name: 'Review diagnostic report' });

    await user.click(trigger);
    expect(await screen.findByRole('dialog', { name: 'Review diagnostic report' })).toBeVisible();

    // Renders formatted Markdown preview by default (headings, tables, inline code).
    expect(screen.getByRole('region', { name: 'Diagnostic report preview' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Projekt Manga diagnostic report' })).toBeVisible();
    expect(screen.getByRole('table')).toBeVisible();
    expect(screen.getByText('Anime engine')).toBeVisible();

    // Switching to raw Markdown reveals the read-only textarea with the full source.
    await user.click(screen.getByRole('button', { name: 'Markdown' }));
    expect(screen.getByRole('textbox', { name: 'Diagnostic report contents' })).toHaveValue(
      SAMPLE_REPORT,
    );

    await user.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(trigger).toHaveFocus());
  });
});
