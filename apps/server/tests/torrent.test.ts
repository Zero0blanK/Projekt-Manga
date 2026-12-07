import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

vi.mock('../src/services/sandboxedSourceRegistry.service.js', () => ({
  getInstalledSandboxedSource: vi.fn(async () => undefined),
  getInstalledSandboxedSources: vi.fn(async () => []),
}));

import app from '../src/app.js';
import { resolveSource } from '../src/services/sourceResolver.service.js';
import sourceService from '../src/services/source.service.js';
import {
  base32ToHex,
  buildMagnetUri,
  createTorrentStreamToken,
  decodeBencode,
  decodeTorrentBuffer,
  encodeBencode,
  groupTorrentItems,
  parseMagnetUri,
  parseReleaseTitle,
  parseTorznabXml,
  readTorrentStreamToken,
  resetTorrentRegistryForTests,
  setTorrentStorageDirForTests,
  TORRENT_SOURCE_PREFIX,
  validateIndexerUrl,
} from '../src/services/torrent/index.js';
import { UnsafeUrlError } from '../src/utils/ssrfGuard.js';

const SAMPLE_VIDEO_BYTES = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'ascii');
const SAMPLE_INFO_HASH = '0123456789abcdef0123456789abcdef01234567';
// RFC 4648 base32 encoding of 0x0123456789abcdef0123456789abcdef01234567
const SAMPLE_INFO_HASH_BASE32 = 'AERUKZ4JVPG66AJDIVTYTK6N54ASGRLH';

const SAMPLE_TORZNAB_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <title>Local Test Indexer</title>
    <item>
      <title>[SubsPlease] Frieren - 01 (1080p) [ABC12345].mkv</title>
      <link>http://127.0.0.1/download/1.torrent</link>
      <pubDate>Fri, 29 Sep 2023 14:00:00 GMT</pubDate>
      <enclosure url="http://127.0.0.1/download/1.torrent" length="1400000000" type="application/x-bittorrent" />
      <torznab:attr name="seeders" value="420" />
      <torznab:attr name="peers" value="500" />
      <torznab:attr name="size" value="1400000000" />
      <torznab:attr name="infohash" value="${SAMPLE_INFO_HASH}" />
      <torznab:attr name="magneturl" value="magnet:?xt=urn:btih:${SAMPLE_INFO_HASH}&amp;dn=Frieren+01" />
    </item>
    <item>
      <title>[SubsPlease] Frieren - 01 (720p) [DEF67890].mkv</title>
      <link>http://127.0.0.1/download/1-720.torrent</link>
      <pubDate>Fri, 29 Sep 2023 14:05:00 GMT</pubDate>
      <torznab:attr name="seeders" value="120" />
      <torznab:attr name="peers" value="150" />
      <torznab:attr name="infohash" value="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" />
    </item>
    <item>
      <title>[SubsPlease] Frieren - 02 (1080p) [11223344].mkv</title>
      <link>http://127.0.0.1/download/2.torrent</link>
      <pubDate>Fri, 06 Oct 2023 14:00:00 GMT</pubDate>
      <torznab:attr name="seeders" value="380" />
      <torznab:attr name="infohash" value="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" />
    </item>
  </channel>
