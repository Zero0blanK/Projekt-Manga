import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { actions } from '@/lib/app-store';
import {
  clearTrustedUnsignedAuthors,
  WARN_UNSIGNED_REPOSITORIES,
} from '@/hooks/use-unsigned-install-confirm';

const mocks = vi.hoisted(() => ({
  readExternalBackupFile: vi.fn(),
  getSources: vi.fn(),
  getSourceKeysFromUrls: vi.fn(),
  getSourceMangaDetails: vi.fn(),
  searchSourceMangaPage: vi.fn(),
  addManga: vi.fn(),
  markPreviousChaptersAsRead: vi.fn(),
  markChapterByLastPage: vi.fn(),
  startReplaceRestore: vi.fn(),
  getReplaceRestore: vi.fn(),
  triggerCacheSync: vi.fn(),
  getManga: vi.fn(),
  getConnectedTrackers: vi.fn(),
  change: vi.fn(),
  engineList: [] as unknown[],
  persistedJobs: new Map<
    string,
    import('@/lib/external-backup/import-persistence').PersistedImportJob
  >(),
}));

vi.mock('@/lib/external-backup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/external-backup')>()),
  readExternalBackupFile: mocks.readExternalBackupFile,
}));
vi.mock('@projekt-manga/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@projekt-manga/api-client')>()),
  getSources: mocks.getSources,
  getSourceKeysFromUrls: mocks.getSourceKeysFromUrls,
  getSourceMangaDetails: mocks.getSourceMangaDetails,
  searchSourceMangaPage: mocks.searchSourceMangaPage,
  addManga: mocks.addManga,
  markPreviousChaptersAsRead: mocks.markPreviousChaptersAsRead,
  markChapterByLastPage: mocks.markChapterByLastPage,
  startReplaceRestore: mocks.startReplaceRestore,
  getReplaceRestore: mocks.getReplaceRestore,
  triggerCacheSync: mocks.triggerCacheSync,
  getManga: mocks.getManga,
  getConnectedTrackers: mocks.getConnectedTrackers,
  hasLocalDataBridge: () => false,
}));
vi.mock('@/lib/extensions-store', () => ({
  useSourceCatalog: () => ({ entries: [], repositories: [] }),
  extensionActions: { install: vi.fn() },
}));
vi.mock('@/lib/engine-extensions', () => ({
  engineAuthor: () => '@example-owner',
  useSuwayomiExtensions: () => ({ enabled: true, list: { data: mocks.engineList } }),
  useEngineExtensionActions: () => ({ change: mocks.change, busy: new Set() }),
}));
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));
vi.mock('@/lib/session-resource', () => ({
  useCurrentUser: () => ({ user: null, loading: false }),
}));
vi.mock('@/lib/external-backup/import-persistence', () => ({
  savePersistedImportJob: vi.fn(
    async (job: import('@/lib/external-backup/import-persistence').PersistedImportJob) => {
      mocks.persistedJobs.set(job.owner, structuredClone(job));
    },
  ),
  loadPersistedImportJob: vi.fn(async (owner: string) => {
    const job = mocks.persistedJobs.get(owner);
    return job ? structuredClone(job) : null;
  }),
  clearPersistedImportJob: vi.fn(async (owner: string) => {
    mocks.persistedJobs.delete(owner);
  }),
}));

const { ExternalImport } = await import('@/components/settings/external-backup-import');
const { ExternalImportDial } = await import('@/components/settings/external-import-dial');
const { UnresolvedImportDialog } = await import('@/components/settings/unresolved-import-dialog');
const { resetExternalImportRunnerForTests, resumePersistedExternalImport } =
  await import('@/lib/external-backup/import-runner');
