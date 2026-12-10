import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const { setDownloadDirectory } = vi.hoisted(() => ({
  setDownloadDirectory: vi.fn(async (path: string) => ({ path })),
}));
vi.mock('@projekt-manga/api-client', () => ({
  getDownloadDirectory: vi.fn(async () => ({ path: 'C:\\Downloads\\ProjektManga' })),
  setDownloadDirectory,
  resetDownloadDirectory: vi.fn(async () => ({ path: 'C:\\Downloads\\ProjektManga' })),
}));

const { DownloadFolderField } = await import('@/components/settings/download-folder-field');

afterEach(() => {
  delete (window as { desktop?: unknown }).desktop;
  setDownloadDirectory.mockClear();
});

describe('DownloadFolderField', () => {
  it('saves the folder picked in the desktop app', async () => {
    const pickFolder = vi.fn(async () => ({ success: true, data: 'D:\\Manga' }));
    (window as { desktop?: unknown }).desktop = { pickFolder };
    render(<DownloadFolderField />);
    const browse = await screen.findByRole('button', { name: 'Browse…' });
    await waitFor(() => expect(browse).toBeEnabled());
    fireEvent.click(browse);
    await waitFor(() => expect(setDownloadDirectory).toHaveBeenCalledWith('D:\\Manga'));
    expect(await screen.findByDisplayValue('D:\\Manga')).toBeInTheDocument();
  });

  it('changes nothing when the dialog is cancelled', async () => {
    (window as { desktop?: unknown }).desktop = {
      pickFolder: vi.fn(async () => ({ success: true, data: null })),
    };
    render(<DownloadFolderField />);
    const browse = await screen.findByRole('button', { name: 'Browse…' });
    await waitFor(() => expect(browse).toBeEnabled());
    fireEvent.click(browse);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(setDownloadDirectory).not.toHaveBeenCalled();
  });

  it('has no Browse button in a plain browser', async () => {
    render(<DownloadFolderField />);
    await screen.findByDisplayValue('C:\\Downloads\\ProjektManga');
    expect(screen.queryByRole('button', { name: 'Browse…' })).not.toBeInTheDocument();
  });
});
