import { describe, expect, it } from 'vitest';
import {
  addChapterAsHistoryBodySchema,
  addExtensionRepositoryBodySchema,
  addMangaBodySchema,
  backupChapterKey,
  changePasswordBodySchema,
  clearSavedTranslationsQuerySchema,
  connectTrackerBodySchema,
  createNotificationChannelBodySchema,
  createTorrentIndexerBodySchema,
  deleteAccountBodySchema,
  dohUrlSchema,
  extensionRepositoryIndexSchema,
  installAnimeExtensionBodySchema,
  listPageQuerySchema,
  loginBodySchema,
  MAX_PAGE_LIMIT,
  parseApkRepositoryIndex,
  previewBackupBodySchema,
  registerBodySchema,
  replaceBackupBodySchema,
  resolveTorrentBodySchema,
  SOURCE_URL_KEYS_LIMIT,
  sourceBrowserCookieSchema,
  sourceBrowserSessionBodySchema,
  sourceUrlKeysBodySchema,
  sourceUserAgentSchema,
  suwayomiExtensionActionBodySchema,
  suwayomiServerUrlSchema,
  suwayomiSettingsBodySchema,
  torrentStreamParamsSchema,
  torrServerUrlSchema,
  translateSettingsBodySchema,
} from '../src/index.js';

describe('auth schemas', () => {
  it('enforces 8-char min and 72 UTF-8 byte max on new passwords including multi-byte emoji', () => {
    // 18 four-byte emoji = 72 UTF-8 bytes -> accepted
    const exact72 = '😀'.repeat(18);
    expect(Buffer.byteLength(exact72, 'utf8')).toBe(72);
    expect(
      registerBodySchema.safeParse({ email: '  Reader@Example.COM ', password: exact72 }),
    ).toMatchObject({
      success: true,
      data: { email: 'reader@example.com', password: exact72 },
    });

    // 19 four-byte emoji = 76 UTF-8 bytes (only 38 UTF-16 code units) -> rejected
    const over72 = '😀'.repeat(19);
    expect(
      registerBodySchema.safeParse({ email: 'reader@example.com', password: over72 }).success,
    ).toBe(false);

    // 7 chars -> rejected
    expect(
      registerBodySchema.safeParse({ email: 'reader@example.com', password: '1234567' }).success,
    ).toBe(false);
  });

  it('caps login/delete/current passwords and emails at bounded sizes', () => {
    expect(loginBodySchema.safeParse({ email: 'a@b.co', password: 'x'.repeat(1024) }).success).toBe(
      true,
    );
    expect(loginBodySchema.safeParse({ email: 'a@b.co', password: 'x'.repeat(1025) }).success).toBe(
      false,
    );
    expect(deleteAccountBodySchema.safeParse({ password: 'x'.repeat(1025) }).success).toBe(false);
    expect(
      changePasswordBodySchema.safeParse({
        current_password: 'x'.repeat(1025),
        new_password: 'valid-password',
      }).success,
    ).toBe(false);
    expect(
      loginBodySchema.safeParse({ email: `${'a'.repeat(250)}@b.com`, password: 'ok' }).success,
    ).toBe(false);
  });

  it('normalizes blank display_name to undefined on registration', () => {
    const parsed = registerBodySchema.parse({
      email: 'user@example.com',
      password: 'password123',
      display_name: '   ',
    });
    expect(parsed.display_name).toBeUndefined();
  });
});

describe('sourceNetwork schemas (SSRF & header safety)', () => {
  it('accepts public https DoH URLs without credentials or fragments', () => {
    expect(dohUrlSchema.safeParse('https://1.1.1.1/dns-query').success).toBe(true);
    expect(dohUrlSchema.safeParse('https://dns.google/resolve').success).toBe(true);
  });

  it.each([
    'http://1.1.1.1/dns-query',
    'https://user:pass@1.1.1.1/dns-query',
    'https://1.1.1.1/dns-query#frag',
    'https://localhost/dns-query',
    'https://localhost./dns-query',
    'https://sub.localhost./dns-query',
    'https://printer.local/dns-query',
    'https://printer.local./dns-query',
    'https://127.0.0.1/dns-query',
    'https://10.0.0.1/dns-query',
    'https://100.64.0.1/dns-query',
    'https://169.254.169.254/latest/meta-data',
    'https://172.16.0.1/dns-query',
    'https://192.168.1.1/dns-query',
    'https://224.0.0.1/dns-query',
    'https://[::1]/dns-query',
    'https://[::]/dns-query',
    'https://[fc00::1]/dns-query',
    'https://[fe80::1]/dns-query',
    'https://[ff02::1]/dns-query',
    'https://[64:ff9b::169.254.169.254]/dns-query',
    'https://[::ffff:127.0.0.1]/dns-query',
    'https://[::127.0.0.1]/dns-query',
    'not-a-url',
  ])('rejects disallowed DoH URL: %s', (candidate) => {
    expect(dohUrlSchema.safeParse(candidate).success).toBe(false);
  });

  it('rejects CR/LF/NUL and non-ASCII characters in sourceUserAgentSchema', () => {
    expect(sourceUserAgentSchema.safeParse('Mozilla/5.0 (Test)').success).toBe(true);
    expect(sourceUserAgentSchema.safeParse('Bad\r\nX-Injected: 1').success).toBe(false);
    expect(sourceUserAgentSchema.safeParse('Bad\0Agent').success).toBe(false);
    expect(sourceUserAgentSchema.safeParse('Agent-日本語').success).toBe(false);
    expect(sourceUserAgentSchema.safeParse('').success).toBe(false);
  });
});