</rss>`;

function makeSampleTorrentBuffer(multiFile = false): Buffer {
  const info = multiFile
    ? {
        name: 'Frieren',
        'piece length': 262144,
        pieces: Buffer.alloc(20, 0xaa),
        files: [
          { length: 1024, path: ['Frieren - 01 (1080p).mkv'] },
          { length: 2048, path: ['Extras', 'Frieren - 02 (1080p).mkv'] },
        ],
      }
    : {
        name: 'Frieren - 01 (1080p).mkv',
        length: 123456,
        'piece length': 262144,
        pieces: Buffer.alloc(20, 0xbb),
      };
  return encodeBencode({
    announce: 'http://tracker.example.test/announce',
    'announce-list': [
      ['http://tracker.example.test/announce'],
      ['udp://tracker2.example.test:6969/announce'],
    ],
    info,
  });
}

describe('torrent bencode & magnet URI parser', () => {
  it('encodes and decodes integers, byte strings, lists, and dictionaries', () => {
    const encoded = encodeBencode({
      alpha: 42,
      neg: -7,
      zero: 0,
      text: 'hello',
      list: [1, Buffer.from('bin'), { nested: 99 }],
    });
    const decoded = decodeBencode(encoded) as Record<string, unknown>;
    expect(decoded.alpha).toBe(42);
    expect(decoded.neg).toBe(-7);
    expect(decoded.zero).toBe(0);
    expect(Buffer.isBuffer(decoded.text) && decoded.text.toString('utf8')).toBe('hello');
    expect(Array.isArray(decoded.list)).toBe(true);
  });

  it('rejects malformed bencode inputs', () => {
    expect(() => decodeBencode(Buffer.from(''))).toThrow();
    expect(() => decodeBencode(Buffer.from('i-0e'))).toThrow();
    expect(() => decodeBencode(Buffer.from('i03e'))).toThrow();
    expect(() => decodeBencode(Buffer.from('5:abc'))).toThrow();
    expect(() => decodeBencode(Buffer.from('l4:spam'))).toThrow();
  });

  it('decodes single-file and multi-file .torrent buffers with accurate raw SHA-1 infoHash', () => {
    const singleBuf = makeSampleTorrentBuffer(false);
    const single = decodeTorrentBuffer(singleBuf);
    const expectedSingleHash = crypto
      .createHash('sha1')
      .update(
        encodeBencode({
          name: 'Frieren - 01 (1080p).mkv',
          length: 123456,
          'piece length': 262144,
          pieces: Buffer.alloc(20, 0xbb),
        }),
      )
      .digest('hex');

    expect(single.infoHash).toBe(expectedSingleHash);
    expect(single.name).toBe('Frieren - 01 (1080p).mkv');
    expect(single.files).toEqual([{ index: 0, path: 'Frieren - 01 (1080p).mkv', length: 123456 }]);
    expect(single.trackers).toEqual([
      'http://tracker.example.test/announce',
      'udp://tracker2.example.test:6969/announce',
    ]);
    expect(single.magnet).toContain(`xt=urn:btih:${expectedSingleHash}`);

    const multi = decodeTorrentBuffer(makeSampleTorrentBuffer(true));
    expect(multi.files).toEqual([
      { index: 0, path: 'Frieren - 01 (1080p).mkv', length: 1024 },
      { index: 1, path: 'Extras/Frieren - 02 (1080p).mkv', length: 2048 },
    ]);
  });

  it('parses both 40-char hex and 32-char base32 btih magnet URIs', () => {
    expect(base32ToHex(SAMPLE_INFO_HASH_BASE32)).toBe(SAMPLE_INFO_HASH);

    const hexMagnet = buildMagnetUri(SAMPLE_INFO_HASH, 'Frieren Ep 1', [
      'http://tracker.example.test/announce',
    ]);
    const parsedHex = parseMagnetUri(hexMagnet);
    expect(parsedHex.infoHash).toBe(SAMPLE_INFO_HASH);
    expect(parsedHex.name).toBe('Frieren Ep 1');
    expect(parsedHex.trackers).toEqual(['http://tracker.example.test/announce']);

    const b32Magnet = `magnet:?xt=urn:btih:${SAMPLE_INFO_HASH_BASE32}&dn=Frieren+Base32&tr=udp%3A%2F%2Ftr.example%3A6969`;
    const parsedB32 = parseMagnetUri(b32Magnet);
    expect(parsedB32.infoHash).toBe(SAMPLE_INFO_HASH);
    expect(parsedB32.name).toBe('Frieren Base32');
    expect(parsedB32.trackers).toEqual(['udp://tr.example:6969']);

    expect(() => parseMagnetUri('https://not-a-magnet.example')).toThrow();
    expect(() => parseMagnetUri('magnet:?dn=NoHash')).toThrow();
  });
});

describe('anime release parser & episode grouper', () => {
  it('parses common anime and scene naming conventions', () => {
    const subsPlease = parseReleaseTitle('[SubsPlease] Frieren - 01 (1080p) [ABC123].mkv');
    expect(subsPlease.group).toBe('SubsPlease');
    expect(subsPlease.seriesTitle).toBe('Frieren');
    expect(subsPlease.seriesSlug).toBe('frieren');
    expect(subsPlease.episodeNumber).toBe(1);
    expect(subsPlease.resolution).toBe('1080p');
    expect(subsPlease.isBatch).toBe(false);

    const scene = parseReleaseTitle('Show.Name.S01E05.1080p.WEB-DL.mkv');
    expect(scene.seriesTitle).toBe('Show Name');
    expect(scene.seriesSlug).toBe('show-name');
    expect(scene.season).toBe(1);
    expect(scene.episodeNumber).toBe(5);
    expect(scene.resolution).toBe('1080p');
    expect(scene.isBatch).toBe(false);

    const explicitEp = parseReleaseTitle('Dungeon Meshi Episode 12 720p');
    expect(explicitEp.seriesTitle).toBe('Dungeon Meshi');
    expect(explicitEp.episodeNumber).toBe(12);
    expect(explicitEp.resolution).toBe('720p');

    const batchRange = parseReleaseTitle('[Judas] Frieren - 01-12 (1080p) [HEVC]');
    expect(batchRange.group).toBe('Judas');
    expect(batchRange.seriesTitle).toBe('Frieren');
    expect(batchRange.episodeNumber).toBe(1);
    expect(batchRange.batchEnd).toBe(12);
    expect(batchRange.isBatch).toBe(true);

    const sxeBatch = parseReleaseTitle('Show.Name.S02E01-E12.1080p.BluRay');
    expect(sxeBatch.seriesTitle).toBe('Show Name');
    expect(sxeBatch.season).toBe(2);
    expect(sxeBatch.episodeNumber).toBe(1);
    expect(sxeBatch.batchEnd).toBe(12);
    expect(sxeBatch.isBatch).toBe(true);
  });

  it('parses Torznab XML and groups items into deduplicated sorted episodes', () => {
    const items = parseTorznabXml(SAMPLE_TORZNAB_XML);
    expect(items).toHaveLength(3);
    expect(items[0].seeders).toBe(420);
    expect(items[0].sizeBytes).toBe(1400000000);
    expect(items[0].infoHash).toBe(SAMPLE_INFO_HASH);
    expect(items[0].magnet).toContain(`urn:btih:${SAMPLE_INFO_HASH}`);
    // Second item has infohash without magneturl -> synthesized magnet
    expect(items[1].magnet).toContain('urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

    const grouped = groupTorrentItems(items);
    expect(grouped).toHaveLength(1);
    expect(grouped[0].slug).toBe('frieren');
    expect(grouped[0].title).toBe('Frieren');
    expect(grouped[0].episodes).toHaveLength(2);
    expect(grouped[0].episodes[0].episodeNumber).toBe(1);
    // Higher seeders (420 / 1080p) ranked first among alternates for episode 1
    expect(grouped[0].episodes[0].releases).toHaveLength(2);
    expect(grouped[0].episodes[0].releases[0].parsed.resolution).toBe('1080p');
    expect(grouped[0].episodes[1].episodeNumber).toBe(2);
  });
});

describe('SSRF guard & stream tokens', () => {
  it('blocks loopback URLs unless allow_local_indexers is enabled, and always blocks private/metadata IPs', async () => {
    await expect(validateIndexerUrl('http://127.0.0.1:9696/api', false)).rejects.toThrow(
      UnsafeUrlError,
    );
    await expect(validateIndexerUrl('http://localhost:9117/api', false)).rejects.toThrow(
      UnsafeUrlError,
    );

    const localOk = await validateIndexerUrl('http://127.0.0.1:9696/api', true);
    expect(localOk.isLocal).toBe(true);

    // Non-loopback private/link-local addresses must remain blocked even when allow_local_indexers=true
    await expect(
      validateIndexerUrl('http://169.254.169.254/latest/meta-data', true),
    ).rejects.toThrow(UnsafeUrlError);
    await expect(validateIndexerUrl('http://10.0.0.5/api', true)).rejects.toThrow(UnsafeUrlError);
  });

  it('signs, validates, and expires torrent stream tokens', () => {
    const now = 1_700_000_000_000;
    const token = createTorrentStreamToken(
      { hash: SAMPLE_INFO_HASH, index: 1, fileName: 'ep01.mp4' },
      now,
    );
    const decoded = readTorrentStreamToken(token, now + 1000);
    expect(decoded).toMatchObject({
      hash: SAMPLE_INFO_HASH,
      index: 1,
      fileName: 'ep01.mp4',
    });
    // Tampered token rejected
    expect(readTorrentStreamToken(`${token}x`, now + 1000)).toBeNull();
    // Expired token rejected
    expect(readTorrentStreamToken(token, now + 9 * 60 * 60 * 1000)).toBeNull();
  });
});

describe('torrent API routes, TorrServer Range proxy, and sourceResolver wiring', () => {
  let tempDir: string;
  let mockServer: http.Server;
  let mockBaseUrl: string;
  let lastTorrServerAuth: string | undefined;
  let lastTorznabQuery: string | undefined;
  const savedEnv = {
    TOKEN_ENCRYPTION_KEY: process.env.TOKEN_ENCRYPTION_KEY,
    ADMIN_TOKEN: process.env.ADMIN_TOKEN,
  };

  beforeAll(async () => {
    process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    delete process.env.ADMIN_TOKEN;

    mockServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (url.pathname === '/echo') {
        lastTorrServerAuth = req.headers.authorization;
        if (req.headers.authorization === 'Basic ' + Buffer.from('bad:creds').toString('base64')) {
          res.statusCode = 401;
          res.end('Unauthorized');
          return;
        }
        res.setHeader('Content-Type', 'text/plain');
        res.end('MatriX.134-test');
        return;
      }

      if (url.pathname === '/torrents' && req.method === 'POST') {
        lastTorrServerAuth = req.headers.authorization;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          action?: string;
          link?: string;
          hash?: string;
          title?: string;
        };
        const hash =
          body.hash ||
          (body.link?.match(/btih:([a-fA-F0-9]{40})/)?.[1]?.toLowerCase() ?? SAMPLE_INFO_HASH);
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            hash,
            title: body.title || 'Frieren - 01',
            file_stats: [
              { id: 1, path: 'Frieren - 01 (1080p).mp4', length: SAMPLE_VIDEO_BYTES.length },
            ],
          }),
        );
        return;
      }

      if (url.pathname.startsWith('/stream/')) {
        lastTorrServerAuth = req.headers.authorization;
        const range = req.headers.range;
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Accept-Ranges', 'bytes');
        if (range) {
          const match = /^bytes=(\d+)-(\d*)$/.exec(range);
          if (match) {
            const start = Number(match[1]);
            const end = match[2] ? Number(match[2]) : SAMPLE_VIDEO_BYTES.length - 1;
            const slice = SAMPLE_VIDEO_BYTES.subarray(start, end + 1);
            res.statusCode = 206;
            res.setHeader('Content-Range', `bytes ${start}-${end}/${SAMPLE_VIDEO_BYTES.length}`);
            res.setHeader('Content-Length', String(slice.length));
            if (req.method === 'HEAD') {
              res.end();
              return;
            }
            res.end(slice);
            return;
          }
        }
        res.statusCode = 200;
        res.setHeader('Content-Length', String(SAMPLE_VIDEO_BYTES.length));
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        res.end(SAMPLE_VIDEO_BYTES);
        return;
      }

      if (url.pathname === '/torznab/api') {
        lastTorznabQuery = url.search;
        res.setHeader('Content-Type', 'application/rss+xml');
        res.end(SAMPLE_TORZNAB_XML);
        return;
      }

      if (url.pathname === '/sample.torrent') {
        res.setHeader('Content-Type', 'application/x-bittorrent');
        res.end(makeSampleTorrentBuffer(false));
        return;
      }

      res.statusCode = 404;
      res.end('Not Found');
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const address = mockServer.address() as AddressInfo;
    mockBaseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      mockServer.close((err) => (err ? reject(err) : resolve())),
    );
    if (savedEnv.TOKEN_ENCRYPTION_KEY === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = savedEnv.TOKEN_ENCRYPTION_KEY;
    if (savedEnv.ADMIN_TOKEN === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = savedEnv.ADMIN_TOKEN;
  });

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'projekt-manga-torrent-test-'));
    setTorrentStorageDirForTests(tempDir);
    lastTorrServerAuth = undefined;
    lastTorznabQuery = undefined;
    delete process.env.ADMIN_TOKEN;
  });

  afterEach(async () => {
    setTorrentStorageDirForTests(null);
    resetTorrentRegistryForTests();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('persists settings with encrypted password, tests TorrServer, and never leaks secrets', async () => {
    const initial = await request(app).get('/api/torrents/settings').expect(200);
    expect(initial.body.data).toEqual({
      torrserver_url: '',
      has_auth: false,
      username: null,
      allow_local_indexers: false,
    });

    const saved = await request(app)
      .patch('/api/torrents/settings')
      .send({
        torrserver_url: mockBaseUrl,
        username: 'admin',
        password: 'super-secret-password',
        allow_local_indexers: true,
      })
      .expect(200);

    expect(saved.body.data).toEqual({
      torrserver_url: mockBaseUrl,
      has_auth: true,
      username: 'admin',
      allow_local_indexers: true,
    });
    expect(JSON.stringify(saved.body)).not.toContain('super-secret-password');

    const rawFile = await fs.readFile(path.join(tempDir, 'torrent-settings.json'), 'utf8');
    expect(rawFile).not.toContain('super-secret-password');

    const testRes = await request(app).post('/api/torrents/test').expect(200);
    expect(testRes.body.data).toMatchObject({
      engine: 'torrserver',
      connected: true,
      version: 'MatriX.134-test',
    });
    expect(lastTorrServerAuth).toBe(
      `Basic ${Buffer.from('admin:super-secret-password').toString('base64')}`,
    );
  });

  it('enforces requireAdmin on admin routes when ADMIN_TOKEN is set and client is non-loopback', async () => {
    process.env.ADMIN_TOKEN = 'test-admin-token-12345678';
    await request(app)
      .get('/api/torrents/settings')
      .set('X-Forwarded-For', '203.0.113.10')
      .expect(403);
    const ok = await request(app)
      .get('/api/torrents/settings')
      .set('X-Forwarded-For', '203.0.113.10')
      .set('X-Admin-Token', 'test-admin-token-12345678')
      .expect(200);
    expect(ok.body.success).toBe(true);
  });

  it('manages Torznab indexers, enforces allow_local_indexers, and wires into sourceResolver & sourceService', async () => {
    // Blocked while allow_local_indexers is false
    await request(app)
      .post('/api/torrents/indexers')
      .send({
        name: 'Local Prowlarr',
        url: `${mockBaseUrl}/torznab/api`,
        format: 'torznab',
        kind: 'anime',
        api_key: 'indexer-secret-key',
      })
      .expect(400);

    // Enable allow_local_indexers
    await request(app)
      .patch('/api/torrents/settings')
      .send({ allow_local_indexers: true })
      .expect(200);

    const created = await request(app)
      .post('/api/torrents/indexers')
      .send({
        name: 'Local Prowlarr',
        url: `${mockBaseUrl}/torznab/api`,
        format: 'torznab',
        kind: 'anime',
        api_key: 'indexer-secret-key',
      })
      .expect(201);

    const indexer = created.body.data as { id: string; has_api_key: boolean };
    expect(indexer.has_api_key).toBe(true);
    expect(JSON.stringify(created.body)).not.toContain('indexer-secret-key');

    const sourceId = `${TORRENT_SOURCE_PREFIX}${indexer.id}`;

    // Listed in sourceService.getSources()
    const summaries = await sourceService.getSources();
    expect(summaries).toContainEqual(
      expect.objectContaining({
        id: sourceId,
        name: 'Local Prowlarr',
        provider: 'torrent',
        kind: 'anime',
      }),
    );

    // Resolved via sourceResolver.resolveSource()
    const source = await resolveSource(sourceId);
    expect(source).toBeDefined();
    expect(source?.kind).toBe('anime');

    const page = await source!.fetchMangaPage!('latest', { limit: 10 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0].title).toBe('Frieren');
    expect(lastTorznabQuery).toContain('apikey=indexer-secret-key');

    const details = await source!.fetchMangaDetails('frieren');
    expect(details.chapters).toHaveLength(2);
    expect(details.chapters[0].chapter_number).toBe(1);

    // Without TorrServer configured -> clear actionable error
    if (source?.kind === 'anime') {
      await expect(source.fetchEpisodeStreams(details.chapters[0].id, 'frieren')).rejects.toThrow(
        /TorrServer is not configured/i,
      );
    }

    // Configure TorrServer and resolve episode streams
    await request(app)
      .patch('/api/torrents/settings')
      .send({ torrserver_url: mockBaseUrl })
      .expect(200);

    if (source?.kind === 'anime') {
      const streams = await source.fetchEpisodeStreams(details.chapters[0].id, 'frieren');
      expect(streams.streams.length).toBeGreaterThanOrEqual(1);
      expect(streams.streams[0].url).toMatch(/^\/api\/torrents\/stream\/[a-f0-9]{40}\/\d+\?t=/);

      // End-to-end HTTP check through /api/source/:sourceId/episode/:episodeId/streams
      // verifying proxiedEpisodeStreams preserves signed torrent proxy paths (not media-proxy 400).
      const apiStreams = await request(app)
        .get(
          `/api/source/${encodeURIComponent(sourceId)}/episode/${encodeURIComponent(details.chapters[0].id)}/streams`,
        )
        .query({ manga_slug: 'frieren' })
        .expect(200);
      const proxiedUrl = apiStreams.body.data.streams[0].url as string;
      expect(proxiedUrl).toMatch(/^\/api\/torrents\/stream\/[a-f0-9]{40}\/\d+\?t=/);
      const rangePlay = await request(app).get(proxiedUrl).set('Range', 'bytes=0-9').expect(206);
      expect(Buffer.from(rangePlay.body).toString('ascii')).toBe('0123456789');
    }

    // Disable indexer -> removed from getSources & resolveSource
    await request(app)
      .patch(`/api/torrents/indexers/${indexer.id}`)
      .send({ enabled: false })
      .expect(200);
    expect(await resolveSource(sourceId)).toBeUndefined();

    // Delete indexer
    await request(app).delete(`/api/torrents/indexers/${indexer.id}`).expect(200);
    const listAfter = await request(app).get('/api/torrents/indexers').expect(200);
    expect(listAfter.body.data).toEqual([]);
  });

  it('resolves magnet and .torrent URLs and Range-proxies streams via /api/torrents/stream/:hash/:index', async () => {
    await request(app)
      .patch('/api/torrents/settings')
      .send({
        torrserver_url: mockBaseUrl,
        username: 'streamuser',
        password: 'streampassword',
        allow_local_indexers: true,
      })
      .expect(200);

    // Resolve magnet URI via TorrServer -> returns signed /api/torrents/stream/... URL
    const resolvedMagnet = await request(app)
      .post('/api/torrents/resolve')
      .send({ magnet: buildMagnetUri(SAMPLE_INFO_HASH, 'Frieren Ep 1') })
      .expect(200);

    expect(resolvedMagnet.body.data.info_hash).toBe(SAMPLE_INFO_HASH);
    expect(resolvedMagnet.body.data.files).toHaveLength(1);
    const streamUrl = resolvedMagnet.body.data.files[0].stream_url as string;
    expect(streamUrl).toMatch(new RegExp(`^/api/torrents/stream/${SAMPLE_INFO_HASH}/1\\?t=`));

    // Invalid token -> 403
    await request(app)
      .get(`/api/torrents/stream/${SAMPLE_INFO_HASH}/1?t=invalid.token`)
      .expect(403);

    // Valid signed URL with Range header -> 206 Partial Content
    const rangeRes = await request(app).get(streamUrl).set('Range', 'bytes=0-9').expect(206);
    expect(rangeRes.headers['content-type']).toBe('video/mp4');
    expect(rangeRes.headers['content-range']).toBe(`bytes 0-9/${SAMPLE_VIDEO_BYTES.length}`);
    expect(rangeRes.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.from(rangeRes.body).toString('ascii')).toBe('0123456789');
    expect(lastTorrServerAuth).toBe(
      `Basic ${Buffer.from('streamuser:streampassword').toString('base64')}`,
    );

    // HEAD request works
    await request(app).head(streamUrl).expect(200);

    // Resolve .torrent URL
    const resolvedFile = await request(app)
      .post('/api/torrents/resolve')
      .send({ torrentUrl: `${mockBaseUrl}/sample.torrent` })
      .expect(200);
    expect(resolvedFile.body.data.info_hash).toMatch(/^[a-f0-9]{40}$/);
    expect(resolvedFile.body.data.files[0].stream_url).toContain('/api/torrents/stream/');
  });
});
