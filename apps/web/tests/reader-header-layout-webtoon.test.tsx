import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { actions, getAppState } from '@/lib/app-store';
import { queryClient, queryKeys } from '@/lib/query-client';
import { profilePreferenceKey } from '@/lib/profile-preferences';
import { useReaderSettings } from '@/lib/reader-settings';
import { resolveWebtoonLayout } from '@/lib/webtoon-layout';
import { ReaderSidePanel, setReaderPanelOpen } from '@/components/reader/reader-side-panel';
import { useTitleLayoutChoice } from '@/components/reader/use-title-layout-choice';

vi.mock('@/lib/session-resource', () => ({
  useCurrentUser: () => ({ user: { id: 'a' }, loading: false }),
}));
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));

/**
 * The reader page's layout wiring (`reader/[id]/client.tsx`), with the real settings,
 * webtoon resolution, per-title choice and header menu: the page itself needs a manga,
 * fetched chapters and pages to render at all.
 */
function Reader({ webtoon }: { webtoon: boolean }) {
  const settings = useReaderSettings('src', 'm1');
  const effectiveLayout = resolveWebtoonLayout({
    layout: settings.effectiveLayout,
    webtoon,
    titleLayout: settings.titlePageLayout,
  });
  const choose = useTitleLayoutChoice({
    source: 'src',
    mangaId: 'm1',
    autoLongStrip: effectiveLayout === 'Long strip' && settings.effectiveLayout !== 'Long strip',
    readingDirection: settings.readingDirection,
    base: {
      zoomBehavior: settings.zoomBehavior,
      brightness: settings.brightness,
      stripGap: settings.stripGap,
      pagePrefetchAhead: settings.pagePrefetchAhead,
      chapterPrefetchCount: settings.chapterPrefetchCount,
      colorFilter: settings.colorFilter,
      tint: settings.tint,
      tintStrength: settings.tintStrength,
    },
  });
  return (
    <>
      <output data-testid="layout">{effectiveLayout}</output>
      <ReaderSidePanel
        source="src"
        mangaId="m1"
        page={1}
        onChooseLayout={choose}
        currentLayout={effectiveLayout}
      />
    </>
  );
}

const overrideKey = profilePreferenceKey('reader-override:src:m1', 'a');
const storedOverride = () => {
  const raw = getAppState().settings[overrideKey];
  return typeof raw === 'string' ? JSON.parse(raw).value : null;
};

/** Picks `layout` among the side panel's page layout tiles. */
async function pick(layout: string, scope?: 'All titles') {
  const user = userEvent.setup();
  act(() => setReaderPanelOpen(true));
  const panel = screen.getByRole('dialog', { name: 'Reader settings' });
  if (scope) await user.click(within(panel).getByRole('radio', { name: scope }));
  await user.click(within(panel).getByRole('radio', { name: layout }));
}

beforeEach(() => {
  actions.resetAll();
  queryClient.clear();
  queryClient.setQueryData(queryKeys.session, { id: 'a' });
  actions.setSetting('pageLayout', 'Single page');
});
afterEach(() => {
  cleanup();
  actions.resetAll();
  queryClient.clear();
});

describe("the reader side panel's page layout", () => {
  it('on a webtoon opened as a long strip automatically, a paged choice is saved for the title', async () => {
    render(<Reader webtoon />);
    expect(screen.getByTestId('layout').textContent).toBe('Long strip');

    await pick('Two-page spread');

    expect(screen.getByTestId('layout').textContent).toBe('Two-page spread');
    expect(storedOverride()).toMatchObject({
      name: 'Page by page',
      pageLayout: 'Two-page spread',
    });
    // The global layout, set for every title, is left as it was.
    expect(getAppState().settings.pageLayout).toBe('Single page');
  });

  it('on a webtoon, keeps changing layout after a paged choice was saved for the title', async () => {
    render(<Reader webtoon />);
    await pick('Two-page spread');
    expect(screen.getByTestId('layout').textContent).toBe('Two-page spread');
    // The panel now edits the title's own settings, which is where the layout comes from.
    expect(screen.getByRole('radio', { name: 'This title' })).toHaveAttribute(
      'aria-checked',
      'true',
    );

    await pick('Single page');
    expect(screen.getByTestId('layout').textContent).toBe('Single page');
    await pick('Long strip');
    expect(screen.getByTestId('layout').textContent).toBe('Long strip');
    expect(getAppState().settings.pageLayout).toBe('Single page');
  });

  it('on any other title, All titles changes the global layout and saves nothing for the title', async () => {
    render(<Reader webtoon={false} />);
    expect(screen.getByTestId('layout').textContent).toBe('Single page');

    await pick('Two-page spread', 'All titles');

    expect(screen.getByTestId('layout').textContent).toBe('Two-page spread');
    expect(getAppState().settings.pageLayout).toBe('Two-page spread');
    expect(storedOverride()).toBeNull();
  });

  it('choosing the long strip on a webtoon for All titles still sets the global layout', async () => {
    render(<Reader webtoon />);
    await pick('Long strip', 'All titles');
    expect(getAppState().settings.pageLayout).toBe('Long strip');
    expect(storedOverride()).toBeNull();
  });
});
