import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { StoredCookie } from '@projekt-manga/extensions/sandbox';

/**
 * The app's own Cloudflare bypass, offered to the engine in FlareSolverr's place when
 * FlareSolverr isn't installed (or didn't start).
 *
 * Suwayomi asks a FlareSolverr for a site's clearance whenever Cloudflare stops one of its
 * requests. This answers in FlareSolverr's format with the cookies and User-Agent the
 * desktop app's browser check saved for that site (sourceBrowserSession.service.ts), and
 * Suwayomi retries with them. With nothing saved it says no, the source fails as needing a
 * browser check, and the app opens that check as it does for its own sources.
 *
 * It listens on 127.0.0.1 only, under a random path made for each start, so only the
 * engine this server started can use it.
 */

/** A site's saved clearance: what the browser check earned, and the browser it used. */
export interface SiteClearance {
  cookies: StoredCookie[];
  userAgent: string;
}

type Lookup = (url: string) => Promise<SiteClearance | null>;

let lookup: Lookup = async () => null;

/** Where saved clearances come from (engine/index.ts). */
export function setClearanceLookup(next: Lookup): void {
  lookup = next;
}

/** When the engine last asked about each site, by host. */
const asked = new Map<string, number>();
const ASKED_WINDOW_MS = 3 * 60_000;
const MAX_ASKED_ENTRIES = 500;
const MAX_BODY_BYTES = 1024 * 1024;

function recordAskedHost(host: string): void {
  const now = Date.now();
  if (asked.size >= MAX_ASKED_ENTRIES) {
    for (const [k, at] of asked) {
      if (now - at >= ASKED_WINDOW_MS) asked.delete(k);
    }
    while (asked.size >= MAX_ASKED_ENTRIES) {
      const oldest = asked.keys().next().value;
      if (oldest === undefined) break;
      asked.delete(oldest);
    }
  }
  asked.set(host, now);
}

/**
 * Whether the engine asked for this site's clearance in the last few minutes: then a
 * request to it that failed was stopped by Cloudflare, and the browser check is the way on.
 */
export function engineAskedForClearance(siteUrl: string | null | undefined): boolean {
  let host: string;
  try {
    host = new URL(siteUrl ?? '').hostname;
  } catch {
    return false;
  }
  const bare = (name: string) => name.replace(/^www\./, '');
  for (const [asking, at] of asked) {
    if (Date.now() - at < ASKED_WINDOW_MS && bare(asking) === bare(host)) return true;
  }
  return false;
}

/** Test seam: forgets which sites the engine asked about. */
export function forgetClearanceRequestsForTests(): void {
  asked.clear();
}

/** The answer FlareSolverr gives, with the fields Suwayomi requires. */
function solution(url: string, clearance: SiteClearance) {
  const now = Date.now();
  return {
    status: 'ok',
    message: 'Challenge solved!',
    startTimestamp: now,
    endTimestamp: now,
    version: 'projekt-manga',
    solution: {
      url,
      status: 200,
      userAgent: clearance.userAgent,
      cookies: clearance.cookies.map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        // Suwayomi reads a domain without a leading dot as host-only, as FlareSolverr's are.
        domain: cookie.hostOnly ? cookie.domain : `.${cookie.domain}`,
        path: cookie.path,
        expires: cookie.expires ?? -1,
        httpOnly: cookie.httpOnly,
        secure: cookie.secure,
      })),
    },
  };
}

function send(response: http.ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

export class ClearanceServer {
  private server: http.Server | null = null;

  /** Starts it; its address, for the engine's `flareSolverrUrl`. */
  async start(): Promise<string> {
    await this.stop();
    const token = randomBytes(24).toString('base64url');
    const server = http.createServer((request, response) => {
      if (request.method !== 'POST' || request.url !== `/${token}/v1`) {
        send(response, 404, { status: 'error', message: 'Not found' });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      request.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) request.destroy();
        else chunks.push(chunk);
      });
      request.on('end', () => {
        void (async () => {
          let url: string;
          try {
            url = String(
              (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { url?: unknown }).url,
            );
            recordAskedHost(new URL(url).hostname);
          } catch {
            send(response, 400, { status: 'error', message: 'Not a FlareSolverr request' });
            return;
          }
          const clearance = await lookup(url).catch(() => null);
          if (!clearance) {
            send(response, 500, {
              status: 'error',
              message: 'No browser check has been passed for this site yet',
            });
            return;
          }
          send(response, 200, solution(url, clearance));
        })();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this.server = server;
    const { port } = server.address() as { port: number };
    return `http://127.0.0.1:${port}/${token}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** For process exit, when nothing can be awaited. */
  stopNow(): void {
    this.server?.closeAllConnections();
    this.server?.close();
    this.server = null;
  }
}