const { formatRelative } = await import('@/lib/manga-data');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.persistedJobs.clear();
  act(() => {
    resetExternalImportRunnerForTests();
    actions.setSetting(WARN_UNSIGNED_REPOSITORIES, true);
    actions.setSetting('externalImportFallbackOrder', '');
    clearTrustedUnsignedAuthors();
  });
  mocks.readExternalBackupFile.mockResolvedValue({
    sources: [
      { id: '1', name: 'AlphaSite' },
      { id: '2', name: 'Delta' },
    ],
    categories: [{ name: 'Reading', order: 1 }],
    manga: [
      {
        source: '1',
        url: '/manga/one',
        title: 'One',
        author: 'Author',
        artist: null,
        description: '',
        genres: [],
        status: 1,
        thumbnailUrl: null,
        dateAdded: 0,
        favorite: true,
        categories: [1],
        chapters: [],
        history: [],
        tracking: [],
      },
      {
        source: '2',
        url: '/manga/two',
        title: 'Two',
        author: 'Author',
        artist: null,
        description: '',
        genres: [],
        status: 1,
        thumbnailUrl: null,
        dateAdded: 0,
        favorite: true,
        categories: [],
        chapters: [],
        history: [],
        tracking: [],
      },
    ],
  });
  mocks.getSources.mockResolvedValue([{ id: 'alpha', name: 'AlphaSite', lang: 'en' }]);
  mocks.getSourceKeysFromUrls.mockResolvedValue({ supported: false, manga: [], chapters: [] });
  mocks.getSourceMangaDetails.mockImplementation(async (sourceId: string, slug: string) => ({
    id: slug,
    slug,
    source: sourceId,
    title: 'Hydrated Title',
    author: ['Live Author'],
    artist: ['Live Artist'],
    thumbnail_url: `https://live.example/${slug}.jpg`,
    description: 'Live description from source',
    genres: ['Action', 'Adventure'],
    status: 'ONGOING',
    chapters: [
      {
        id: 'ch-1',
        name: 'Chapter 1',
        url: '/ch-1',
        chapter_number: 1,
        last_page_read: 0,
        release_date: '2026-01-01T00:00:00.000Z',
        pages: [],
      },
      {
        id: 'ch-2',
        name: 'Chapter 2',
        url: '/ch-2',
        chapter_number: 2,
        last_page_read: 0,
        release_date: '2026-01-02T00:00:00.000Z',
        pages: [],
      },
    ],
  }));
  mocks.startReplaceRestore.mockResolvedValue({ id: 'job-1', state: 'queued' });
  mocks.getReplaceRestore.mockResolvedValue({
    state: 'succeeded',
    progress: null,
    result: { restoredManga: 1, restoredProgress: 0, restoredHistory: 0 },
  });
  mocks.addManga.mockImplementation(async (payload: { source: string; slug: string }) => ({
    id: `added-${payload.source}-${payload.slug}`,
    ...payload,
  }));
  mocks.markPreviousChaptersAsRead.mockResolvedValue({ count: 1 });
  mocks.markChapterByLastPage.mockResolvedValue({ count: 1 });
  mocks.triggerCacheSync.mockResolvedValue({ cached: true, updated: true, sha256: 'cover-sha' });
  mocks.getManga.mockResolvedValue([]);
  mocks.getConnectedTrackers.mockResolvedValue([]);
  mocks.engineList = [
    {
      pkg_name: 'ext.all.delta',
      name: 'Delta',
      lang: 'all',
      version: '1.0.0',
      icon_url: null,
      is_nsfw: false,
      installed: false,
      has_update: false,
      obsolete: false,
      repo: 'https://github.com/example-owner/extensions/raw/repo/index.pb',
    },
  ];
});

afterEach(() => {
  cleanup();
  act(() => {
    resetExternalImportRunnerForTests();
    actions.setSetting(WARN_UNSIGNED_REPOSITORIES, true);
    actions.setSetting('externalImportFallbackOrder', '');
    clearTrustedUnsignedAuthors();
  });
});

