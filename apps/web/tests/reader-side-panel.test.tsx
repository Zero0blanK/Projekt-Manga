import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { actions, getAppState } from '@/lib/app-store';
import { queryClient, queryKeys } from '@/lib/query-client';
import { profilePreferenceKey } from '@/lib/profile-preferences';
import { withTitleSetting } from '@/lib/reader-settings';
import type { ReaderPreset } from '@/lib/reader-preferences';

const clearSavedTranslations = vi.fn(async (_query: unknown) => ({ removed: 3 }));
vi.mock('@projekt-manga/api-client', async (original) => ({
  ...(await original<typeof import('@projekt-manga/api-client')>()),
  clearSavedTranslations: (query: unknown) => clearSavedTranslations(query),
}));
vi.mock('@/lib/session-resource', () => ({
  useCurrentUser: () => ({ user: { id: 'a' }, loading: false }),
}));
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));

const { ReaderSidePanel, setReaderPanelOpen, useReaderPanelOpen } =
  await import('@/components/reader/reader-side-panel');

const overrideKey = profilePreferenceKey('reader-override:src:m1', 'a');
const storedOverride = () => {
  const raw = getAppState().settings[overrideKey];
  return typeof raw === 'string' ? JSON.parse(raw).value : null;
};

function OpenState() {
  return <output data-testid="open">{String(useReaderPanelOpen())}</output>;
}

/** Opens the side panel and returns it. */
function openPanel() {
  act(() => setReaderPanelOpen(true));
  return screen.getByRole('dialog', { name: 'Reader settings' });
}

/** The page layout tile for `layout`. */
const layoutTile = (panel: HTMLElement, layout: string) =>
  within(panel).getByRole('radio', { name: layout });

beforeEach(() => {
  actions.resetAll();
  queryClient.clear();
  queryClient.setQueryData(queryKeys.session, { id: 'a' });
  actions.setSetting('pageLayout', 'Single page');
});
afterEach(() => {
  act(() => setReaderPanelOpen(false));
  cleanup();
  actions.resetAll();
  queryClient.clear();
  clearSavedTranslations.mockClear();
});

describe('the reader side panel', () => {
  it('with All titles, changes the global setting', async () => {
    const user = userEvent.setup();
    render(<ReaderSidePanel source="src" mangaId="m1" page={1} />);
    const panel = openPanel();
    await user.click(within(panel).getByRole('radio', { name: 'All titles' }));
    await user.click(layoutTile(panel, 'Two-page spread'));
    expect(getAppState().settings.pageLayout).toBe('Two-page spread');
    expect(storedOverride()).toBeNull();
  });

  it('with All titles, a title with its own settings takes the change too', async () => {
    const user = userEvent.setup();
    render(<ReaderSidePanel source="src" mangaId="m1" page={1} />);
    const panel = openPanel();
    await user.click(layoutTile(panel, 'Long strip'));
    await user.click(within(panel).getByRole('radio', { name: 'All titles' }));
    // Every layout can be picked, without "Use global settings" first.
    for (const layout of ['Two-page spread', 'Single page', 'Long strip']) {
      await user.click(layoutTile(panel, layout));
      expect(getAppState().settings.pageLayout).toBe(layout);
      expect(storedOverride()).toMatchObject({ pageLayout: layout });
      expect(layoutTile(panel, layout)).toBeChecked();
    }
  });

  it('opens on This title, which keeps the layout for the title and leaves the global one', async () => {
    const user = userEvent.setup();
    render(<ReaderSidePanel source="src" mangaId="m1" page={1} />);
    const panel = openPanel();
    expect(within(panel).getByRole('radio', { name: 'This title' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await user.click(layoutTile(panel, 'Long strip'));
    expect(storedOverride()).toMatchObject({ pageLayout: 'Long strip', name: 'This title' });
    expect(getAppState().settings.pageLayout).toBe('Single page');
    // The panel shows the title's value, and can go back to the global settings.
    expect(layoutTile(panel, 'Long strip')).toBeChecked();
    await user.click(within(panel).getByRole('button', { name: 'Use global settings' }));
    expect(storedOverride()).toBeNull();
  });

  it('closes on Escape', async () => {
    const user = userEvent.setup();
    render(
      <>
        <ReaderSidePanel page={1} />
        <OpenState />
      </>,
    );
    openPanel();
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('open').textContent).toBe('false');
    expect(screen.queryByRole('dialog', { name: 'Reader settings' })).toBeNull();
  });

  it('closes on Escape after focus moved to the page beside it', async () => {
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Page</button>
        <ReaderSidePanel page={1} />
        <OpenState />
      </>,
    );
    openPanel();
    screen.getByRole('button', { name: 'Page' }).focus();
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('open').textContent).toBe('false');
  });

  it('closes on a press outside it, but not on a press inside', async () => {
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Page</button>
        <ReaderSidePanel page={1} />
        <OpenState />
      </>,
    );
    const panel = openPanel();
    await user.click(within(panel).getByRole('tab', { name: 'Display' }));
    expect(screen.getByTestId('open').textContent).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Page' }));
    expect(screen.getByTestId('open').textContent).toBe('false');
  });

  it("clears only this chapter's saved translations", async () => {
    const user = userEvent.setup();
    actions.setSetting('readerPanelTab', 'translate');
    render(<ReaderSidePanel page={1} translationScope="local:abc" />);
    const panel = openPanel();
    await user.click(within(panel).getByRole('button', { name: 'Clear saved translations' }));
    expect(clearSavedTranslations).toHaveBeenCalledWith({ scope: 'local:abc' });
    expect(await within(panel).findByRole('status')).toHaveTextContent('Cleared 3 saved pages.');
  });
});

describe('settings kept for one title', () => {
  const base = (): ReaderPreset => ({
    name: 'This title',
    pageLayout: 'Single page',
    readingDirection: 'Right to left',
    zoomBehavior: 'Smart',
    brightness: 100,
    stripGap: 0,
    pagePrefetchAhead: 4,
    chapterPrefetchCount: 1,
  });

  it('starts from the settings in effect, then keeps what the title already has', () => {
    const first = withTitleSetting(null, 'readerBrightness', 60, base);
    expect(first).toMatchObject({ brightness: 60, pageLayout: 'Single page' });
    expect(withTitleSetting(first!, 'stripGap', 8, base)).toMatchObject({
      brightness: 60,
      stripGap: 8,
    });
  });

  it('leaves settings a title cannot hold to every title', () => {
    expect(withTitleSetting(null, 'showPageNumber', false, base)).toBeUndefined();
  });
});
