// Parent-side sandbox host: forks runner.ts under --permission without --allow-net and proxies fetch.
import { fork, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  SourceErrorCode,
  Source,
  Mangas,
  MangaDetails,
  Chapters,
  MangaFilter,
  Page,
  Pagination,
  FilterValue,
  ChapterPagesResult,
  SourceCapabilities,
  SourceCataloguePage,
  SourcePageRequest,
  ContentKind,
  EpisodeStreams,
  EpisodeStreamFetchOptions,
} from '@projekt-manga/types';
import type {
  SourceCallRequest,
  ChildMessage,
  ParentMessage,
  FetchProxyRequest,
  SandboxedMethod,
  SerializedSourceError,
  UrlKeysRequest,
  UrlKeysResult,
} from './types.js';
import { SourceError } from '../sourceError.js';
import { waitForMangaDexDispatch } from './mangadexPacing.js';
import { isCloudflareChallenge, type SandboxBrowserSession } from './cookieJar.js';
import { resolveWithDoh, type ResolvedAddress } from './doh.js';
import { residentBytes } from './childMemory.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Always point to compiled .js since child_process.fork requires a runnable entry point.
const RUNNER_PATH = path.join(__dirname, 'runner.js');

const SIGKILL_GRACE_MS = 2000;

const DEFAULT_TIMEOUT_MS = 30000;

// Cap buffered proxy responses in the parent so an allowlisted host can't OOM the API process.
const MAX_PROXIED_RESPONSE_BYTES = 32 * 1024 * 1024;

// Check declared content-length first, then enforce actual streamed byte count.
async function readBodyWithCap(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`Response declares ${declared} bytes, over the ${maxBytes}-byte proxy limit`);
  }
  if (!response.body) {
    return Buffer.alloc(0);
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`Response exceeded the ${maxBytes}-byte proxy limit`);
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  return Buffer.concat(chunks);
}

const DEFAULT_MAX_OLD_SPACE_MB = 256;

export interface SandboxedSourceMetadata {
  id: string;
  name: string;
  lang: string;
  base_url: string;
  isNSFW: boolean;
  /** Absent means manga. */
  kind?: ContentKind;
}

export interface SandboxedSourceOptions {
  /** Hash-verified bundle path; child fs read allowlist is scoped to its directory. */
  bundlePath: string;
  /** Allowed outbound hostnames (exact or subdomain); empty blocks all network access. */
  allowedNetHosts: string[];
  timeoutMs?: number;
  /** Extra SSRF/URL guard run on every proxied hop before fetching. */
  validateOutboundUrl?: (url: URL) => Promise<boolean> | boolean;
  /** Custom fetch used for connection pinning to a DoH-validated IP. */
  fetchImpl?: (url: URL, init: RequestInit, pin?: PinnedAddress) => Promise<Response>;
  /** Parent-held browser cookies/UA; `Set-Cookie` is stripped before reaching the child. */
  browserSession?: SandboxBrowserSession;
  networkSettings?: () => SandboxNetworkSettings | null | undefined;
}

/** Operator-level network overrides read per request without respawning the child. */
export interface SandboxNetworkSettings {
  /** Overrides source User-Agent; browser session UA still takes precedence for its hosts. */
  userAgent?: string | null;
  /** DoH JSON endpoint; requires `validateOutboundUrl` and `fetchImpl` for IP pinning. */
  dohUrl?: string | null;
}

/** Validated address passed to `fetchImpl` to bypass system DNS and prevent rebinding. */
export type PinnedAddress = ResolvedAddress;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

function isHostAllowed(hostname: string, allowedHosts: readonly string[]): boolean {
  const lower = hostname.toLowerCase();
  return allowedHosts.some((raw) => {
    const allowed = raw.toLowerCase();
    return lower === allowed || lower.endsWith(`.${allowed}`);
  });
}

const SAFE_USER_AGENT = /^[\x20-\x7e]{1,512}$/;

function isIpLiteral(hostname: string): boolean {
  const bare =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return net.isIP(bare) !== 0;
}

const STRIPPED_RESPONSE_HEADERS = new Set(['set-cookie', 'set-cookie2']);

