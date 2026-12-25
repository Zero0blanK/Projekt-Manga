// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PasswordInput } from '@/components/ui/input';
import {
  SharedStorageControl,
  type DesktopStorageState,
} from '@/components/settings/shared-storage-control';

describe('PasswordInput', () => {
  afterEach(() => {
    cleanup();
  });

  it('hides native Edge/WebView2 reveal buttons and renders a single toggle button', () => {
    const { container } = render(<PasswordInput aria-label="Password" defaultValue="secret123" />);
    const input = container.querySelector('input');
    expect(input).not.toBeNull();
    expect(input?.getAttribute('type')).toBe('password');
    expect(input?.className).toContain('[&::-ms-reveal]:hidden');
    expect(input?.className).toContain('[&::-ms-clear]:hidden');

    const buttons = container.querySelectorAll('button');
    expect(buttons.length).toBe(1);
    expect(buttons[0]?.getAttribute('aria-label')).toBe('Show password');

    fireEvent.click(buttons[0]!);
    expect(input?.getAttribute('type')).toBe('text');
    expect(buttons[0]?.getAttribute('aria-label')).toBe('Hide password');
  });
});

describe('SharedStorageControl', () => {
  afterEach(() => {
    cleanup();
    delete (window as unknown as { desktop?: unknown }).desktop;
  });

  it('shows a shared-by-default badge on Web when the desktop bridge is absent', () => {
    render(<SharedStorageControl />);
    expect(screen.getByText('Share data with Desktop')).toBeTruthy();
    expect(screen.getByText('Shared by default')).toBeTruthy();
  });

  it('defaults to shared on Desktop, toggles to separate, and offers a one-click restart', async () => {
    const initial: DesktopStorageState = {
      supported: true,
      shared: true,
      activeShared: true,
      restartRequired: false,
      envOverridden: false,
      activePath: 'C:\\repo\\apps\\server\\data',
      sharedPath: 'C:\\repo\\apps\\server\\data',
      separatePath: 'C:\\Users\\april\\AppData\\Roaming\\@projekt-manga\\desktop',
    };
    const setShared = vi.fn(async (next: boolean) => ({
      success: true,
      data: {
        ...initial,
        shared: next,
        restartRequired: next !== initial.activeShared,
      },
    }));
    const relaunch = vi.fn(async () => ({ success: true }));
    const openPath = vi.fn(async () => ({ success: true }));

    (window as unknown as { desktop?: unknown }).desktop = {
      storage: {
        getState: vi.fn(async () => ({ success: true, data: initial })),
        setShared,
        relaunch,
      },
      openPath,
    };

    render(<SharedStorageControl />);

    const toggle = await screen.findByRole('switch', {
      name: 'Share database, library, and settings between Web and Desktop',
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(setShared).toHaveBeenCalledWith(false);
    });

    const restartBtn = await screen.findByRole('button', { name: /Restart now/i });
    fireEvent.click(restartBtn);
    await waitFor(() => {
      expect(relaunch).toHaveBeenCalledTimes(1);
    });
  });
});
