import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { actions } from '@/lib/app-store';
import {
  useUnsignedInstallConfirm,
  WARN_UNSIGNED_REPOSITORIES,
} from '@/hooks/use-unsigned-install-confirm';

function ApkInstallHarness() {
  const { confirmUnsigned, dialog } = useUnsignedInstallConfirm();
  const [result, setResult] = useState<string>('idle');
  return (
    <div>
      <button
        type="button"
        onClick={() =>
          void confirmUnsigned({ name: 'Atsumaru', kind: 'apk' }).then((ok) =>
            setResult(ok ? 'accepted' : 'cancelled'),
          )
        }
      >
        Install Atsumaru
      </button>
      <span data-testid="result">{result}</span>
      {dialog}
    </div>
  );
}

describe('unsigned APK install modal', () => {
  beforeEach(() => {
    actions.setSetting(WARN_UNSIGNED_REPOSITORIES, true);
  });

  it('shows a styled AlertDialog modal instead of window.confirm and handles confirm/cancel', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const user = userEvent.setup();
    render(<ApkInstallHarness />);

    await user.click(screen.getByRole('button', { name: 'Install Atsumaru' }));
    expect(nativeConfirm).not.toHaveBeenCalled();

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Install or update Atsumaru from an unsigned repository?');
    expect(dialog).toHaveTextContent('will run on your computer');

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByTestId('result')).toHaveTextContent('cancelled');

    await user.click(screen.getByRole('button', { name: 'Install Atsumaru' }));
    await user.click(screen.getByRole('button', { name: 'Install anyway' }));
    expect(screen.getByTestId('result')).toHaveTextContent('accepted');
    expect(nativeConfirm).not.toHaveBeenCalled();

    nativeConfirm.mockRestore();
  });
});