describe('source & browser session schemas', () => {
  it('blocks CR/LF/NUL header injection in cookies and non-ASCII in userAgent', () => {
    const validCookie = {
      name: 'cf_clearance',
      value: 'abc123',
      domain: 'example.com',
      path: '/',
    };
    expect(sourceBrowserCookieSchema.safeParse(validCookie).success).toBe(true);
    for (const field of ['name', 'value', 'domain', 'path'] as const) {
      for (const bad of ['foo\rbar', 'foo\nbar', 'foo\0bar']) {
        const value = field === 'path' ? `/${bad}` : bad;
        expect(
          sourceBrowserCookieSchema.safeParse({ ...validCookie, [field]: value }).success,
        ).toBe(false);
      }
    }
    expect(
      sourceBrowserSessionBodySchema.safeParse({ userAgent: 'Valid/1.0', cookies: [validCookie] })
        .success,
    ).toBe(true);
    expect(
      sourceBrowserSessionBodySchema.safeParse({ userAgent: 'Bad\r\nHeader: 1' }).success,
    ).toBe(false);
  });

  it('enforces combined 5,000 URL cap on sourceUrlKeysBodySchema', () => {
    const half = Array.from({ length: 2500 }, (_, i) => `https://example.com/${i}`);
    expect(sourceUrlKeysBodySchema.safeParse({ manga: half, chapters: half }).success).toBe(true);
    expect(
      sourceUrlKeysBodySchema.safeParse({
        manga: half,
        chapters: [...half, 'https://example.com/overflow'],
      }).success,
    ).toBe(false);
    expect(SOURCE_URL_KEYS_LIMIT).toBe(5000);
  });
});

describe('extensionRepository & suwayomi schemas', () => {
  it('rejects non-http(s) URLs in repository & listing schemas', () => {
    expect(addExtensionRepositoryBodySchema.safeParse({ url: 'javascript:alert(1)' }).success).toBe(
      false,
    );
    expect(addExtensionRepositoryBodySchema.safeParse({ url: 'file:///etc/passwd' }).success).toBe(
      false,
    );
    expect(
      addExtensionRepositoryBodySchema.safeParse({ url: 'https://example.com/index.json' }).success,
    ).toBe(true);

    const listing = {
      sources: [
        {
          source_key: 'demo',
          name: 'Demo',
          lang: 'en',
          version: '1.0.0',
          entry_url: 'ftp://example.com/bundle.js',
          base_url: 'https://example.com',
          allowed_hosts: ['example.com'],
          isNSFW: false,
        },
      ],
    };
    expect(extensionRepositoryIndexSchema.safeParse(listing).success).toBe(false);
  });

  it('accepts optional acknowledge_unsigned on anime & suwayomi install bodies', () => {
    expect(
      installAnimeExtensionBodySchema.safeParse({
        repository_id: 'repo-1',
        pkg: 'eu.kanade.tachiyomi.animeextension.en.example',
        acknowledge_unsigned: true,
      }).success,
    ).toBe(true);
    expect(
      suwayomiExtensionActionBodySchema.safeParse({
        action: 'install',
        acknowledge_unsigned: true,
      }).success,
    ).toBe(true);
    expect(
      suwayomiExtensionActionBodySchema.safeParse({ action: 'install', extra: 1 }).success,
    ).toBe(false);
  });

  it('parses v1 and v2 APK repository indexes and drops non-http(s) apkUrl entries', () => {
    const v1 = parseApkRepositoryIndex([
      {
        name: 'Tachiyomi: Demo',
        pkg: 'eu.kanade.tachiyomi.animeextension.en.demo',
        apk: 'demo.apk',
        lang: 'en',
      },
    ]);
    expect(v1?.format).toBe('aniyomi');
    expect(v1?.entries).toHaveLength(1);

    const v2 = parseApkRepositoryIndex({
      name: 'Keiyoushi',
      badgeLabel: 'KEI',
      contact: { website: 'https://keiyoushi.github.io' },
      extensionList: {
        extensions: [
          {
            packageName: 'eu.kanade.tachiyomi.extension.ja.sample',
            name: 'Sample',
            versionName: '1.2.3',
            contentWarning: 'CONTENT_WARNING_NSFW',
            resources: {
              apkUrl: 'https://cdn.example.com/apk/sample.apk',
              iconUrl: 'javascript:alert(1)',
            },
          },
          {
            packageName: 'eu.kanade.tachiyomi.extension.en.bad',
            name: 'Bad Scheme',
            resources: { apkUrl: 'file:///tmp/bad.apk' },
          },
        ],
      },
    });
    expect(v2).toEqual({
      format: 'mihon',
      entries: [
        {
          pkg: 'eu.kanade.tachiyomi.extension.ja.sample',
          name: 'Sample',
          apk: 'sample.apk',
          apk_url: 'https://cdn.example.com/apk/sample.apk',
          version: '1.2.3',
          lang: 'ja',
          nsfw: true,
        },
      ],
      repository: {
        name: 'Keiyoushi',
        badge_label: 'KEI',
        description: null,
        website: 'https://keiyoushi.github.io',
      },
    });

    expect(parseApkRepositoryIndex([])).toBeNull();
    expect(parseApkRepositoryIndex(null)).toBeNull();
  });

  it('rejects credentials, queries, and fragments on suwayomiServerUrlSchema', () => {
    expect(suwayomiServerUrlSchema.safeParse('http://127.0.0.1:4567').success).toBe(true);
    expect(suwayomiServerUrlSchema.safeParse('http://u:p@127.0.0.1:4567').success).toBe(false);
    expect(suwayomiServerUrlSchema.safeParse('http://127.0.0.1:4567?a=1').success).toBe(false);
    expect(suwayomiServerUrlSchema.safeParse('http://127.0.0.1:4567#h').success).toBe(false);
  });

  it('returns { success: false } instead of throwing on malformed suwayomiServerUrlSchema input', () => {
    expect(suwayomiServerUrlSchema.safeParse('not-a-url').success).toBe(false);
    expect(suwayomiSettingsBodySchema.safeParse({ enabled: true, url: 'not-a-url' }).success).toBe(
      false,
    );
  });
});

