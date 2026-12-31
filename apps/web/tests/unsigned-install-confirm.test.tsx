import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  clearTrustedUnsignedAuthors,
  getTrustedUnsignedAuthors,
  untrustUnsignedAuthor,
  WARN_UNSIGNED_REPOSITORIES,
  useUnsignedInstallConfirm,
} from '@/hooks/use-unsigned-install-confirm';
import { actions, getSetting } from '@/lib/app-store';
import { findInstallableSource } from '@/lib/external-backup/mapping';

/** Shows the warning's dialog, and keeps what each ask resolved to. */
function Harness({ answers }: { answers: boolean[] }) {
  const { confirmUnsigned, dialog } = useUnsignedInstallConfirm();
  return (
    <>
      <button type="button" onClick={() => void confirmUnsigned().then((yes) => answers.push(yes))}>
        Install
      </button>
      {dialog}
    </>
  );
}

afterEach(() => {
  cleanup();
  act(() => {
    actions.setSetting(WARN_UNSIGNED_REPOSITORIES, true);
    clearTrustedUnsignedAuthors();
  });
});

describe('the unsigned repository warning', () => {
  it('stops asking once "Don\'t ask again" is ticked and Install anyway chosen', async () => {
    const user = userEvent.setup();
    const answers: boolean[] = [];
    render(<Harness answers={answers} />);

    await user.click(screen.getByRole('button', { name: 'Install' }));
    await user.click(await screen.findByRole('checkbox', { name: "Don't ask again" }));
    await user.click(screen.getByRole('button', { name: 'Install anyway' }));
    expect(answers).toEqual([true]);
    expect(getSetting(WARN_UNSIGNED_REPOSITORIES, true)).toBe(false);

    // The next install goes ahead without the dialog.
    await user.click(screen.getByRole('button', { name: 'Install' }));
    await act(async () => undefined);
    expect(answers).toEqual([true, true]);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('trusts a specific author without silencing other unsigned authors, and resolves queued prompts for that author', async () => {
    const user = userEvent.setup();
    const results: string[] = [];
    function AuthorHarness() {
      const { confirmUnsigned, dialog } = useUnsignedInstallConfirm();
      return (
        <>
          <button
            type="button"
            onClick={() => {
              void confirmUnsigned({
                name: 'Source A1',
                kind: 'apk',
                author: '@author-a',
              }).then((ok) => results.push(`A1:${ok}`));
              void confirmUnsigned({
                name: 'Source A2',
                kind: 'apk',
                author: '@author-a',
              }).then((ok) => results.push(`A2:${ok}`));
              void confirmUnsigned({
                name: 'Source B1',
                kind: 'apk',
                author: '@author-b',
              }).then((ok) => results.push(`B1:${ok}`));
            }}
          >
            Queue mixed authors
          </button>
          <button
            type="button"
            onClick={() =>
              void confirmUnsigned({
                name: 'Source A3',
                kind: 'apk',
                author: '@author-a',
              }).then((ok) => results.push(`A3:${ok}`))
            }
          >
            Install A3
          </button>
          {dialog}
        </>
      );
    }

    render(<AuthorHarness />);
    await user.click(screen.getByRole('button', { name: 'Queue mixed authors' }));

    expect(await screen.findByText(/Source A1 from @author-a/)).toBeTruthy();
    await user.click(screen.getByRole('checkbox', { name: "Don't ask again for @author-a" }));
    await user.click(screen.getByRole('button', { name: 'Install anyway' }));

    // A2 (same author) is auto-approved; B1 (different author) still prompts.
    expect(await screen.findByText(/Source B1 from @author-b/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(results).toEqual(['A1:true', 'A2:true', 'B1:false']);
    expect(getSetting(WARN_UNSIGNED_REPOSITORIES, true)).toBe(true);
    expect(getTrustedUnsignedAuthors()).toEqual([{ key: 'author:@author-a', label: '@author-a' }]);

    // Subsequent prompt for @author-a resolves without opening a modal.
    await user.click(screen.getByRole('button', { name: 'Install A3' }));
    await act(async () => undefined);
    expect(results).toEqual(['A1:true', 'A2:true', 'B1:false', 'A3:true']);
    expect(screen.queryByRole('alertdialog')).toBeNull();

    // Revoking trust makes @author-a prompt again.
    act(() => untrustUnsignedAuthor('author:@author-a'));
    await user.click(screen.getByRole('button', { name: 'Install A3' }));
    expect(await screen.findByText(/Source A3 from @author-a/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
  });

  it('queues concurrent unsigned prompts in FIFO order instead of cancelling the first', async () => {
    const user = userEvent.setup();
    const results: string[] = [];
    function MultiHarness() {
      const { confirmUnsigned, dialog } = useUnsignedInstallConfirm();
      return (
        <>
          <button
            type="button"
            onClick={() => {
              void confirmUnsigned({ name: 'Source A', kind: 'apk' }).then((ok) =>
                results.push(`A:${ok}`),
              );
              void confirmUnsigned({ name: 'Source B', kind: 'apk' }).then((ok) =>
                results.push(`B:${ok}`),
              );
            }}
          >
            Queue two
          </button>
          {dialog}
        </>
      );
    }

    render(<MultiHarness />);
    await user.click(screen.getByRole('button', { name: 'Queue two' }));
    expect(await screen.findByText(/Source A/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Install anyway' }));

    expect(await screen.findByText(/Source B/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(results).toEqual(['A:true', 'B:false']);
  });

  it('keeps asking when the box is ticked but the install cancelled', async () => {
    const user = userEvent.setup();
    const answers: boolean[] = [];
    render(<Harness answers={answers} />);

    await user.click(screen.getByRole('button', { name: 'Install' }));
    await user.click(await screen.findByRole('checkbox', { name: "Don't ask again" }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(answers).toEqual([false]);
    expect(getSetting(WARN_UNSIGNED_REPOSITORIES, true)).toBe(true);
    expect(getTrustedUnsignedAuthors()).toEqual([]);
  });
});

describe('finding an import source to install', () => {
  const available = [
    { name: 'MangaDex', lang: 'en' },
    { name: 'MangaDex', lang: 'ja' },
    { name: 'Comick', lang: 'all' },
  ];

  it('matches the name as the import does, with the language suffix choosing between them', () => {
    expect(findInstallableSource('MangaDex (JA)', available)).toEqual({
      name: 'MangaDex',
      lang: 'ja',
    });
    expect(findInstallableSource('comick', available)).toEqual({ name: 'Comick', lang: 'all' });
    expect(findInstallableSource('Somewhere else', available)).toBeNull();
  });
});
