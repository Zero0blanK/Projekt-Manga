// Minimal Web/Fetch/URL/Encoding shims evaluated inside the QuickJS-NG sandbox before loading
// the extension bundle. All outbound fetches cross back to the Rust/Node host via `__pm_host_fetch`.

(function installSandboxShims() {
  const VALID_ERROR_CODES = new Set([
    'NETWORK_ERROR',
    'TIMEOUT',
    'NOT_FOUND',
    'BLOCKED',
    'CHALLENGE_REQUIRED',
    'RATE_LIMITED',
    'PARSE_ERROR',
    'UPSTREAM_ERROR',
  ]);

  class Headers {
    constructor(init) {
      this._map = new Map();
      if (!init) return;
      if (init instanceof Headers) {
        init.forEach((v, k) => this.append(k, v));
      } else if (Array.isArray(init)) {
        for (const [k, v] of init) this.append(k, v);
      } else if (typeof init === 'object') {
        for (const [k, v] of Object.entries(init)) this.set(k, String(v));
      }
    }
    set(name, value) {
      this._map.set(String(name).toLowerCase(), String(value));
    }
    append(name, value) {
      const key = String(name).toLowerCase();
      const prev = this._map.get(key);
      this._map.set(key, prev ? `${prev}, ${value}` : String(value));
    }
    get(name) {
      return this._map.get(String(name).toLowerCase()) ?? null;
    }
    has(name) {
      return this._map.has(String(name).toLowerCase());
    }
    delete(name) {
      this._map.delete(String(name).toLowerCase());
    }
    forEach(cb) {
      for (const [k, v] of this._map.entries()) cb(v, k, this);
    }
    entries() {
      return this._map.entries();
    }
    [Symbol.iterator]() {
      return this._map.entries();
    }
    toPlainObject() {
      const out = {};
      for (const [k, v] of this._map.entries()) out[k] = v;
      return out;
    }
  }

  class URLSearchParams {
    constructor(init = '') {
      this._entries = [];
      if (typeof init === 'string') {
        const clean = init.startsWith('?') ? init.slice(1) : init;
        if (clean) {
          for (const pair of clean.split('&')) {
            if (!pair) continue;
            const eq = pair.indexOf('=');
            const k = eq === -1 ? pair : pair.slice(0, eq);
            const v = eq === -1 ? '' : pair.slice(eq + 1);
            this._entries.push([
              decodeURIComponent(k.replace(/\+/g, ' ')),
              decodeURIComponent(v.replace(/\+/g, ' ')),
            ]);
          }
        }
      } else if (init instanceof URLSearchParams) {
        for (const [k, v] of init._entries) this._entries.push([k, v]);
      } else if (Array.isArray(init)) {
        for (const [k, v] of init) this._entries.push([String(k), String(v)]);
      } else if (init && typeof init === 'object') {
        for (const [k, v] of Object.entries(init)) this._entries.push([k, String(v)]);
      }
    }
    append(k, v) {
      this._entries.push([String(k), String(v)]);
    }
    set(k, v) {
      const key = String(k);
      let replaced = false;
      this._entries = this._entries.filter(([ek]) => {
        if (ek !== key) return true;
        if (!replaced) {
          replaced = true;
          return true;
        }
        return false;
      });
      if (replaced) {
        for (const entry of this._entries) {
          if (entry[0] === key) {
            entry[1] = String(v);
            break;
          }
        }
      } else {
        this._entries.push([key, String(v)]);
      }
    }
    get(k) {
      const hit = this._entries.find(([ek]) => ek === String(k));
      return hit ? hit[1] : null;
    }
    getAll(k) {
      return this._entries.filter(([ek]) => ek === String(k)).map(([, v]) => v);
    }
    has(k) {
      return this._entries.some(([ek]) => ek === String(k));
    }
    delete(k) {
      this._entries = this._entries.filter(([ek]) => ek !== String(k));
    }
    toString() {
      return this._entries
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
    }
    entries() {
      return this._entries[Symbol.iterator]();
    }
    [Symbol.iterator]() {
      return this._entries[Symbol.iterator]();
    }
  }

  class Response {
    constructor(bodyText, init = {}) {
      this._bodyText = bodyText == null ? '' : String(bodyText);
      this._bodyBase64 = typeof init.bodyBase64 === 'string' ? init.bodyBase64 : null;
      this.status = init.status ?? 200;
      this.statusText = init.statusText ?? '';
      this.ok = this.status >= 200 && this.status < 300;
      this.headers = new Headers(init.headers);
      this.url = init.url ?? '';
    }
    async text() {
      return this._bodyText;
    }
    async json() {
      return JSON.parse(this._bodyText);
    }
    async arrayBuffer() {
      if (this._bodyBase64 !== null && globalThis.Buffer) {
        const buf = globalThis.Buffer.from(this._bodyBase64, 'base64');
        const copy = new Uint8Array(buf.length);
        copy.set(buf);
        return copy.buffer;
      }
      const bytes = new Uint8Array(this._bodyText.length);
      for (let i = 0; i < this._bodyText.length; i += 1) {
        bytes[i] = this._bodyText.charCodeAt(i) & 0xff;
      }
      return bytes.buffer;
    }
    clone() {
      return new Response(this._bodyText, {
        status: this.status,
        statusText: this.statusText,
        headers: this.headers,
        url: this.url,
        bodyBase64: this._bodyBase64,
      });
    }
  }

  globalThis.Headers = Headers;
  globalThis.URLSearchParams = URLSearchParams;
  globalThis.Response = Response;

  if (typeof globalThis.URL === 'undefined') {
    class URL {
      constructor(input, base) {
        let raw = String(input);
        if (base !== undefined && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
          const b = base instanceof URL ? base : new URL(base);
          if (raw.startsWith('//')) {
            raw = `${b.protocol}${raw}`;
          } else if (raw.startsWith('/')) {
            raw = `${b.origin}${raw}`;
          } else {
            const dir = b.pathname.replace(/\/[^/]*$/, '/');
            raw = `${b.origin}${dir}${raw}`;
          }
        }
        const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:)\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(raw);
        if (!m) throw new TypeError(`Invalid URL: ${raw}`);
        this.protocol = m[1].toLowerCase();
        const authority = m[2];
        const at = authority.lastIndexOf('@');
        const hostPort = at === -1 ? authority : authority.slice(at + 1);
        const colon = hostPort.lastIndexOf(':');
        if (colon !== -1 && !hostPort.endsWith(']')) {
          this.hostname = hostPort.slice(0, colon).toLowerCase();
          this.port = hostPort.slice(colon + 1);
        } else {
          this.hostname = hostPort.toLowerCase();
          this.port = '';
        }
        this.host = this.port ? `${this.hostname}:${this.port}` : this.hostname;
        this.origin = `${this.protocol}//${this.host}`;
        this.pathname = m[3] || '/';
        this.searchParams = new URLSearchParams(m[4] || '');
        this.hash = m[5] || '';
      }
      get search() {
        const qs = this.searchParams.toString();
        return qs ? `?${qs}` : '';
      }
      set search(value) {
        this.searchParams = new URLSearchParams(value);
      }
      get href() {
        return `${this.origin}${this.pathname}${this.search}${this.hash}`;
      }
      toString() {
        return this.href;
      }
    }
    globalThis.URL = URL;
  }

  if (typeof globalThis.console === 'undefined') {
    const emit = (prefix, args) => {
      if (typeof globalThis.__pm_host_log === 'function') {
        globalThis.__pm_host_log(
          `${prefix} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`,
        );
      }
    };
    globalThis.console = {
      log: (...a) => emit('[log]', a),
      info: (...a) => emit('[info]', a),
      warn: (...a) => emit('[warn]', a),
      error: (...a) => emit('[error]', a),
      debug: (...a) => emit('[debug]', a),
    };
  }

  if (typeof globalThis.DOMException === 'undefined') {
    globalThis.DOMException = class DOMException extends Error {
      constructor(message = '', name = 'Error') {
        super(message);
        this.name = name;
      }
    };
  }

  if (typeof globalThis.AbortSignal === 'undefined') {
    class AbortSignal {
      constructor() {
        this.aborted = false;
        this.reason = undefined;
        this._listeners = new Set();
        this.onabort = null;
      }
      addEventListener(type, fn) {
        if (type === 'abort' && typeof fn === 'function') this._listeners.add(fn);
      }
      removeEventListener(type, fn) {
        if (type === 'abort') this._listeners.delete(fn);
      }
      throwIfAborted() {
        if (this.aborted) {
          throw (
            this.reason ?? new globalThis.DOMException('The operation was aborted.', 'AbortError')
          );
        }
      }
      _trigger(reason) {
        if (this.aborted) return;
        this.aborted = true;
        this.reason =
          reason !== undefined
            ? reason
            : new globalThis.DOMException('The operation was aborted.', 'AbortError');
        const evt = { type: 'abort', target: this };
        if (typeof this.onabort === 'function') {
          try {
            this.onabort(evt);
          } catch {}
        }
        for (const fn of [...this._listeners]) {
          try {
            fn(evt);
          } catch {}
        }
        this._listeners.clear();
      }
      static abort(reason) {
        const s = new AbortSignal();
        s._trigger(reason);
        return s;
      }
      static timeout(ms) {
        const s = new AbortSignal();
        globalThis.setTimeout(
          () => s._trigger(new globalThis.DOMException('The operation timed out.', 'TimeoutError')),
          ms,
        );
        return s;
      }
    }
    globalThis.AbortSignal = AbortSignal;
  }

  if (typeof globalThis.AbortController === 'undefined') {
    globalThis.AbortController = class AbortController {
      constructor() {
        this.signal = new globalThis.AbortSignal();
      }
      abort(reason) {
        this.signal._trigger(reason);
      }
    };
  }

  if (typeof globalThis.queueMicrotask === 'undefined') {
    globalThis.queueMicrotask = (fn) => Promise.resolve().then(fn);
  }

  if (typeof globalThis.performance === 'undefined') {
    const start = Date.now();
    globalThis.performance = { now: () => Date.now() - start };
  }

  // UTF-8 / Base64 / Hex / Buffer / TextEncoder / TextDecoder / setTimeout shims for cheerio & scrapers.
  const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const B64_LOOKUP = new Uint8Array(128).fill(255);
  for (let i = 0; i < B64_CHARS.length; i += 1) B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;

  function utf8Encode(str) {
    const out = [];
    for (let i = 0; i < str.length; i += 1) {
      let cp = str.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
          i += 1;
        }
      }
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      else if (cp < 0x10000)
        out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      else {
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f),
        );
      }
    }
    return new Uint8Array(out);
  }

  function utf8Decode(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length;) {
      const b0 = bytes[i++];
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
      } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i++] & 0x3f));
      } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
        out += String.fromCharCode(
          ((b0 & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f),
        );
      } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
        const cp =
          ((b0 & 0x07) << 18) |
          ((bytes[i++] & 0x3f) << 12) |
          ((bytes[i++] & 0x3f) << 6) |
          (bytes[i++] & 0x3f);
        const rem = cp - 0x10000;
        out += String.fromCharCode(0xd800 + (rem >> 10), 0xdc00 + (rem & 0x3ff));
      } else {
        out += '\uFFFD';
      }
    }
    return out;
  }

  function u8ToB64(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i];
      const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
      const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
      const tri = (a << 16) | (b << 8) | c;
      out += B64_CHARS[(tri >> 18) & 63];
      out += B64_CHARS[(tri >> 12) & 63];
      out += i + 1 < bytes.length ? B64_CHARS[(tri >> 6) & 63] : '=';
      out += i + 2 < bytes.length ? B64_CHARS[tri & 63] : '=';
    }
    return out;
  }

  function b64ToU8(str) {
    const clean = String(str).replace(/[\s=]/g, '');
    const out = [];
    for (let i = 0; i < clean.length; i += 4) {
      const a = B64_LOOKUP[clean.charCodeAt(i)] ?? 0;
      const b = B64_LOOKUP[clean.charCodeAt(i + 1)] ?? 0;
      const c = i + 2 < clean.length ? (B64_LOOKUP[clean.charCodeAt(i + 2)] ?? 0) : 0;
      const d = i + 3 < clean.length ? (B64_LOOKUP[clean.charCodeAt(i + 3)] ?? 0) : 0;
      const tri = (a << 18) | (b << 12) | (c << 6) | d;
      out.push((tri >> 16) & 0xff);
      if (i + 2 < clean.length) out.push((tri >> 8) & 0xff);
      if (i + 3 < clean.length) out.push(tri & 0xff);
    }
    return new Uint8Array(out);
  }

  globalThis.__pm_u8_to_b64 = u8ToB64;

  if (typeof globalThis.atob === 'undefined') {
    globalThis.atob = (s) => {
      const bytes = b64ToU8(s);
      let out = '';
      for (let i = 0; i < bytes.length; i += 1) out += String.fromCharCode(bytes[i]);
      return out;
    };
  }
  if (typeof globalThis.btoa === 'undefined') {
    globalThis.btoa = (s) => {
      const str = String(s);
      const bytes = new Uint8Array(str.length);
      for (let i = 0; i < str.length; i += 1) bytes[i] = str.charCodeAt(i) & 0xff;
      return u8ToB64(bytes);
    };
  }

  if (typeof globalThis.TextEncoder === 'undefined') {
    globalThis.TextEncoder = class TextEncoder {
      encode(input = '') {
        return utf8Encode(String(input));
      }
    };
  }
  if (typeof globalThis.TextDecoder === 'undefined') {
    globalThis.TextDecoder = class TextDecoder {
      decode(input) {
        if (!input) return '';
        const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
        return utf8Decode(bytes);
      }
    };
  }

  if (typeof globalThis.Buffer === 'undefined') {
    class Buffer extends Uint8Array {
      static isBuffer(obj) {
        return obj instanceof Buffer;
      }
      static alloc(size, fill = 0) {
        const b = new Buffer(size);
        if (fill) b.fill(typeof fill === 'number' ? fill : String(fill).charCodeAt(0));
        return b;
      }
      static allocUnsafe(size) {
        return new Buffer(size);
      }
      static concat(list, totalLength) {
        const len = totalLength ?? list.reduce((n, item) => n + item.length, 0);
        const out = new Buffer(len);
        let offset = 0;
        for (const item of list) {
          out.set(item, offset);
          offset += item.length;
        }
        return out;
      }
      static byteLength(value, encoding = 'utf8') {
        if (value instanceof Uint8Array) return value.byteLength;
        return Buffer.from(String(value), encoding).byteLength;
      }
      static from(value, encoding = 'utf8') {
        if (value instanceof Uint8Array) {
          const out = new Buffer(value.length);
          out.set(value);
          return out;
        }
        if (value instanceof ArrayBuffer) {
          const out = new Buffer(value.byteLength);
          out.set(new Uint8Array(value));
          return out;
        }
        if (Array.isArray(value)) {
          return new Buffer(value);
        }
        const str = String(value);
        const enc = String(encoding).toLowerCase();
        if (enc === 'base64' || enc === 'base64url') {
          const normalized = enc === 'base64url' ? str.replace(/-/g, '+').replace(/_/g, '/') : str;
          return Buffer.from(b64ToU8(normalized));
        }
        if (enc === 'hex') {
          const clean = str.replace(/\s/g, '');
          const out = new Buffer(Math.floor(clean.length / 2));
          for (let i = 0; i < out.length; i += 1) {
            out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
          }
          return out;
        }
        if (enc === 'latin1' || enc === 'binary') {
          const out = new Buffer(str.length);
          for (let i = 0; i < str.length; i += 1) out[i] = str.charCodeAt(i) & 0xff;
          return out;
        }
        return Buffer.from(utf8Encode(str));
      }
      toString(encoding = 'utf8', start = 0, end = this.length) {
        const slice = start === 0 && end === this.length ? this : this.subarray(start, end);
        const enc = String(encoding).toLowerCase();
        if (enc === 'base64') return u8ToB64(slice);
        if (enc === 'base64url') {
          return u8ToB64(slice).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        }
        if (enc === 'hex') {
          let out = '';
          for (let i = 0; i < slice.length; i += 1) {
            out += slice[i].toString(16).padStart(2, '0');
          }
          return out;
        }
        if (enc === 'latin1' || enc === 'binary') {
          let out = '';
          for (let i = 0; i < slice.length; i += 1) out += String.fromCharCode(slice[i]);
          return out;
        }
        return utf8Decode(slice);
      }
    }
    globalThis.Buffer = Buffer;
  }

  if (typeof globalThis.setTimeout === 'undefined') {
    const cancelledTimers = new Set();
    let nextTimerId = 1;
    globalThis.setTimeout = (fn, ms = 0, ...args) => {
      const id = nextTimerId++;
      void globalThis.__pm_host_sleep(Math.max(0, Number(ms) || 0)).then(() => {
        if (cancelledTimers.delete(id)) return;
        fn(...args);
      });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      cancelledTimers.add(id);
    };
  }

  if (typeof globalThis.structuredClone === 'undefined') {
    globalThis.structuredClone = (value) => {
      if (value === null || typeof value !== 'object') return value;
      return JSON.parse(JSON.stringify(value));
    };
  }

  globalThis.__pm_fetch_blocked = false;
  globalThis.__pm_current_call_id = null;

  globalThis.fetch = async function fetch(input, init = {}) {
    if (globalThis.__pm_fetch_blocked) {
      throw new TypeError('fetch is not available while converting URLs');
    }
    const url = typeof input === 'string' ? input : (input?.href ?? input?.url ?? String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers).toPlainObject();
    let body = null;
    if (init?.body !== undefined && init?.body !== null) {
      if (typeof init.body === 'string') {
        body = init.body;
      } else if (init.body instanceof URLSearchParams) {
        body = init.body.toString();
        if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
          headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
        }
      } else {
        throw new TypeError(
          'Sandboxed fetch only supports string or URLSearchParams request bodies',
        );
      }
    }
    const raw = await globalThis.__pm_host_fetch(
      JSON.stringify({
        url,
        method,
        headers,
        body,
        callId: globalThis.__pm_current_call_id,
      }),
    );
    const reply = JSON.parse(raw);
    if (!reply.ok) {
      throw new TypeError(reply.error || 'Proxied fetch failed');
    }
    return new Response(reply.bodyText, {
      status: reply.status,
      statusText: reply.statusText,
      headers: reply.headers,
      url,
      bodyBase64: reply.bodyBase64,
    });
  };

  function serializeError(error) {
    const message = error instanceof Error ? error.message : String(error);
    const out = { message: message.slice(0, 4000) };
    if (error && typeof error === 'object') {
      if (typeof error.code === 'string' && VALID_ERROR_CODES.has(error.code))
        out.code = error.code;
      if (typeof error.sourceId === 'string') out.sourceId = error.sourceId.slice(0, 200);
      if (typeof error.statusCode === 'number' && Number.isInteger(error.statusCode)) {
        out.statusCode = error.statusCode;
      }
      if (typeof error.reason === 'string') out.reason = error.reason.slice(0, 300);
      if (typeof error.detail === 'string') out.detail = error.detail.slice(0, 1000);
      if (typeof error.url === 'string') out.url = error.url.slice(0, 500);
    }
    return out;
  }

  async function dispatchMethod(source, method, args) {
    if (method === 'getCapabilities') {
      const declared = source.getCapabilities
        ? await source.getCapabilities()
        : {
            latest: true,
            search: true,
            filters: true,
            languageFilter: false,
            urlSearch: false,
            nativePagination: false,
          };
      return {
        ...declared,
        urlSearch: Boolean(declared.urlSearch && typeof source.resolveMangaUrl === 'function'),
        nativePagination:
          typeof source.fetchMangaPage === 'function' &&
          typeof source.searchMangaPage === 'function',
      };
    }
    if (method === 'fetchMangaPage' || method === 'searchMangaPage') {
      const search = method === 'searchMangaPage';
      const [value, pagination = {}, filters] = args;
      const limit = pagination.limit ?? 20;
      const native = search ? source.searchMangaPage : source.fetchMangaPage;
      if (typeof native === 'function') return native.call(source, value, pagination, filters);
      const cursor = pagination.cursor ?? 'legacy:0';
      const offset = Number(cursor.slice('legacy:'.length));
      const legacy = search ? source.searchManga : source.fetchManga;
      const rows = await legacy.call(source, value, { limit: limit + 1, offset }, filters);
      const items = rows.slice(0, limit);
      const hasMore = rows.length > limit;
      return {
        items,
        hasMore,
        ...(hasMore ? { nextCursor: `legacy:${offset + items.length}` } : {}),
      };
    }
    if (method === 'keysFromUrls') {
      const req = args[0] ?? { manga: [], chapters: [] };
      const fn = source.keyFromUrl;
      if (typeof fn !== 'function') {
        return {
          supported: false,
          manga: req.manga.map(() => null),
          chapters: req.chapters.map(() => null),
        };
      }
      globalThis.__pm_fetch_blocked = true;
      try {
        return {
          supported: true,
          manga: req.manga.map((u) => fn.call(source, u, 'manga') ?? null),
          chapters: req.chapters.map((u) => fn.call(source, u, 'chapter') ?? null),
        };
      } finally {
        globalThis.__pm_fetch_blocked = false;
      }
    }
    const fn = source[method];
    if (typeof fn !== 'function') {
      throw new Error(`Source does not implement "${method}"`);
    }
    return fn.apply(source, args);
  }

  globalThis.__pm_invoke = async function invoke(callId, method, argsJson) {
    globalThis.__pm_current_call_id = callId;
    try {
      const source = globalThis.__pm_source;
      if (!source) throw new Error('Extension bundle did not register a default export');
      const args = JSON.parse(argsJson);
      const result = await dispatchMethod(source, method, args);
      return JSON.stringify({ ok: true, result: result ?? null });
    } catch (error) {
      return JSON.stringify({ ok: false, error: serializeError(error) });
    } finally {
      globalThis.__pm_current_call_id = null;
    }
  };
})();