const CHALLENGE_SNIFF_BYTES = 16 * 1024;

// Session UA overrides source UA because Cloudflare clearance cookies are UA-bound.
async function buildHopHeaders(
  url: URL,
  sourceHeaders: Record<string, string>,
  allowedHosts: readonly string[],
  session: SandboxBrowserSession | undefined,
  customUserAgent?: string | null,
): Promise<Headers> {
  const headers = new Headers(sourceHeaders);
  if (customUserAgent && SAFE_USER_AGENT.test(customUserAgent)) {
    headers.set('user-agent', customUserAgent);
  }
  if (!session || !isHostAllowed(url.hostname, allowedHosts)) {
    return headers;
  }
  const extra = await session.headersFor(url);
  if (extra?.cookie) {
    const own = headers.get('cookie');
    headers.set('cookie', own ? `${own}; ${extra.cookie}` : extra.cookie);
  }
  if (extra?.userAgent) {
    headers.set('user-agent', extra.userAgent);
  }
  return headers;
}

function setCookiesOf(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const single = response.headers.get('set-cookie');
  return single ? [single] : [];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

// Validate IPC shape: bundle shares a realm with runner.ts and can call process.send directly.
function isChildMessage(message: unknown): message is ChildMessage {
  if (!isRecord(message) || typeof message.id !== 'number') return false;
  if (message.kind === 'fetch-abort') return true;
  if (message.kind === 'fetch') {
    return (
      typeof message.url === 'string' &&
      typeof message.method === 'string' &&
      isRecord(message.headers)
    );
  }
  if (message.kind !== 'source-call') return false;
  return (
    message.ok === true ||
    (message.ok === false && isRecord(message.error) && typeof message.error.message === 'string')
  );
}

// Keep this map type-checked against SourceErrorCode instead of importing SOURCE_ERROR_CODES
// at runtime, because the staged desktop sandbox does not ship @projekt-manga/types in node_modules.
const SOURCE_ERROR_CODE_TABLE: Record<SourceErrorCode, true> = {
  NETWORK_ERROR: true,
  TIMEOUT: true,
  NOT_FOUND: true,
  BLOCKED: true,
  CHALLENGE_REQUIRED: true,
  RATE_LIMITED: true,
  PARSE_ERROR: true,
  UPSTREAM_ERROR: true,
};
const VALID_SOURCE_ERROR_CODES: ReadonlySet<string> = new Set(Object.keys(SOURCE_ERROR_CODE_TABLE));

const clampText = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value.slice(0, max) : undefined;

// Force fallbackSourceId and clamp strings so a compromised child cannot spoof source IDs.
export function reviveCallError(payload: SerializedSourceError, fallbackSourceId: string): Error {
  const message = clampText(payload.message, 500) ?? 'Source error';
  if (!payload.code || !VALID_SOURCE_ERROR_CODES.has(payload.code)) {
    return new Error(message);
  }
  const statusCode =
    typeof payload.statusCode === 'number' &&
    Number.isInteger(payload.statusCode) &&
    payload.statusCode >= 100 &&
    payload.statusCode <= 599
      ? payload.statusCode
      : undefined;

  return new SourceError(payload.code, message, fallbackSourceId, {
    statusCode,
    reason: clampText(payload.reason, 300),
    detail: clampText(payload.detail, 1000),
    url: clampText(payload.url, 500),
  });
}

const MAX_CHILD_RESIDENT_BYTES = 1024 * 1024 * 1024;
const MEMORY_CHECK_INTERVAL_MS = 15_000;

const OUTPUT_LINE_CHARS = 2000;
const OUTPUT_LINES_PER_MINUTE = 120;

function limitedOutput(sourceId: string) {
  let windowStart = 0;
  let lines = 0;
  return (write: (...data: unknown[]) => void, chunk: Buffer) => {
    const now = Date.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      lines = 0;
    }
    lines += 1;
    if (lines > OUTPUT_LINES_PER_MINUTE) {
      if (lines === OUTPUT_LINES_PER_MINUTE + 1) {
        console.warn(`[sandbox:${sourceId}] Output suppressed for the rest of this minute`);
      }
      return;
    }
    write(`[sandbox:${sourceId}]`, chunk.toString().trimEnd().slice(0, OUTPUT_LINE_CHARS));
  };
}

