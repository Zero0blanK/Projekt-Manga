import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openEventStream } from '../src/eventStream.js';
import {
  ApiError,
  awaitProgressWrite,
  buildApiUrl,
  clearSavedTranslations,
  configureApiClient,
  fetchAllPages,
  flushProgressOutbox,
  isUnreachable,
  normalizeTranslateSettings,
  onRequestFailure,
  request,
  sendOrKeep,
  setProgressOutboxStore,
  setProgressWriteHold,
  subscribeToDownloadEvents,
  trimTrailingSlashes,
  withPendingProgress,
  type PendingWrite,
  type RequestFailure,
} from '../src/index.js';

describe('API client request, URL building, pagination & error classification', () => {
  beforeEach(() => {
    configureApiClient({ baseUrl: 'http://api.test/api///' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    configureApiClient({ baseUrl: 'http://localhost:4000/api' });
  });

  it('trims trailing slashes and omits null/undefined query values', () => {
    expect(trimTrailingSlashes('http://a.test///')).toBe('http://a.test');
    expect(trimTrailingSlashes('///')).toBe('');
    expect(
      buildApiUrl('/manga/list', { limit: 20, offset: 0, q: undefined, tag: null, nsfw: false }),
    ).toBe('http://api.test/api/manga/list?limit=20&offset=0&nsfw=false');
  });

  it('unwraps successful JSON envelopes and emits diagnostics on HTTP/network failures only', async () => {
    const failures: RequestFailure[] = [];
    const unsubscribe = onRequestFailure((f) => failures.push(f));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { id: '1' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ success: false, message: 'Bad token', code: 'TOKEN_INVALID' }),
          {
            status: 401,
            headers: { 'Content-Type': 'application/json', 'x-request-id': 'req-42' },
          },
        ),
      )
      .mockResolvedValueOnce(new Response('<html>502</html>', { status: 502 }))
      .mockRejectedValueOnce(new TypeError('ECONNREFUSED'));
    vi.stubGlobal('fetch', fetchMock);

    try {
      await expect(request<{ id: string }>('/ok')).resolves.toEqual({ id: '1' });
      expect(failures).toHaveLength(0);

      await expect(request('/fail-json?secret=1')).rejects.toMatchObject({
        name: 'ApiError',
        status: 401,
        kind: 'http',
        code: 'TOKEN_INVALID',
        message: 'Bad token',
      });
      expect(failures[0]).toMatchObject({
        path: '/fail-json',
        status: 401,
        kind: 'http',
        code: 'TOKEN_INVALID',
        requestId: 'req-42',
        fromApi: true,
      });

      await expect(request('/fail-html')).rejects.toMatchObject({
        status: 502,
        kind: 'http',
        message: 'Request failed with status 502',
      });
      expect(failures[1]).toMatchObject({ status: 502, fromApi: false });

      await expect(request('/offline')).rejects.toMatchObject({ status: 0, kind: 'network' });
      expect(failures[2]).toMatchObject({ status: 0, kind: 'network', fromApi: false });
    } finally {
      unsubscribe();
    }
  });

  it('classifies caller abort without emitting failure telemetry, and distinguishes timeout', async () => {
    const failures: RequestFailure[] = [];
    const unsubscribe = onRequestFailure((f) => failures.push(f));
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    const timeoutErr = new Error('Timed out');
    timeoutErr.name = 'TimeoutError';

    const controller = new AbortController();
    controller.abort();

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValueOnce(abortErr)
        .mockRejectedValueOnce(abortErr)
        .mockRejectedValueOnce(timeoutErr),
    );

    try {
      // Caller signal already aborted -> 'aborted' and NO telemetry
      await expect(request('/cancelled', { signal: controller.signal })).rejects.toMatchObject({
        kind: 'aborted',
        status: 0,
      });
      expect(failures).toHaveLength(0);

      // Caller signal NOT aborted but AbortError thrown -> composite deadline 'timeout'
      await expect(request('/deadline')).rejects.toMatchObject({ kind: 'timeout', status: 0 });
      await expect(request('/timeout')).rejects.toMatchObject({ kind: 'timeout', status: 0 });
      expect(failures).toHaveLength(2);
    } finally {
      unsubscribe();
    }
  });

  it('aborts while awaiting readiness gate without calling fetch', async () => {
    const controller = new AbortController();
    configureApiClient({
      baseUrl: 'http://api.test/api',
      waitUntilReady: () => new Promise(() => undefined),
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const pending = request('/gated', { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ kind: 'aborted', status: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches sequential pages in fetchAllPages until a short page ends pagination', async () => {
    const calls: Array<{ limit: number; offset: number }> = [];
    const snapshots: number[] = [];
    const result = await fetchAllPages<number>(
      async (page) => {
        calls.push(page);
        if (page.offset === 0) return [1, 2];
        if (page.offset === 2) return Array.from({ length: 200 }, (_, i) => i + 3);
        return [203];
      },
      {
        firstPageSize: 2,
        onPage: (soFar) => snapshots.push(soFar.length),
      },
    );
    expect(calls).toEqual([
      { limit: 2, offset: 0 },
      { limit: 200, offset: 2 },
      { limit: 200, offset: 202 },
    ]);
    expect(snapshots).toEqual([2, 202]);
    expect(result).toHaveLength(203);
  });
});

describe('progressOutbox resilience, folding, and owner isolation', () => {
  let entries: PendingWrite[] = [];
  let activeOwner: string | null = 'user-1';

  beforeEach(() => {
    entries = [];
    activeOwner = 'user-1';
    configureApiClient({ baseUrl: 'http://api.test/api' });
    setProgressOutboxStore({
      read: () => entries.slice(),
      write: (next) => {
        entries = next.slice();
      },
      owner: () => activeOwner,
    });
  });

  afterEach(() => {
    setProgressOutboxStore(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('folds cumulative time_read across offline writes and into subsequent online recovery', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { ok: true } }), { status: 200 }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await sendOrKeep(
      { key: 'h:1', path: '/history/add', body: { page: 1, time_read: 15 } },
      { ok: false },
    );
    await sendOrKeep(
      { key: 'h:1', path: '/history/add', body: { page: 2, time_read: 20 } },
      { ok: false },
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].body).toEqual({ page: 2, time_read: 35 });

    const res = await sendOrKeep(
      { key: 'h:1', path: '/history/add', body: { page: 3, time_read: 10 } },
      { ok: false },
    );
    expect(res).toEqual({ ok: true });
    expect(JSON.parse(fetchMock.mock.calls[2][1].body as string)).toEqual({
      page: 3,
      time_read: 45,
    });
    expect(entries).toHaveLength(0);
  });

  it('retains queued entries on 401/408/429/500/503 but drops permanent 400 validation errors', async () => {
    for (const status of [401, 408, 429, 500, 503]) {
      entries = [
        { key: `k:${status}`, path: '/chapter/x', body: { p: 1 }, at: 1, owner: 'user-1' },
      ];
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ success: false, message: 'err' }), { status }),
          ),
      );
      const outcome = await flushProgressOutbox();
      expect(outcome).toEqual({ sent: 0, remaining: 1 });
      expect(entries).toHaveLength(1);
    }

    entries = [{ key: 'k:400', path: '/chapter/x', body: { p: 1 }, at: 1, owner: 'user-1' }];
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ success: false, message: 'bad' }), { status: 400 }),
        ),
    );
    const dropped = await flushProgressOutbox();
    expect(dropped).toEqual({ sent: 0, remaining: 0 });
    expect(entries).toHaveLength(0);
  });

  it('stops flushing immediately when the active account changes mid-flush', async () => {
    entries = [
      { key: 'k:1', path: '/p/1', body: { a: 1 }, at: 1, owner: 'user-1' },
      { key: 'k:2', path: '/p/2', body: { a: 2 }, at: 2, owner: 'user-1' },
    ];
    const fetchMock = vi.fn().mockImplementation(async () => {
      // Simulate user signing into a different account while the first request is in flight.
      activeOwner = 'user-2';
      return new Response(JSON.stringify({ success: true, data: null }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await flushProgressOutbox();
    // Second entry must NOT be sent under user-2's session!
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(entries).toHaveLength(2);
  });

  it('overlays pending chapter progress only for the matching owner and source', () => {
    entries = [
      {
        key: 'c:1',
        path: '/c',
        body: {},
        at: 1,
        owner: 'user-1',
        chapter: {
          source: 'src-a',
          mangaSlug: 'slug-1',
          sourceChapterKey: 'ch-1',
          lastPageRead: 7,
          isRead: true,
        },
      },
      {
        key: 'c:2',
        path: '/c',
        body: {},
        at: 2,
        owner: 'user-2',
        chapter: {
          source: 'src-a',
          mangaSlug: 'slug-1',
          sourceChapterKey: 'ch-2',
          lastPageRead: 99,
        },
      },
    ];
    const records = [
      { source_chapter_key: 'ch-1', last_page_read: 1, is_read: false },
      { source_chapter_key: 'ch-2', last_page_read: 2, is_read: false },
    ] as Parameters<typeof withPendingProgress>[0];

    const overlaid = withPendingProgress(records, 'slug-1', 'src-a');
    expect(overlaid[0]).toMatchObject({ last_page_read: 7, is_read: true });
    expect(overlaid[1]).toMatchObject({ last_page_read: 2, is_read: false });
    expect(isUnreachable(new ApiError('down', 503, 'http'))).toBe(true);
    expect(isUnreachable(new ApiError('bad', 400, 'http'))).toBe(false);
  });
});

describe('progressHold ticket ordering and cleanup', () => {
  afterEach(() => {
    setProgressWriteHold(null);
  });

  it('supersedes older held writes for the same key and clears stale tickets when unheld', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    setProgressWriteHold(() => gate);

    const first = awaitProgressWrite('ch:1');
    const second = awaitProgressWrite('ch:1');
    const otherKey = awaitProgressWrite('ch:2');

    release();
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(await otherKey).toBe(true);

    // An unheld write arriving after a held one supersedes the held ticket too.
    let release2!: () => void;
    const gate2 = new Promise<void>((resolve) => {
      release2 = resolve;
    });
    setProgressWriteHold(() => gate2);
    const held = awaitProgressWrite('ch:3');
    setProgressWriteHold(null);
    expect(await awaitProgressWrite('ch:3')).toBe(true);
    release2();
    expect(await held).toBe(false);
  });

  it('cleans up ticket state if the hold promise rejects', async () => {
    setProgressWriteHold(() => Promise.reject(new Error('restore failed')));
    await expect(awaitProgressWrite('ch:err')).rejects.toThrow('restore failed');
    setProgressWriteHold(null);
    await expect(awaitProgressWrite('ch:err')).resolves.toBe(true);
  });
});

describe('openEventStream, translate helpers & download SSE', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reconnects with exponential backoff, ignores stale closed instances, and cleans up on close', () => {
    vi.useFakeTimers();
    const instances: FakeEventSource[] = [];
    class FakeEventSource {
      static CLOSED = 2;
      readyState = 0;
      listeners = new Map<string, Array<(e?: unknown) => void>>();
      closed = false;
      constructor(
        public url: string,
        public init?: EventSourceInit,
      ) {
        instances.push(this);
      }
      addEventListener(type: string, fn: (e?: unknown) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type: string, event?: unknown) {
        for (const fn of this.listeners.get(type) ?? []) fn(event);
      }
      close() {
        this.closed = true;
        this.readyState = FakeEventSource.CLOSED;
      }
    }
    vi.stubGlobal('EventSource', FakeEventSource);

    const attached: FakeEventSource[] = [];
    const stop = openEventStream('/events', { withCredentials: true }, (src) => {
      attached.push(src as unknown as FakeEventSource);
    });
    expect(instances).toHaveLength(1);
    expect(instances[0].init).toEqual({ withCredentials: true });

    // Non-CLOSED error does not schedule duplicate reconnect.
    instances[0].emit('error');
    vi.advanceTimersByTime(5000);
    expect(instances).toHaveLength(1);

    // CLOSED error reconnects after 1000ms.
    instances[0].readyState = FakeEventSource.CLOSED;
    instances[0].emit('error');
    instances[0].emit('error'); // duplicate error must not schedule a second timer
    vi.advanceTimersByTime(999);
    expect(instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(instances).toHaveLength(2);

    // Stale error on first socket is ignored now that second socket is active.
    instances[0].emit('error');
    vi.advanceTimersByTime(5000);
    expect(instances).toHaveLength(2);

    // Second socket fails -> backs off to 2000ms; opening resets backoff to 1000ms.
    instances[1].readyState = FakeEventSource.CLOSED;
    instances[1].emit('error');
    vi.advanceTimersByTime(1999);
    expect(instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(instances).toHaveLength(3);

    stop();
    expect(instances[2].closed).toBe(true);
    instances[2].emit('error');
    vi.advanceTimersByTime(60_000);
    expect(instances).toHaveLength(3);
  });

  it('passes withCredentials and ignores malformed JSON frames in subscribeToDownloadEvents', () => {
    let created: { init?: EventSourceInit; emit: (e: string, data: string) => void } | null = null;
    class FakeEventSource {
      static CLOSED = 2;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      constructor(
        public url: string,
        public init?: EventSourceInit,
      ) {
        created = {
          init,
          emit: (type, data) => {
            for (const fn of this.listeners.get(type) ?? []) fn({ data });
          },
        };
      }
      addEventListener(type: string, fn: (e: unknown) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      close() {}
    }
    vi.stubGlobal('EventSource', FakeEventSource);

    const completed: string[] = [];
    const unsubscribe = subscribeToDownloadEvents({
      onComplete: (id) => completed.push(id),
    });
    expect(created!.init).toEqual({ withCredentials: true });
    expect(() => created!.emit('complete', '{not-json')).not.toThrow();
    created!.emit('complete', 'null');
    created!.emit('complete', JSON.stringify({ downloadId: 'dl-1' }));
    expect(completed).toEqual(['dl-1']);
    unsubscribe();
  });

  it('omits undefined query params in clearSavedTranslations and normalizes translate settings', async () => {
    configureApiClient({ baseUrl: 'http://api.test/api' });
    const fetchMock = vi
      .fn()
      .mockImplementation(
        async () =>
          new Response(JSON.stringify({ success: true, data: { removed: 2 } }), { status: 200 }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await clearSavedTranslations({ scope: undefined, page: undefined });
    expect(fetchMock.mock.calls[0][0]).toBe('http://api.test/api/translate/saved');

    await clearSavedTranslations({ scope: 'ch:a:b:1', page: undefined });
    expect(fetchMock.mock.calls[1][0]).toBe(
      'http://api.test/api/translate/saved?scope=ch%3Aa%3Ab%3A1',
    );

    expect(normalizeTranslateSettings(null)).toBeNull();
    expect(normalizeTranslateSettings({ provider: 'unknown' })).toBeNull();
    expect(normalizeTranslateSettings({ provider: 'deepl', has_key: true })).toEqual({
      provider: 'deepl',
      url: null,
      has_key: true,
      key_readable: true,
      updated_at: '',
    });
  });
});