describe('tracker, manga, chapter, torrent, notification & translate schemas', () => {
  it('restricts connectTrackerBodySchema.base_url to http(s)', () => {
    expect(connectTrackerBodySchema.safeParse({ base_url: 'https://komga.local' }).success).toBe(
      true,
    );
    expect(connectTrackerBodySchema.safeParse({ base_url: 'ftp://komga.local' }).success).toBe(
      false,
    );
  });

  it('rejects non-finite chapter numbers and oversized fields in manga/chapter schemas', () => {
    expect(
      addMangaBodySchema.safeParse({
        source: 's',
        title: 'T',
        slug: 't',
        description: '',
        genres: '',
        chapters: [{ id: 'c1', chapter_number: Number.NaN }],
      }).success,
    ).toBe(false);

    expect(
      addChapterAsHistoryBodySchema.safeParse({
        id: 'c1',
        source: 's',
        manga_slug: 'm',
        chapter_number: Number.POSITIVE_INFINITY,
      }).success,
    ).toBe(false);
  });

  it('validates torrent settings, stream params, and resolve body contracts', () => {
    expect(torrServerUrlSchema.safeParse('').success).toBe(true);
    expect(torrServerUrlSchema.safeParse('http://127.0.0.1:8090').success).toBe(true);
    expect(torrServerUrlSchema.safeParse('http://user:pass@127.0.0.1:8090').success).toBe(false);
    expect(torrServerUrlSchema.safeParse('http://127.0.0.1:8090?q=1').success).toBe(false);

    expect(
      createTorrentIndexerBodySchema.safeParse({
        name: 'Nyaa',
        url: 'https://nyaa.si/?page=rss',
        api_key: 'bad\nkey',
      }).success,
    ).toBe(false);

    expect(resolveTorrentBodySchema.safeParse({}).success).toBe(false);
    expect(resolveTorrentBodySchema.safeParse({ magnet: 'magnet:?xt=urn:btih:1234' }).success).toBe(
      true,
    );
    expect(torrentStreamParamsSchema.safeParse({ hash: 'a'.repeat(40), index: '0' }).success).toBe(
      true,
    );
    expect(torrentStreamParamsSchema.safeParse({ hash: '../etc', index: '0' }).success).toBe(false);
  });

  it('validates notification channels and rejects credentials embedded in URL', () => {
    expect(
      createNotificationChannelBodySchema.safeParse({
        kind: 'discord',
        name: 'Alerts',
        url: 'https://discord.com/api/webhooks/123/token',
      }).success,
    ).toBe(true);
    expect(
      createNotificationChannelBodySchema.safeParse({
        kind: 'discord',
        name: 'Alerts',
        url: 'https://evil.example/api/webhooks/123/token',
      }).success,
    ).toBe(false);
    expect(
      createNotificationChannelBodySchema.safeParse({
        kind: 'webhook',
        name: 'Hook',
        url: 'https://user:pass@example.com/hook',
      }).success,
    ).toBe(false);
    expect(
      createNotificationChannelBodySchema.safeParse({
        kind: 'telegram',
        name: 'TG',
        token: '123456:abcdefghijklmnopqrstuvwxyz',
        chat_id: '-100123456',
      }).success,
    ).toBe(true);
  });

  it('validates translate settings and saved clear query invariants', () => {
    expect(
      translateSettingsBodySchema.safeParse({
        provider: 'deepl',
        api_key: 'key',
        clear_api_key: true,
      }).success,
    ).toBe(false);
    expect(
      translateSettingsBodySchema.safeParse({
        provider: 'libretranslate',
        url: 'https://user:pass@lt.example.com',
      }).success,
    ).toBe(false);
    expect(clearSavedTranslationsQuerySchema.safeParse({ page: 'p1' }).success).toBe(false);
    expect(
      clearSavedTranslationsQuerySchema.safeParse({ scope: 'ch:s:m:1', page: 'p1' }).success,
    ).toBe(true);
    expect(clearSavedTranslationsQuerySchema.safeParse({}).success).toBe(true);
  });

  it('returns { success: false } instead of throwing on malformed translateSettingsBodySchema URL', () => {
    expect(
      translateSettingsBodySchema.safeParse({
        provider: 'libretranslate',
        url: 'not-a-url',
      }).success,
    ).toBe(false);
  });

  it('bounds pagination limit and rejects invalid coercions', () => {
    expect(listPageQuerySchema.parse({ limit: String(MAX_PAGE_LIMIT), offset: '0' })).toEqual({
      limit: MAX_PAGE_LIMIT,
      offset: 0,
    });
    expect(listPageQuerySchema.safeParse({ limit: String(MAX_PAGE_LIMIT + 1) }).success).toBe(
      false,
    );
    expect(listPageQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(listPageQuerySchema.safeParse({ offset: '-1' }).success).toBe(false);
  });
});

describe('restore backup superRefine invariants', () => {
  const baseBackup = () => ({
    jobId: '00000000-0000-4000-8000-000000000001',
    expectedUserId: null,
    version: 2 as const,
    manga: [
      {
        id: 'm1',
        source: 'mangadex',
        slug: 'one',
        title: 'One',
        author: 'A',
        thumbnail_url: '',
        artist: null,
        description: '',
        genres: '',
        status: 'ONGOING',
        rating: null,
        chapters: [
          {
            id: 'c1',
            url: '',
            name: 'Ch 1',
            scanlator: null,
            chapter_number: 1,
            last_page_read: 0,
            is_read: false,
            is_bookmark: false,
            release_date: null,
            page_count: 10,
          },
        ],
      },
    ],
    library: [
      {
        manga_id: 'm1',
        is_bookmarked: false,
        shelf_status: 'READING' as const,
        notification_read: false,
      },
    ],
    history: [],
  });

  it('accepts valid v2 backup and falls back to id in backupChapterKey', () => {
    expect(replaceBackupBodySchema.safeParse(baseBackup()).success).toBe(true);
    expect(backupChapterKey({ id: 'legacy-id' })).toBe('legacy-id');
    expect(backupChapterKey({ id: 'row-id', source_chapter_key: 'src-key' })).toBe('src-key');
  });

  it('rejects duplicate titles, duplicate chapters within a title, and dangling/duplicate library rows', () => {
    const dupTitle = baseBackup();
    dupTitle.manga.push({ ...dupTitle.manga[0], id: 'm2' }); // same source+slug
    expect(replaceBackupBodySchema.safeParse(dupTitle).success).toBe(false);

    const dupChapter = baseBackup();
    dupChapter.manga[0].chapters.push({ ...dupChapter.manga[0].chapters[0] });
    expect(replaceBackupBodySchema.safeParse(dupChapter).success).toBe(false);

    const danglingLib = baseBackup();
    danglingLib.library.push({
      manga_id: 'missing',
      is_bookmarked: false,
      shelf_status: null,
      notification_read: false,
    });
    expect(replaceBackupBodySchema.safeParse(danglingLib).success).toBe(false);

    const dupLib = baseBackup();
    dupLib.library.push({ ...dupLib.library[0] });
    expect(replaceBackupBodySchema.safeParse(dupLib).success).toBe(false);

    const { jobId: _omit, ...preview } = baseBackup();
    expect(previewBackupBodySchema.safeParse(preview).success).toBe(true);
  });
});