// Node < 25 lacks --allow-net under --permission, leaving child network unrestricted.
function assertNodeSupportsNetworkPermission(): void {
  const major = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(major) || major < 25) {
    throw new Error(
      `Sandboxed extension execution requires Node >= 25.0.0 (running ${process.versions.node}) — ` +
        `earlier versions don't gate network access under --permission at all, so a sandboxed source ` +
        `would get real, unrestricted network access instead of the isolation this subsystem promises.`,
    );
  }
}

/** Sandboxed `Source` wrapper with `dispose()` and batched `keysFromUrls()`. */
export type SandboxedSource = Source & {
  dispose(): void;
  keysFromUrls(request: UrlKeysRequest): Promise<UrlKeysResult>;
};

/** Spawns a lazily-started, `--permission`-isolated child process for an installed source. */
export function spawnSandboxedSource(
  metadata: SandboxedSourceMetadata,
  options: SandboxedSourceOptions,
): SandboxedSource {
  let child: ChildProcess | null = null;
  const oneShotChildren = new Set<ChildProcess>();
  let nextRequestId = 0;
  const pending = new Map<number, PendingCall>();
  const inflightFetches = new Map<number, AbortController>();
  const challengedCalls = new Map<number, string>();
  let lastUnattributedChallengeAt = 0;
  let lastUnattributedChallengeUrl: string | undefined;

  // Pass a callback to proc.send() so closed-channel errors don't emit uncaught 'error'.
  function sendToChild(proc: ChildProcess, message: ParentMessage | SourceCallRequest): boolean {
    if (!proc.connected) {
      return false;
    }
    return proc.send(message, (error) => {
      if (error) {
        console.warn(`[sandbox] Dropped a message to source "${metadata.id}": ${error.message}`);
      }
    });
  }

  // Escalate SIGTERM -> SIGKILL so a wedged tight loop in the child cannot hang forever.
  function terminateProcess(dying: ChildProcess | null, reason: string): void {
    if (!dying || dying.killed) {
      return;
    }

    dying.kill('SIGTERM');
    const escalation = setTimeout(() => {
      // `dying.killed` becomes true synchronously upon kill('SIGTERM'); check actual exit state.
      if (dying.exitCode === null && dying.signalCode === null) {
        console.warn(
          `[sandbox] Source "${metadata.id}" ignored SIGTERM after ${reason}; sending SIGKILL`,
        );
        try {
          dying.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      }
    }, SIGKILL_GRACE_MS);
    escalation.unref?.();
  }

  function killChild(reason: string): void {
    const dying = child;
    child = null;

    // Nothing is left to receive these replies, so stop downloading them.
    for (const controller of inflightFetches.values()) {
      controller.abort();
    }
    inflightFetches.clear();

    terminateProcess(dying, reason);
  }

  function rejectAllPending(reason: string): void {
    for (const [id, call] of pending) {
      call.reject(new Error(reason));
      pending.delete(id);
    }
  }

  async function validateOutboundHop(
    url: URL,
    dohUrl: string | null | undefined,
    signal: AbortSignal,
  ): Promise<PinnedAddress | undefined> {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`Disallowed protocol "${url.protocol}"`);
    }
    if (!isHostAllowed(url.hostname, options.allowedNetHosts)) {
      throw new Error(`Host "${url.hostname}" is not in this source's allowlist`);
    }
    if (dohUrl && !isIpLiteral(url.hostname)) {
      const { validateOutboundUrl, fetchImpl } = options;
      if (!validateOutboundUrl || !fetchImpl) {
        throw new Error('DNS over HTTPS needs outbound URL validation and a pinning fetch');
      }
      let parsedDohUrl: URL;
      try {
        parsedDohUrl = new URL(dohUrl);
      } catch {
        throw new Error('DNS over HTTPS resolver URL is not usable');
      }
      if (!(await validateOutboundUrl(parsedDohUrl))) {
        throw new Error('DNS over HTTPS resolver URL was blocked by outbound URL validation');
      }
      const addresses = await resolveWithDoh(
        url.hostname,
        dohUrl,
        fetchImpl,
        readBodyWithCap,
        signal,
      );
      for (const { address, family } of addresses) {
        const literal = new URL(url);
        literal.hostname = family === 6 ? `[${address}]` : address;
        if (!(await validateOutboundUrl(literal))) {
          throw new Error(`Blocked by outbound URL validation: ${url.href}`);
        }
      }
      return addresses[0];
    }
    if (options.validateOutboundUrl) {
      const allowed = await options.validateOutboundUrl(url);
      if (!allowed) {
        throw new Error(`Blocked by outbound URL validation: ${url.href}`);
      }
    }
    return undefined;
  }

  const MAX_REDIRECTS = 5;
  const MAX_CONCURRENT_FETCHES = 8;
  const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

  async function handleFetchProxyRequest(
    request: FetchProxyRequest,
    proc: ChildProcess,
  ): Promise<void> {
    if (pending.size === 0) {
      sendToChild(proc, {
        kind: 'fetch',
        id: request.id,
        ok: false,
        error: 'Network access is only allowed during an active source call',
      });
      return;
    }
    if (inflightFetches.has(request.id)) {
      sendToChild(proc, {
        kind: 'fetch',
        id: request.id,
        ok: false,
        error: 'Duplicate fetch request id',
      });
      return;
    }
    if (inflightFetches.size >= MAX_CONCURRENT_FETCHES) {
      sendToChild(proc, {
        kind: 'fetch',
        id: request.id,
        ok: false,
        error: 'Too many concurrent outbound fetches',
      });
      return;
    }
    const controller = new AbortController();
    inflightFetches.set(request.id, controller);
    try {
      let url = new URL(request.url);
      let method = request.method;
      let body = request.body ?? undefined;
      const currentHeaders: Record<string, string> = { ...request.headers };
      let response: Response;
      // Read once per request so every hop of it uses the same settings.
      const network = options.networkSettings?.() ?? {};

      // Follow redirects manually so every hop is re-validated against allowlist and SSRF guard.
      for (let hops = 0; ; hops++) {
        const pin = await validateOutboundHop(url, network.dohUrl, controller.signal);
        await waitForMangaDexDispatch(url, method, controller.signal);
        controller.signal.throwIfAborted();
        const headers = await buildHopHeaders(
          url,
          currentHeaders,
          options.allowedNetHosts,
          options.browserSession,
          network.userAgent,
        );
        const init: RequestInit = {
          method,
          headers,
          body,
          redirect: 'manual',
          signal: controller.signal,
        };
        response = await (pin
          ? options.fetchImpl!(url, init, pin)
          : (options.fetchImpl ?? fetch)(url, init));

        const setCookies = setCookiesOf(response);
        if (setCookies.length > 0 && options.browserSession) {
          await options.browserSession.receiveSetCookies(url, setCookies);
        }

        const isRedirect = REDIRECT_STATUSES.has(response.status);
        const location = response.headers.get('location');
        if (!isRedirect || !location) {
          break;
        }
        // Release the redirect response body/socket immediately before following the next hop.
        void response.body?.cancel().catch(() => undefined);
        if (hops >= MAX_REDIRECTS) {
          throw new Error(`Too many redirects fetching ${request.url}`);
        }
        const nextUrl = new URL(location, url);
        if (nextUrl.origin !== url.origin) {
          for (const key of Object.keys(currentHeaders)) {
            const lower = key.toLowerCase();
            if (
              lower === 'authorization' ||
              lower === 'cookie' ||
              lower === 'proxy-authorization'
            ) {
              delete currentHeaders[key];
            }
          }
        }
        url = nextUrl;
        // 303 and non-GET/HEAD 301/302 downgrade to bodyless GET; 307/308 preserve method/body.
        if (
          response.status === 303 ||
          (method !== 'GET' &&
            method !== 'HEAD' &&
            response.status !== 307 &&
            response.status !== 308)
        ) {
          method = 'GET';
          body = undefined;
          for (const key of Object.keys(currentHeaders)) {
            const lower = key.toLowerCase();
            if (lower === 'content-length' || lower === 'content-type') {
              delete currentHeaders[key];
            }
          }
        }
      }

      const bodyBuffer = await readBodyWithCap(response, MAX_PROXIED_RESPONSE_BYTES);
      if (
        isCloudflareChallenge(
          response.status,
          response.headers,
          bodyBuffer.subarray(0, CHALLENGE_SNIFF_BYTES).toString('latin1'),
        )
      ) {
        const page = `${url.origin}${url.pathname}`;
        if (request.callId !== undefined && pending.has(request.callId)) {
          challengedCalls.set(request.callId, page);
        } else if (request.callId === undefined) {
          lastUnattributedChallengeAt = Date.now();
          lastUnattributedChallengeUrl = page;
        }
      }
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        if (STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) return;
        headers[key] = value;
      });

      const reply: ParentMessage = {
        kind: 'fetch',
        id: request.id,
        ok: true,
        status: response.status,
        statusText: response.statusText,
        headers,
        bodyBase64: bodyBuffer.toString('base64'),
      };
      sendToChild(proc, reply);
    } catch (error) {
      const reply: ParentMessage = {
        kind: 'fetch',
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
      sendToChild(proc, reply);
    } finally {
      if (inflightFetches.get(request.id) === controller) inflightFetches.delete(request.id);
    }
  }

  function ensureChild(): ChildProcess {
    if (child) {
      return child;
    }

    assertNodeSupportsNetworkPermission();

    const bundleDir = path.dirname(options.bundlePath);
    const execArgv = [
      '--permission',
      `--allow-fs-read=${bundleDir}/*`,
      `--max-old-space-size=${DEFAULT_MAX_OLD_SPACE_MB}`,
      // Omit --allow-net so all outbound requests go through the parent fetch proxy.
    ];

    const proc = fork(RUNNER_PATH, [options.bundlePath], {
      execArgv,
      // Empty env prevents leaking parent secrets (e.g. DATABASE_URL) to the child.
      env: {},
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

    const forward = limitedOutput(metadata.id);
    proc.stdout?.on('data', (chunk: Buffer) => forward(console.log, chunk));
    proc.stderr?.on('data', (chunk: Buffer) => forward(console.error, chunk));

    proc.on('message', (message: unknown) => {
      if (!isChildMessage(message)) {
        console.warn(`[sandbox] Source "${metadata.id}" sent a malformed message`);
        return;
      }
      if (message.kind === 'fetch-abort') {
        inflightFetches.get(message.id)?.abort();
        return;
      }
      if (message.kind === 'fetch') {
        handleFetchProxyRequest(message, proc).catch(() => {
          console.warn(`[sandbox] Source "${metadata.id}" fetch could not be handled`);
        });
        return;
      }
      const call = pending.get(message.id);
      if (!call) {
        return;
      }
      pending.delete(message.id);
      if (message.ok) {
        call.resolve(message.result);
      } else {
        call.reject(reviveCallError(message.error, metadata.id));
      }
    });

    // Measured from outside, since nothing inside the child can be trusted to report it.
    const memoryWatch = setInterval(() => {
      if (proc.pid === undefined) return;
      void residentBytes(proc.pid).then((bytes) => {
        if (bytes === null || bytes <= MAX_CHILD_RESIDENT_BYTES || child !== proc) return;
        console.error(`[sandbox] Source "${metadata.id}" used too much memory; stopping it`);
        rejectAllPending(`Sandboxed source "${metadata.id}" used too much memory`);
        killChild('exceeding its memory limit');
      });
    }, MEMORY_CHECK_INTERVAL_MS);
    memoryWatch.unref?.();
    proc.once('exit', () => clearInterval(memoryWatch));

    // Unhandled ChildProcess 'error' crashes the parent process.
    proc.on('error', (error) => {
      console.error(`[sandbox] Source "${metadata.id}" process error: ${error.message}`);
      rejectAllPending(`Sandboxed source "${metadata.id}" failed: ${error.message}`);
      if (child === proc) {
        child = null;
      }
    });

    proc.on('exit', (code) => {
      rejectAllPending(
        `Sandboxed source "${metadata.id}" exited unexpectedly (code ${code}) before responding`,
      );
      if (child === proc) {
        child = null;
      }
    });

    child = proc;
    return proc;
  }

  function withChallenge(error: Error, id: number, startedAt: number): Error {
    const challengedUrl =
      challengedCalls.get(id) ??
      (lastUnattributedChallengeAt >= startedAt ? lastUnattributedChallengeUrl : undefined);
    challengedCalls.delete(id);
    if (!challengedUrl) {
      return error;
    }
    if (error instanceof SourceError && error.code === 'TIMEOUT') {
      return error;
    }
    return new SourceError(
      'CHALLENGE_REQUIRED',
      `${metadata.name} is asking for a browser check (Cloudflare). Open the source in a browser to pass it, then try again.`,
      metadata.id,
      {
        statusCode: error instanceof SourceError ? error.statusCode : undefined,
        reason: 'Cloudflare challenge',
        detail: error.message,
        url: challengedUrl,
      },
    );
  }

  function call(method: SandboxedMethod, args: unknown[]): Promise<unknown> {
    const proc = ensureChild();
    const id = nextRequestId++;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const startedAt = Date.now();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        challengedCalls.delete(id);
        // Kill wedged child so subsequent calls spawn a clean process.
        killChild(`timed out after ${timeoutMs}ms`);
        reject(
          new SourceError(
            'TIMEOUT',
            `${metadata.name} took too long to respond. Try again.`,
            metadata.id,
            {
              reason: `Timed out after ${timeoutMs}ms`,
              detail: `Sandboxed source "${metadata.id}" call "${method}" timed out after ${timeoutMs}ms`,
            },
          ),
        );
      }, timeoutMs);

      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          challengedCalls.delete(id);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(withChallenge(error, id, startedAt));
        },
      });

      const request: SourceCallRequest = { kind: 'source-call', id, method, args };
      if (!sendToChild(proc, request)) {
        // The child died between ensureChild() and here; fail now instead of waiting out the timeout.
        pending.delete(id);
        clearTimeout(timer);
        reject(new Error(`Sandboxed source "${metadata.id}" is not running`));
      }
    });
  }

  // Run keysFromUrls in a dedicated one-shot child with all network access disabled so concurrent
  // normal calls are never disrupted and the child is guaranteed killed afterwards.
  async function runKeysFromUrlsOneShot(request: UrlKeysRequest): Promise<UrlKeysResult> {
    assertNodeSupportsNetworkPermission();

    const bundleDir = path.dirname(options.bundlePath);
    const execArgv = [
      '--permission',
      `--allow-fs-read=${bundleDir}/*`,
      `--max-old-space-size=${DEFAULT_MAX_OLD_SPACE_MB}`,
    ];

    const proc = fork(RUNNER_PATH, [options.bundlePath], {
      execArgv,
      env: {},
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    oneShotChildren.add(proc);

    const forward = limitedOutput(metadata.id);
    proc.stdout?.on('data', (chunk: Buffer) => forward(console.log, chunk));
    proc.stderr?.on('data', (chunk: Buffer) => forward(console.error, chunk));

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    try {
      return await new Promise<UrlKeysResult>((resolve, reject) => {
        let settled = false;
        const finishResolve = (value: UrlKeysResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        };
        const finishReject = (error: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        };

        const timer = setTimeout(() => {
          finishReject(
            new SourceError(
              'TIMEOUT',
              `${metadata.name} took too long to respond. Try again.`,
              metadata.id,
              {
                reason: `Timed out after ${timeoutMs}ms`,
                detail: `Sandboxed source "${metadata.id}" call "keysFromUrls" timed out after ${timeoutMs}ms`,
              },
            ),
          );
        }, timeoutMs);

        proc.on('message', (message: unknown) => {
          if (!isChildMessage(message)) {
            console.warn(`[sandbox] Source "${metadata.id}" sent a malformed message`);
            return;
          }
          if (message.kind === 'fetch-abort') {
            return;
          }
          if (message.kind === 'fetch') {
            sendToChild(proc, {
              kind: 'fetch',
              id: message.id,
              ok: false,
              error: 'Network access is disabled while parsing URLs',
            });
            return;
          }
          if (message.id !== 0) {
            return;
          }
          if (message.ok) {
            finishResolve(message.result as UrlKeysResult);
          } else {
            finishReject(reviveCallError(message.error, metadata.id));
          }
        });

        proc.on('error', (error) => {
          finishReject(new Error(`Sandboxed source "${metadata.id}" failed: ${error.message}`));
        });

        proc.on('exit', (code) => {
          finishReject(
            new Error(
              `Sandboxed source "${metadata.id}" exited unexpectedly (code ${code}) before responding`,
            ),
          );
        });

        const callRequest: SourceCallRequest = {
          kind: 'source-call',
          id: 0,
          method: 'keysFromUrls',
          args: [request],
        };
        if (!sendToChild(proc, callRequest)) {
          finishReject(new Error(`Sandboxed source "${metadata.id}" is not running`));
        }
      });
    } finally {
      oneShotChildren.delete(proc);
      terminateProcess(proc, 'post-keysFromUrls isolation');
    }
  }

  const common = {
    id: metadata.id,
    name: metadata.name,
    lang: metadata.lang,
    base_url: metadata.base_url,
    isNSFW: metadata.isNSFW,

    getCapabilities: () => call('getCapabilities', []) as Promise<SourceCapabilities>,
    fetchMangaPage: (
      category?: string,
      pagination?: SourcePageRequest,
      filters?: Record<string, FilterValue>,
    ) => call('fetchMangaPage', [category, pagination, filters]) as Promise<SourceCataloguePage>,
    searchMangaPage: (
      query?: string,
      pagination?: SourcePageRequest,
      filters?: Record<string, FilterValue>,
    ) => call('searchMangaPage', [query, pagination, filters]) as Promise<SourceCataloguePage>,
    resolveMangaUrl: (url: string) => call('resolveMangaUrl', [url]) as Promise<Mangas | null>,

    fetchManga: (
      category?: string,
      pagination?: Pagination,
      filters?: Record<string, FilterValue>,
    ) => call('fetchManga', [category, pagination, filters]) as Promise<Mangas[]>,

    searchManga: (query?: string, pagination?: Pagination, filters?: Record<string, FilterValue>) =>
      call('searchManga', [query, pagination, filters]) as Promise<Mangas[]>,

    fetchMangaDetails: (manga_id: string) =>
      call('fetchMangaDetails', [manga_id]) as Promise<MangaDetails>,

    fetchMangaThumbnail: (manga_id: string) =>
      call('fetchMangaThumbnail', [manga_id]) as Promise<string>,

    fetchChapters: (manga_id: string) => call('fetchChapters', [manga_id]) as Promise<Chapters[]>,

    getFilters: () => call('getFilters', []) as Promise<MangaFilter[]>,

    fetchMangaUpdates: (manga_slug: string) =>
      call('fetchMangaUpdates', [manga_slug]) as Promise<Chapters[]>,

    keysFromUrls: (request: UrlKeysRequest): Promise<UrlKeysResult> =>
      runKeysFromUrlsOneShot(request),

    dispose() {
      rejectAllPending(`Sandboxed source "${metadata.id}" was disposed`);
      killChild('disposed');
      for (const proc of oneShotChildren) {
        terminateProcess(proc, 'disposed');
      }
      oneShotChildren.clear();
    },
  };

  if (metadata.kind === 'anime') {
    return {
      ...common,
      kind: 'anime',
      fetchEpisodeStreams: (
        episode_id: string,
        manga_slug?: string,
        fetchOptions?: EpisodeStreamFetchOptions,
      ) =>
        call('fetchEpisodeStreams', [
          episode_id,
          manga_slug,
          fetchOptions,
        ]) as Promise<EpisodeStreams>,
    };
  }
  return {
    ...common,
    kind: 'manga',
    fetchChapterPages: (chapter_id: string, manga_slug?: string, pagination?: Pagination) =>
      call('fetchChapterPages', [chapter_id, manga_slug, pagination]) as Promise<
        ChapterPagesResult<Page>
      >,
  };
}