describe('ExternalImport modal redesign', () => {
  it('filters matched/unmatched sources, prompts unsigned confirmation on missing install, and starts import in the background with unresolved popup', async () => {
    const user = userEvent.setup();
    mocks.change.mockImplementation(async (_ext, _action, confirm?: () => Promise<boolean>) => {
      if (!confirm) return false;
      return confirm();
    });

    render(
      <>
        <ExternalImport owner="anonymous" expectedUserId={null} disabled={false} />
        <ExternalImportDial />
        <UnresolvedImportDialog />
      </>,
    );

    const input = document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(input).not.toBeNull();
    const file = new File(['data'], 'mihon-backup.tachibk', { type: 'application/gzip' });
    fireEvent.change(input!, { target: { files: [file] } });

    expect(
      await screen.findByRole('alertdialog', { name: /Import from Tachiyomi\/Mihon/i }),
    ).toBeVisible();
    expect(screen.getByText('mihon-backup.tachibk')).toBeVisible();

    // Filter to Needs action only.
    await user.click(screen.getByRole('tab', { name: 'Needs action (1)' }));
    expect(screen.queryByText('AlphaSite')).toBeNull();
    expect(screen.getByText('Delta')).toBeVisible();

    // Install missing source opens the lifted unsigned confirmation dialog above the import modal.
    await user.click(screen.getByRole('button', { name: 'Install Delta from @example-owner' }));
    expect(
      await screen.findByText('Install or update Delta from @example-owner (unsigned)?'),
    ).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    // Switch back to All and click Start import: modal closes immediately, direct match imports,
    // and unresolved title ("Two" from Delta) pops up in UnresolvedImportDialog.
    await user.click(screen.getByRole('tab', { name: 'All (2)' }));
    await user.click(screen.getByRole('button', { name: 'Start import' }));

    await waitFor(() =>
      expect(
        screen.queryByRole('alertdialog', { name: /Import from Tachiyomi\/Mihon/i }),
      ).toBeNull(),
    );
    expect(await screen.findByText("1 title couldn't be added")).toBeVisible();
    expect(screen.getByText('Two')).toBeVisible();

    // User can keep the unresolved title for migration directly from the popup.
    await user.click(screen.getByRole('button', { name: /Keep for migration \(1\)/i }));
    await waitFor(() => {
      expect(mocks.addManga).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'imported:Delta',
          slug: '/manga/two',
          title: 'Two',
          in_library: true,
        }),
      );
      expect(screen.queryByText("1 title couldn't be added")).toBeNull();
    });
  });

  it('applies a custom source fallback order to all unmatched sources when clicked', async () => {
    const user = userEvent.setup();
    mocks.readExternalBackupFile.mockResolvedValue({
      sources: [
        { id: '1', name: 'AlphaSite' },
        { id: '2', name: 'Delta' },
        { id: '3', name: 'Echo' },
      ],
      categories: [],
      manga: [
        {
          source: '1',
          url: '/manga/one',
          title: 'One',
          author: 'Author',
          artist: null,
          description: '',
          genres: [],
          status: 1,
          thumbnailUrl: null,
          dateAdded: 0,
          favorite: true,
          categories: [],
          chapters: [],
          history: [],
          tracking: [],
        },
        {
          source: '2',
          url: '/manga/two',
          title: 'Two',
          author: 'Author',
          artist: null,
          description: '',
          genres: [],
          status: 1,
          thumbnailUrl: null,
          dateAdded: 0,
          favorite: true,
          categories: [],
          chapters: [],
          history: [],
          tracking: [],
        },
        {
          source: '3',
          url: '/manga/three',
          title: 'Three',
          author: 'Author',
          artist: null,
          description: '',
          genres: [],
          status: 1,
          thumbnailUrl: null,
          dateAdded: 0,
          favorite: true,
          categories: [],
          chapters: [],
          history: [],
          tracking: [],
        },
      ],
    });

    render(<ExternalImport owner="anonymous" expectedUserId={null} disabled={false} />);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, {
      target: { files: [new File(['data'], 'two-unmatched.tachibk')] },
    });

    expect(
      await screen.findByRole('button', { name: /Default fallback search \(all unmatched\)/i }),
    ).toBeVisible();

    // Customize the first unmatched source (Delta) and add AlphaSite to its fallback order.
    const overrideButtons = screen.getAllByRole('button', { name: 'Custom override' });
    expect(overrideButtons).toHaveLength(2);
    await user.click(overrideButtons[0]);
    await user.click(screen.getByRole('button', { name: 'Add AlphaSite' }));

    // Propagate to all unmatched sources.
    await user.click(screen.getByRole('button', { name: 'Apply to all unmatched' }));

    // Both Delta and Echo now show the shared 1-source fallback, and the default section reflects 1 selected.
    expect(screen.getAllByText('Fallback: 1')).toHaveLength(2);
    expect(screen.getByText('1 selected')).toBeVisible();
  });

  it('defaults multi-language installed sources to English, never shows an Install button for them, and reports in-library vs non-library counts', async () => {
    mocks.getSources.mockResolvedValue([
      { id: 'lunar-es', name: 'Lunar Manga', lang: 'es' },
      { id: 'lunar-en', name: 'Lunar Manga', lang: 'en' },
      { id: 'other-ja', name: 'Foreign Site', lang: 'ja' },
      { id: 'other-ko', name: 'Foreign Site', lang: 'ko' },
    ]);
    mocks.engineList = [
      {
        pkg_name: 'ext.fr.lunar',
        name: 'Lunar Manga',
        lang: 'fr',
        version: '1.0.0',
        icon_url: null,
        is_nsfw: false,
        installed: false,
        has_update: false,
        obsolete: false,
        repo: 'https://github.com/example-owner/extensions/raw/repo/index.pb',
      },
      {
        pkg_name: 'ext.en.foreign',
        name: 'Foreign Site',
        lang: 'en',
        version: '1.0.0',
        icon_url: null,
        is_nsfw: false,
        installed: false,
        has_update: false,
        obsolete: false,
        repo: 'https://github.com/example-owner/extensions/raw/repo/index.pb',
      },
    ];
    mocks.readExternalBackupFile.mockResolvedValue({
      sources: [
        { id: '1', name: 'Lunar Manga' },
        { id: '2', name: 'Foreign Site' },
      ],
      categories: [{ name: 'Reading', order: 1 }],
      manga: [
        {
          source: '1',
          url: '/m/1',
          title: 'Lib Title 1',
          author: 'A',
          artist: null,
          description: '',
          genres: [],
          status: 1,
          thumbnailUrl: null,
          dateAdded: 0,
          favorite: true,
          categories: [1],
          chapters: [],
          history: [],
          tracking: [],
        },
        {
          source: '1',
          url: '/m/2',
          title: 'Non-Lib History Title',
          author: 'A',
          artist: null,
          description: '',
          genres: [],
          status: 1,
          thumbnailUrl: null,
          dateAdded: 0,
          favorite: false,
          categories: [],
          chapters: [],
          history: [{ url: '/m/2/ch1', lastRead: 1_700_000_000_000 }],
          tracking: [],
        },
        {
          source: '2',
          url: '/m/3',
          title: 'Foreign Lib Title',
          author: 'B',
          artist: null,
          description: '',
          genres: [],
          status: 1,
          thumbnailUrl: null,
          dateAdded: 0,
          favorite: true,
          categories: [],
          chapters: [],
          history: [],
          tracking: [],
        },
      ],
    });

    render(<ExternalImport owner="anonymous" expectedUserId={null} disabled={false} />);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, {
      target: { files: [new File(['data'], 'multi.tachibk')] },
    });

    expect(
      await screen.findByRole('alertdialog', { name: /Import from Tachiyomi\/Mihon/i }),
    ).toBeVisible();

    // Lunar Manga defaults to English (lunar-en), Foreign Site stays unselected ("Pick language").
    expect(screen.getByText('Lunar Manga (en)')).toBeVisible();
    expect(screen.getByText('Pick language')).toBeVisible();

    // Neither already-installed multi-language source renders an Install button.
    expect(screen.queryByRole('button', { name: /Install Lunar Manga/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Install Foreign Site/i })).toBeNull();

    // Step 1 shows both In library (2) and Non-library (1) counts.
    expect(screen.getByText('In library')).toBeVisible();
    expect(screen.getByText('Non-library')).toBeVisible();
    expect(screen.getByText('3 total')).toBeVisible();
  });

  it('declutters multi-language dropdown options into a hover submenu and supports multi-selecting languages', async () => {
    const user = userEvent.setup();
    mocks.getSources.mockResolvedValue([
      { id: 'lunar-es', name: 'Lunar Manga', lang: 'es' },
      { id: 'lunar-ja', name: 'Lunar Manga', lang: 'ja' },
      { id: 'lunar-en', name: 'Lunar Manga', lang: 'en' },
    ]);
    mocks.readExternalBackupFile.mockResolvedValue({
      sources: [{ id: '1', name: 'Lunar Manga' }],
      categories: [],
      manga: [
        {
          source: '1',
          url: '/m/1',
          title: 'Title One',
          author: 'A',
          artist: null,
          description: '',
          genres: [],
          status: 1,
          thumbnailUrl: null,
          dateAdded: 0,
          favorite: true,
          categories: [],
          chapters: [],
          history: [],
          tracking: [],
        },
      ],
    });

    render(<ExternalImport owner="anonymous" expectedUserId={null} disabled={false} />);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, {
      target: { files: [new File(['data'], 'hover-multi.tachibk')] },
    });

    const trigger = await screen.findByRole('button', {
      name: /Installed source for Lunar Manga: Lunar Manga \(en\)/i,
    });
    await user.click(trigger);

    const groupTrigger = await screen.findByRole('menuitem', { name: /Lunar Manga/i });
    await user.hover(groupTrigger);

    const jaOption = await screen.findByRole('menuitemcheckbox', { name: /JA\s*Japanese/i });
    fireEvent.click(jaOption);

    // Selecting a second language switches cleanly to multi-language search order (EN, JA).
    expect(
      screen.getByRole('button', {
        name: /Installed source for Lunar Manga: Lunar Manga \(EN, JA\)/i,
      }),
    ).toBeVisible();
    expect(screen.getByText('Search (2 sources)')).toBeVisible();
  });

  it('persists the default fallback search order across reopening the import modal', async () => {
    const user = userEvent.setup();
    render(<ExternalImport owner="anonymous" expectedUserId={null} disabled={false} />);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, {
      target: { files: [new File(['data'], 'first.tachibk')] },
    });

    await user.click(
      await screen.findByRole('button', { name: /Default fallback search \(all unmatched\)/i }),
    );
    await user.click(screen.getByRole('button', { name: 'Add AlphaSite' }));
    expect(screen.getByText('1 selected')).toBeVisible();

    // Close and open another backup file: the saved fallback order must still be selected.
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.change(input, {
      target: { files: [new File(['data'], 'second.tachibk')] },
    });

    expect(
      await screen.findByRole('alertdialog', { name: /Import from Tachiyomi\/Mihon/i }),
    ).toBeVisible();
    expect(screen.getByText('1 selected')).toBeVisible();
    expect(screen.getByText('Fallback: 1')).toBeVisible();
  });

  it('automatically searches matched legacy Suwayomi sources in the background and adds matches live to the library', async () => {
    const user = userEvent.setup();
    mocks.getSources.mockResolvedValue([
      { id: 'suwayomi-6084907896154116083', name: 'MangaFire', lang: 'en' },
    ]);
    mocks.readExternalBackupFile.mockResolvedValue({
      sources: [{ id: '6084907896154116083', name: 'MangaFire' }],
      categories: [],
      manga: [
        {
          source: '6084907896154116083',
          url: '/manga/kagurabachii.v92q7',
          title: 'Kagurabachi',
          author: 'Author',
          artist: null,
          description: '',
          genres: [],
          status: 1,
          thumbnailUrl: 'https://old.example/broken.jpg',
          dateAdded: 0,
          favorite: true,
          categories: [],
          chapters: [],
          history: [],
          tracking: [],
        },
      ],
    });
    mocks.getSourceKeysFromUrls.mockResolvedValue({
      supported: false,
      manga: [null],
      chapters: [],
    });
    let resolveSearch!: (value: unknown) => void;
    mocks.searchSourceMangaPage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSearch = resolve;
        }),
    );

    render(
      <>
        <ExternalImport owner="anonymous" expectedUserId={null} disabled={false} />
        <ExternalImportDial />
        <UnresolvedImportDialog />
      </>,
    );
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, {
      target: { files: [new File(['data'], 'legacy-suwayomi.tachibk')] },
    });

    expect(
      await screen.findByRole('alertdialog', { name: /Import from Tachiyomi\/Mihon/i }),
    ).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Start import' }));

    // Modal closes right away while background search runs in the corner progress dial.
    await waitFor(() =>
      expect(
        screen.queryByRole('alertdialog', { name: /Import from Tachiyomi\/Mihon/i }),
      ).toBeNull(),
    );
    expect(await screen.findByText(/Searching 0\/1/)).toBeVisible();
    expect(screen.getByText('Kagurabachi')).toBeVisible();

    resolveSearch({
      items: [
        {
          id: '1083',
          slug: '1083',
          title: 'Kagurabachi',
          source: 'suwayomi-6084907896154116083',
          thumbnail_url: 'http://127.0.0.1:37989/api/v1/manga/1083/thumbnail',
        },
      ],
      hasMore: false,
    });

    await waitFor(() => {
      expect(mocks.searchSourceMangaPage).toHaveBeenCalledWith(
        'suwayomi-6084907896154116083',
        { query: 'Kagurabachi', limit: 20 },
        expect.any(AbortSignal),
      );
      expect(mocks.getSourceMangaDetails).toHaveBeenCalledWith(
        'suwayomi-6084907896154116083',
        '1083',
        expect.any(AbortSignal),
      );
      expect(mocks.addManga).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'suwayomi-6084907896154116083',
          slug: '1083',
          thumbnail_url: 'https://live.example/1083.jpg',
          status: 'ONGOING',
          author: 'Live Author',
          in_library: true,
          chapters: expect.arrayContaining([
            expect.objectContaining({ id: 'ch-1', chapter_number: 1 }),
            expect.objectContaining({ id: 'ch-2', chapter_number: 2 }),
          ]),
        }),
      );
    });
    // All titles resolved -> no unresolved modal pops up and the dial dismisses cleanly.
    await waitFor(() => expect(screen.queryByText(/Searching/)).toBeNull());
    expect(screen.queryByText(/couldn't be added/i)).toBeNull();
  });

  it('fetches full source details and applies backup read progress before adding to library, and keeps failed 0-chapter titles out of library', async () => {
    const user = userEvent.setup();
    mocks.getSources.mockResolvedValue([{ id: 'alpha', name: 'AlphaSite', lang: 'en' }]);
    mocks.readExternalBackupFile.mockResolvedValue({
      sources: [{ id: '1', name: 'AlphaSite' }],
      categories: [],
      manga: [
        {
          source: '1',
          url: '/manga/ready',
          title: 'Ready Manga',
          author: 'Old Author',
          artist: null,
          description: '',
          genres: [],
          status: 0,
          thumbnailUrl: 'https://stale.example/old.jpg',
          dateAdded: 0,
          favorite: true,
          categories: [],
          chapters: [
            {
              url: '/ch-1',
              name: 'Ch 1',
              scanlator: null,
              read: true,
              bookmark: false,
              lastPageRead: 0,
              dateFetch: 0,
              dateUpload: 0,
              chapterNumber: 1,
              sourceOrder: 0,
            },
            {
              url: '/ch-2',
              name: 'Ch 2',
              scanlator: null,
              read: false,
              bookmark: false,
              lastPageRead: 7,
              dateFetch: 0,
              dateUpload: 0,
              chapterNumber: 2,
              sourceOrder: 1,
            },
          ],
          history: [],
          tracking: [],
        },
        {
          source: '1',
          url: '/manga/broken',
          title: 'Broken Manga',
          author: 'Author',
          artist: null,
          description: '',
          genres: [],
          status: 0,
          thumbnailUrl: null,
          dateAdded: 0,
          favorite: true,
          categories: [],
          chapters: [],
          history: [],
          tracking: [],
        },
      ],
    });
    mocks.getSourceMangaDetails.mockImplementation(async (sourceId: string, slug: string) => {
      if (slug === 'broken') throw new Error('Source 502');
      return {
        id: slug,
        slug,
        source: sourceId,
        title: 'Ready Manga',
        author: ['Fresh Author'],
        artist: ['Fresh Artist'],
        thumbnail_url: 'https://fresh.example/ready.jpg',
        description: 'Complete synopsis',
        genres: ['Fantasy'],
        status: 'ONGOING',
        chapters: [
          {
            id: 'live-1',
            name: 'Chapter 1',
            url: '/live-1',
            chapter_number: 1,
            last_page_read: 0,
            release_date: '2026-01-01T00:00:00.000Z',
            pages: [],
          },
          {
            id: 'live-2',
            name: 'Chapter 2',
            url: '/live-2',
            chapter_number: 2,
            last_page_read: 0,
            release_date: '2026-01-02T00:00:00.000Z',
            pages: [],
          },
        ],
      };
    });

    render(
      <>
        <ExternalImport owner="anonymous" expectedUserId={null} disabled={false} />
        <ExternalImportDial />
        <UnresolvedImportDialog />
      </>,
    );
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, {
      target: { files: [new File(['data'], 'hydrate.tachibk')] },
    });

    expect(
      await screen.findByRole('alertdialog', { name: /Import from Tachiyomi\/Mihon/i }),
    ).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Start import' }));

    await waitFor(() => {
      expect(mocks.addManga).toHaveBeenCalledTimes(1);
      expect(mocks.addManga).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'alpha',
          slug: 'ready',
          title: 'Ready Manga',
          author: 'Fresh Author',
          thumbnail_url: 'https://fresh.example/ready.jpg',
          status: 'ONGOING',
          chapters: expect.arrayContaining([
            expect.objectContaining({ id: 'live-1', chapter_number: 1 }),
            expect.objectContaining({ id: 'live-2', chapter_number: 2 }),
          ]),
        }),
      );
      expect(mocks.markPreviousChaptersAsRead).toHaveBeenCalledWith(
        'ready',
        [expect.objectContaining({ chapterKey: 'live-1', chapter_number: 1 })],
        { manga_id: 'added-alpha-ready' },
      );
      expect(mocks.markChapterByLastPage).toHaveBeenCalledWith(
        'ready',
        'live-2',
        7,
        expect.objectContaining({ source: 'alpha', chapter_number: 2 }),
      );
      expect(mocks.triggerCacheSync).toHaveBeenCalledWith('added-alpha-ready');
    });

    // The title whose details failed to fetch was NOT added as a 0-chapter stub: it pops up in UnresolvedImportDialog.
    expect(await screen.findByText("1 title couldn't be added")).toBeVisible();
    expect(screen.getByText('Broken Manga')).toBeVisible();
  });

  it('resumes an interrupted backup import after a page refresh without re-adding already imported titles', async () => {
    // Simulate a persisted job where title 0 ("One") was already added before F5 refresh,
    // and title 1 ("Two") still needs to be hydrated and added.
    mocks.persistedJobs.set('anonymous', {
      version: 1,
      owner: 'anonymous',
      expectedUserId: null,
      status: 'running',
      fileName: 'interrupted.tachibk',
      backup: {
        sources: [{ id: '1', name: 'AlphaSite' }],
        categories: [],
        manga: [
          {
            source: '1',
            url: '/manga/one',
            title: 'One',
            author: 'Author',
            artist: null,
            description: '',
            genres: [],
            status: 1,
            thumbnailUrl: null,
            dateAdded: 0,
            favorite: true,
            categories: [],
            chapters: [],
            history: [],
            tracking: [],
          },
          {
            source: '1',
            url: '/manga/two',
            title: 'Two',
            author: 'Author',
            artist: null,
            description: '',
            genres: [],
            status: 1,
            thumbnailUrl: null,
            dateAdded: 0,
            favorite: true,
            categories: [],
            chapters: [],
            history: [],
            tracking: [],
          },
        ],
      },
      installed: [{ id: 'alpha', name: 'AlphaSite', lang: 'en' }],
      choices: [['1', 'alpha']],
      defaultOrder: [],
      customOrders: [],
      unmatched: 'ask',
      addedIndexes: [0],
      failedSources: [],
      addedCount: 1,
      cancelled: false,
      updatedAt: Date.now(),
    });

    const resumed = await resumePersistedExternalImport('anonymous');
    expect(resumed).toBe(true);

    await waitFor(() => {
      expect(mocks.addManga).toHaveBeenCalledTimes(1);
      expect(mocks.addManga).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'alpha',
          slug: 'two',
          in_library: true,
        }),
      );
      expect(mocks.persistedJobs.has('anonymous')).toBe(false);
    });
  });

  it('restores a persisted unresolved-titles dialog when ExternalImportDial mounts after reload', async () => {
    mocks.persistedJobs.set('anonymous', {
      version: 1,
      owner: 'anonymous',
      expectedUserId: null,
      status: 'unresolved',
      fileName: 'after-reload.tachibk',
      backup: {
        sources: [{ id: '2', name: 'Delta' }],
        categories: [],
        manga: [
          {
            source: '2',
            url: '/manga/missing',
            title: 'Still Missing',
            author: 'Author',
            artist: null,
            description: '',
            genres: [],
            status: 1,
            thumbnailUrl: null,
            dateAdded: 0,
            favorite: true,
            categories: [],
            chapters: [],
            history: [],
            tracking: [],
          },
        ],
      },
      installed: [{ id: 'alpha', name: 'AlphaSite', lang: 'en' }],
      choices: [['2', null]],
      defaultOrder: [],
      customOrders: [],
      unmatched: 'ask',
      addedIndexes: [],
      failedSources: [],
      addedCount: 0,
      cancelled: false,
      updatedAt: Date.now(),
    });

    render(
      <>
        <ExternalImportDial />
        <UnresolvedImportDialog />
      </>,
    );

    expect(await screen.findByText("1 title couldn't be added")).toBeVisible();
    expect(screen.getByText('Still Missing')).toBeVisible();
  });

  it('formatRelative never outputs NaNmo ago for empty, invalid, zero, or epoch-ms chapter dates', () => {
    expect(formatRelative('')).toBe('');
    expect(formatRelative('   ')).toBe('');
    expect(formatRelative(null)).toBe('');
    expect(formatRelative(undefined)).toBe('');
    expect(formatRelative('not-a-date')).toBe('');
    expect(formatRelative('0')).toBe('');
    expect(formatRelative(new Date(Date.now() + 60_000).toISOString())).toBe('just now');

    const twoHoursAgoMs = String(Date.now() - 2 * 60 * 60 * 1000);
    expect(formatRelative(twoHoursAgoMs)).toBe('2h ago');
    expect(formatRelative('1700000000000')).not.toContain('NaN');
  });
});
