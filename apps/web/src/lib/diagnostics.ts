'use client';

import { desktopBridge } from '@/lib/desktop-bridge';
import {
  getAnimeEngine,
  getApiBaseUrl,
  getExtensionEngine,
  getHealth,
  getRecentServerDiagnostics,
  getScraperHealth,
  getServerRuntimeDiagnostics,
  getSourceHealth,
  listInstalledExtensions,
  type AnimeEngineStatus,
  type ExtensionEngineStatus,
  type InstalledExtension,
  type RequestFailure,
  type ScraperHealth,
  type ServerDiagnosticEvent,
  type ServerRuntimeDiagnostics,
  type SourceHealth,
} from '@projekt-manga/api-client';
import {
  readClientDiagnostics,
  type ClientErrorEvent,
  type PageVisit,
} from '@/lib/client-diagnostics';

/**
 * The "Copy diagnostic report" payload: what a user can paste into a GitHub issue so a
 * bug can be triaged without access to their machine.
 *
 * ## Privacy & minimalism
 *
 * Every field below is explicitly allowlisted and focused on **application health and
 * error investigation** — not machine fingerprinting. Hardware details (CPU model/cores,
 * GPU features, displays/viewport, system RAM/disk totals, OS build/edition, locale,
 * timezone, and full browser user-agent strings) are deliberately omitted.
 *
 * Secrets (TOKEN_ENCRYPTION_KEY, DATABASE_URL credentials, session cookies, tokens, and
 * home directory usernames) are scrubbed before display.
 */

/** One supervised server child, as main/servers.ts reports it. */
export interface DesktopServerStatus {
  started: boolean;
  running: boolean;
  uptimeSeconds: number | null;
  exitCode: number | null;
  exitSignal: string | null;
  ready: boolean;
  readyError: string | null;
  usingBundledNode: boolean;
}

/** Shape the desktop main process returns over IPC. Absent in a plain browser. */
export interface DesktopDiagnostics {
  appVersion: string;
  electronVersion: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  /** Local SQLite cache schema version, and whether its last migration succeeded. */
  localDbVersion: number | null;
  localDbMigrationOk: boolean;
  localDbError?: string | null;
  /** Whether this build supervises its own API/web processes. */
  managedServers: boolean;
  packaged?: boolean;
  appUptimeSeconds?: number;
  appMemoryMb?: number | null;
  /** Legacy fields from older desktop shells; ignored when rendering to avoid machine telemetry. */
  chromeVersion?: string;
  osRelease?: string;
  osVersion?: string | null;
  locale?: string | null;
  uptimeSeconds?: { app: number; system: number };
  memory?: { systemTotalMb: number; systemFreeMb: number; appProcessesMb: number };
  cpu?: { model: string; cores: number } | null;
  processes?: Array<{ type: string; memoryMb: number; cpuPercent: number }>;
  gpu?: Record<string, string> | null;
  displays?: Array<{ width: number; height: number; scaleFactor: number; primary: boolean }>;
  storage?: {
    lowDiskSpace?: boolean | null;
    freeGb?: number | null;
    totalGb?: number | null;
    serverDbMb: number | null;
    localCacheMb: number | null;
    installedSourceBundles: number | null;
  };
  servers?: Record<'api' | 'web', DesktopServerStatus> | null;
  update?: {
    status: string;
    availableVersion: string | null;
    error: string | null;
  } | null;
  settings?: {
    closeToTray: boolean;
    hideFromCapture: boolean;
    appLock: boolean;
    signedIn: boolean;
  } | null;
  startupErrors?: Array<{ at: string; stage: string; message: string }>;
  logs: { api: string[]; web: string[]; main: string[] };
}

interface DesktopDiagnosticsBridge {
  diagnostics?: { collect: () => Promise<DesktopDiagnostics> };
}

/** Longest log line kept. A stack trace pasted in full is unreadable in an issue, and a
 * very long line is also the most likely place for an accidentally-serialised blob. */
const MAX_LOG_LINE = 600;
const MAX_LOG_LINES = 150;

/**
 * Removes the credential shapes that realistically appear in this app's logs.
 */
export function scrubText(input: string): string {
  return input
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s]*@/gi, '$1<redacted>@')
    .replace(/\b((?:set-)?cookie|authorization)(\s*[:=]\s*).*/gi, '$1$2<redacted>')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer <redacted>')
    .replace(/\bpm_session=[^\s;]+/gi, 'pm_session=<redacted>')
    .replace(
      /\b[\w.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|encryption[_-]?key|credential|session[_-]?id)[\w.-]*(\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;)"']+)/gi,
      (match, sep: string) => `${match.slice(0, match.indexOf(sep))}${sep}<redacted>`,
    )
    .replace(/\b[A-Za-z]:[\\/]Users[\\/][^\\/\s"']+/gi, '~')
    .replace(/\/(?:home|Users)\/[^/\s"']+/g, '~');
}

/** Strips userinfo from a URL, so a repository URL that happens to carry basic-auth
 * credentials cannot travel into an issue. */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
      return url.toString();
    }
    return url.toString();
  } catch {
    return raw;
  }
}

function scrubLogs(lines: string[]): string[] {
  return lines
    .slice(-MAX_LOG_LINES)
    .map((line) => scrubText(line))
    .map((line) => (line.length > MAX_LOG_LINE ? `${line.slice(0, MAX_LOG_LINE)}…` : line));
}

function codeBlock(lines: string[]): string {
  return lines.length === 0 ? '_(empty)_' : ['```', ...lines, '```'].join('\n');
}

const SETTLED_TIMEOUT_MS = 10_000;

async function settled<T>(promise: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), SETTLED_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function extensionRows(installed: InstalledExtension[] | null): string {
  if (installed === null) return '_Could not read installed extensions._';
  if (installed.length === 0) return '_None installed._';

  return table(
    ['Source', 'Version', 'Language', 'Enabled', 'Updated'],
    installed.map((e) => [e.source_key, e.version, e.lang, e.enabled ? 'yes' : 'no', e.updated_at]),
  );
}

function scraperSection(scraper: ScraperHealth | null): string {
  if (scraper === null) return '_Could not read scraper health._';
  if (scraper.available === false)
    return `- Scraper health unavailable: ${scrubText(scraper.reason ?? 'not included in this build')}`;

  const { hits, misses } = scraper.htmlCache;
  const lookups = hits + misses;
  const hitRate = lookups === 0 ? 'n/a' : `${Math.round((hits / lookups) * 100)}%`;

  return [
    `- Anti-detection enabled: ${scraper.enabled}`,
    `- Proxies: ${scraper.proxy.totalProxies} configured, ${scraper.proxy.healthyProxies} healthy, ${scraper.proxy.coolingDownProxies} cooling down`,
    `- Recent bans recorded: ${scraper.recentBans.length}`,
    `- HTML cache: ${hitRate} hit rate over ${lookups} lookups`,
  ].join('\n');
}

function serverEventsSection(events: ServerDiagnosticEvent[] | null): string[] {
  if (events === null) return ['_Could not read recent server events._'];
  if (!Array.isArray(events) || events.length === 0) return ['_(No recent server events.)_'];
  return events.slice(-40).map((entry) => {
    const raw = entry as ServerDiagnosticEvent & {
      timestamp?: string;
      category?: string;
      message?: string;
    };
    const counts =
      raw.counts && typeof raw.counts === 'object'
        ? Object.entries(raw.counts)
            .slice(0, 8)
            .map(([key, value]) => `${key}=${value}`)
            .join(' ')
        : '';
    const fields = [
      raw.at ?? raw.timestamp ?? 'unknown',
      String(raw.level ?? 'info').toUpperCase(),
      raw.area ?? raw.category ?? 'server',
      raw.event ?? raw.message ?? 'event',
    ];
    if (raw.requestId) fields.push(`request=${raw.requestId}`);
    if (raw.jobId) fields.push(`job=${raw.jobId}`);
    if (raw.code) fields.push(`code=${raw.code}`);
    if (counts) fields.push(counts);
    return scrubText(fields.join(' ')).slice(0, 300);
  });
}

const yesNo = (value: boolean | null | undefined) =>
  value === null || value === undefined ? 'unknown' : value ? 'yes' : 'no';

function duration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return 'unknown';
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

/** A table whose every cell is scrubbed, with backslashes and pipes escaped so a value cannot
 * break it. */
function table(headers: string[], rows: Array<Array<string | number | boolean | null>>): string {
  const cell = (value: string | number | boolean | null) =>
    scrubText(value === null ? '—' : String(value))
      .replace(/\\/g, '\\\\')
      .replace(/\|/g, '\\|')
      .replace(/\n/g, ' ');
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`),
  ].join('\n');
}

function read<T>(get: () => T | undefined): T | null {
  try {
    return get() ?? null;
  } catch {
    return null;
  }
}

function isLowDisk(d: DesktopDiagnostics | null): boolean {
  if (!d?.storage) return false;
  if (d.storage.lowDiskSpace === true) return true;
  return typeof d.storage.freeGb === 'number' && d.storage.freeGb < 1;
}

/** Minimal app runtime facts — no hardware fingerprints, display layout, locale, or timezone. */
function appHealthSection(d: DesktopDiagnostics | null): string[] {
  const online = read(() => (typeof navigator === 'undefined' ? undefined : navigator.onLine));
  if (d === null) {
    return ['- Running in: browser (no desktop shell)', `- Network online: ${yesNo(online)}`];
  }
  const appUptime = d.appUptimeSeconds ?? d.uptimeSeconds?.app;
  const appMemory = d.appMemoryMb ?? d.memory?.appProcessesMb;
  const shellLabel = d.electronVersion.startsWith('Tauri')
    ? d.electronVersion
    : `Electron ${d.electronVersion}`;
  const backendLabel = d.nodeVersion.startsWith('Rust') ? d.nodeVersion : `Node ${d.nodeVersion}`;
  const lines = [
    `- App version: ${d.appVersion}${d.packaged === false ? ' (development)' : ''}`,
    `- Runtime: Desktop (${shellLabel}, ${backendLabel}, ${d.platform} ${d.arch})`,
    `- Network online: ${yesNo(online)}`,
  ];
  if (appUptime !== undefined) lines.push(`- App uptime: ${duration(appUptime)}`);
  if (typeof appMemory === 'number') lines.push(`- App memory: ${appMemory} MB`);
  lines.push(
    `- Supervised servers: ${yesNo(d.managedServers)}`,
    `- Local cache schema: v${d.localDbVersion ?? 'unknown'} (migration ${d.localDbMigrationOk ? 'ok' : 'FAILED'})`,
  );
  if (d.localDbError) lines.push(`- Local cache error: ${scrubText(d.localDbError)}`);
  if (d.storage) {
    const s = d.storage;
    lines.push(
      `- App data: server DB ${s.serverDbMb ?? 'none'} MB, local cache ${s.localCacheMb ?? 'none'} MB, ${s.installedSourceBundles ?? 'unknown'} source bundles${isLowDisk(d) ? ' (LOW DISK SPACE)' : ''}`,
    );
  }
  if (d.update)
    lines.push(
      `- Updater: ${d.update.status}${d.update.availableVersion ? ` (offering ${d.update.availableVersion})` : ''}${d.update.error ? `, last error: ${scrubText(d.update.error)}` : ''}`,
    );
  if (d.settings)
    lines.push(
      `- App flags: signed in ${yesNo(d.settings.signedIn)}, app lock ${yesNo(d.settings.appLock)}, close to tray ${yesNo(d.settings.closeToTray)}`,
    );
  return lines;
}

function serverProcessSection(d: DesktopDiagnostics | null): string | null {
  if (!d?.servers) return null;
  const row = (name: string, s: DesktopServerStatus) => [
    name,
    s.running ? 'running' : s.started ? 'exited' : 'not started',
    s.ready ? 'yes' : s.readyError ? `no: ${s.readyError}` : 'not yet',
    duration(s.uptimeSeconds),
    s.exitCode ?? s.exitSignal ?? null,
    s.usingBundledNode ? 'bundled' : 'Electron',
  ];
  return table(
    ['Process', 'State', 'Port ready', 'Uptime', 'Exit', 'Node'],
    [row('API', d.servers.api), row('Web', d.servers.web)],
  );
}

function enginesSection(
  mangaEngine: ExtensionEngineStatus | null,
  animeEngine: AnimeEngineStatus | null,
): string {
  const rows: Array<Array<string | number | boolean | null>> = [];
  const logs: string[] = [];
  const promaActive = Boolean(
    animeEngine && (animeEngine.external || animeEngine.state !== 'not-installed'),
  );

  if (animeEngine) {
    const runtimeLabel =
      animeEngine.runtime === 'rust-proma-engines'
        ? 'Rust host'
        : animeEngine.runtime
          ? `Java ${animeEngine.runtime}`
          : null;
    const version = animeEngine.version
      ? `${animeEngine.version}${runtimeLabel ? ` (${runtimeLabel})` : ''}`
      : 'not installed';
    rows.push([
      'ProMa-Engines (Manga + Anime)',
      animeEngine.external ? 'external' : animeEngine.state,
      version,
      animeEngine.external ? 'external' : 'built-in',
      animeEngine.error ?? null,
    ]);
    if (
      animeEngine.state === 'error' &&
      Array.isArray(animeEngine.lastLines) &&
      animeEngine.lastLines.length > 0
    ) {
      logs.push('#### ProMa-Engines error tail', codeBlock(scrubLogs(animeEngine.lastLines)));
    }
  } else {
    rows.push(['ProMa-Engines (Manga + Anime)', 'unavailable', null, null, null]);
  }

  if (mangaEngine) {
    const version = mangaEngine.installed
      ? `${mangaEngine.installed.server} (Java ${mangaEngine.installed.runtime})`
      : promaActive
        ? 'not installed (handled by ProMa-Engines)'
        : 'not installed';
    const bypass = mangaEngine.cloudflareBypass;
    rows.push([
      'Legacy Suwayomi',
      mangaEngine.state,
      version,
      bypass?.installed ? `bypass ${bypass.running ? 'running' : 'stopped'}` : 'built-in',
      mangaEngine.error ?? bypass?.error ?? null,
    ]);
    if (
      mangaEngine.state === 'error' &&
      Array.isArray(mangaEngine.lastLines) &&
      mangaEngine.lastLines.length > 0
    ) {
      logs.push('#### Legacy Suwayomi error tail', codeBlock(scrubLogs(mangaEngine.lastLines)));
    }
  } else {
    rows.push(['Legacy Suwayomi', 'unavailable', null, null, null]);
  }

  const summary = table(['Engine', 'State', 'Version', 'Mode', 'Last error'], rows);
  return logs.length > 0 ? [summary, '', ...logs].join('\n') : summary;
}

function runtimeSection(runtime: ServerRuntimeDiagnostics | null): string[] {
  if (runtime === null)
    return ['- Runtime details: unavailable (server unreachable, or this client is not an admin)'];
  const counts =
    runtime.counts && typeof runtime.counts === 'object'
      ? Object.entries(runtime.counts)
          .map(([key, value]) => `${key} ${value ?? 'unreadable'}`)
          .join(', ')
      : 'unreadable';
  const downloads =
    runtime.downloads && typeof runtime.downloads === 'object'
      ? Object.entries(runtime.downloads)
          .map(([status, n]) => `${status.toLowerCase()} ${n}`)
          .join(', ') || 'none'
      : 'unreadable';
  const features =
    runtime.features && typeof runtime.features === 'object'
      ? Object.entries(runtime.features)
          .map(
            ([key, value]) =>
              `${key} ${typeof value === 'boolean' ? yesNo(value) : (value ?? 'no')}`,
          )
          .join(', ')
      : 'unreadable';
  const m = runtime.migrations;
  const mem = runtime.memoryMb;
  const runtimeLabel = runtime.node?.startsWith('rust-')
    ? runtime.node
    : `Node ${runtime.node ?? 'unknown'}`;
  return [
    `- Server runtime: ${runtimeLabel} (${runtime.nodeEnv ?? 'no NODE_ENV'})`,
    `- Uptime: ${duration(runtime.uptimeSeconds)}`,
    mem
      ? `- Server memory: ${mem.rss} MB RSS (heap ${mem.heapUsed}/${mem.heapTotal} MB)`
      : '- Server memory: unavailable',
    m
      ? `- Migrations: ${m.applied} applied, latest ${m.latest ?? 'none'}${m.failed ? `, ${m.failed} FAILED` : ''}`
      : '- Migrations: could not read the migrations table',
    `- Database rows: ${counts}`,
    `- Downloads: ${downloads}`,
    `- Configured features: ${features}`,
  ];
}

function sourceHealthSection(health: SourceHealth[] | null): string {
  if (health === null) return '_Could not read source health._';
  const rows = health.filter(
    (h) => h.browse?.lastErrorCode || h.update?.lastErrorCode || h.browse?.retryAfterAt,
  );
  if (rows.length === 0) return `_No source reports a recent failure (${health.length} tracked)._`;
  return table(
    ['Source', 'Browse error', 'Update error', 'Retry after'],
    rows.map((h) => [
      h.sourceId,
      h.browse?.lastErrorCode ?? null,
      h.update?.lastErrorCode ?? null,
      h.browse?.retryAfterAt ?? h.update?.retryAfterAt ?? null,
    ]),
  );
}

function requestsSection(requests: RequestFailure[]): string {
  if (requests.length === 0) return '_No failed requests since this page loaded._';
  return table(
    ['Time', 'Request', 'Status', 'From API', 'Code', 'Took', 'Request id', 'Message'],
    requests
      .slice(-40)
      .map((r) => [
        r.at.slice(11, 23),
        `${r.method} ${r.path}`,
        r.status === 0 ? r.kind : r.status,
        r.status === 0 ? null : r.fromApi ? 'yes' : 'NO',
        r.code ?? null,
        `${r.durationMs} ms`,
        r.requestId ?? null,
        r.message.slice(0, 160),
      ]),
  );
}

function clientErrorsSection(errors: ClientErrorEvent[]): string {
  if (errors.length === 0) return '_No client errors since this page loaded._';
  return codeBlock(
    scrubLogs(
      errors.flatMap((e) => [
        `${e.at.slice(11, 23)} ${e.kind.toUpperCase()} on ${e.page}: ${e.message}`,
        ...(e.stack ? e.stack.split('\n').map((frame) => `    ${frame.trim()}`) : []),
      ]),
    ),
  );
}

function pagesSection(pages: PageVisit[]): string {
  if (pages.length === 0) return '_(none recorded)_';
  return pages.map((p) => `- ${p.at.slice(11, 19)} ${scrubText(p.page)}`).join('\n');
}

const firstLine = (text: string) => scrubText(text.split('\n')[0] ?? '');

/**
 * The first thing a reader of the report sees: what looks wrong, in plain words, drawn
 * from the sections below.
 */
export function likelyProblems(input: {
  desktop: DesktopDiagnostics | null;
  reachable: boolean;
  runtime: ServerRuntimeDiagnostics | null;
  requests: RequestFailure[];
  errors: ClientErrorEvent[];
  sourceHealth: SourceHealth[] | null;
  mangaEngine?: ExtensionEngineStatus | null;
  animeEngine?: AnimeEngineStatus | null;
}): string[] {
  const { desktop, reachable, runtime, requests, errors, sourceHealth, mangaEngine, animeEngine } =
    input;
  const problems: string[] = [];
  const exitOf = (s: DesktopServerStatus) => s.exitCode ?? s.exitSignal ?? 'unknown';

  const api = desktop?.servers?.api;
  if (api?.started && !api.running)
    problems.push(`The API server exited (code ${exitOf(api)}); "Recent API log" says why.`);
  else if (api && !api.ready && api.readyError)
    problems.push(`The API server never opened its port: ${firstLine(api.readyError)}`);
  const web = desktop?.servers?.web;
  if (web?.started && !web.running)
    problems.push(`The web server exited (code ${exitOf(web)}); "Recent web log" says why.`);

  const apiLog = desktop?.logs.api.join('\n') ?? '';
  const missing = apiLog.match(/Cannot find (?:package|module) '([^']+)'/);
  if (missing)
    problems.push(`The API cannot load "${scrubText(missing[1] ?? '')}" (ERR_MODULE_NOT_FOUND).`);
  if (!reachable) {
    problems.push(
      api?.running && !api.ready && !api.readyError
        ? `The API is still starting: it has not opened its port after ${duration(api.uptimeSeconds)}. "Recent API log" shows how far it got.`
        : 'The API did not answer its health check.',
    );
  }

  if (desktop && !desktop.localDbMigrationOk)
    problems.push(
      `The local cache could not be opened${desktop.localDbError ? `: ${firstLine(desktop.localDbError)}` : '.'}`,
    );
  for (const startup of desktop?.startupErrors ?? [])
    problems.push(`Start-up step "${startup.stage}" failed: ${firstLine(startup.message)}`);
  if (runtime?.migrations?.failed)
    problems.push(`${runtime.migrations.failed} server database migration(s) did not finish.`);
  if (
    runtime?.counts &&
    typeof runtime.counts === 'object' &&
    Object.values(runtime.counts).some((n) => n === null)
  )
    problems.push('Some server tables could not be read; the database schema may be incomplete.');

  if (isLowDisk(desktop))
    problems.push('Low free disk space (< 1 GB remaining for application data).');
  if (desktop?.update?.error)
    problems.push(`The updater reported: ${firstLine(desktop.update.error)}`);

  if (mangaEngine?.state === 'error')
    problems.push(
      `The manga extension engine is in an error state${mangaEngine.error ? `: ${firstLine(mangaEngine.error)}` : '.'}`,
    );
  if (animeEngine?.state === 'error')
    problems.push(
      `The anime extension engine is in an error state${animeEngine.error ? `: ${firstLine(animeEngine.error)}` : '.'}`,
    );

  const proxied = requests.filter((r) => r.status >= 500 && !r.fromApi);
  if (proxied.length > 0)
    problems.push(
      `${proxied.length} request(s) failed with ${proxied[0]?.status} and no API response: the API was down or unreachable behind the web server.`,
    );
  const serverErrors = requests.filter((r) => r.status >= 500 && r.fromApi);
  if (serverErrors.length > 0)
    problems.push(
      `${serverErrors.length} request(s) failed inside the API (${[...new Set(serverErrors.map((r) => r.code ?? r.status))].join(', ')}); match their request ids in "Recent server events".`,
    );
  const unanswered = requests.filter((r) => r.kind === 'network' || r.kind === 'timeout');
  if (unanswered.length > 0)
    problems.push(`${unanswered.length} request(s) got no answer at all (network or timeout).`);
  const crashes = errors.filter((e) => e.kind !== 'reported');
  if (crashes.length > 0)
    problems.push(`${crashes.length} uncaught error(s) in the page; see "Client errors".`);
  const failingSources =
    sourceHealth?.filter((h) => h.browse?.lastErrorCode || h.update?.lastErrorCode) ?? [];
  if (failingSources.length > 0)
    problems.push(
      `${failingSources.length} source(s) report recent failures; see "Source health".`,
    );

  return problems;
}

/**
 * Builds the pasteable application-health report. Never throws: a diagnostic tool that
 * fails when the app is broken is useless precisely when it is needed.
 */
export async function buildDiagnosticReport(): Promise<string> {
  const bridge = desktopBridge<DesktopDiagnosticsBridge>();

  const [
    desktop,
    health,
    installed,
    scraper,
    serverEvents,
    runtime,
    sourceHealth,
    mangaEngine,
    animeEngine,
  ] = await Promise.all([
    bridge?.diagnostics ? settled(bridge.diagnostics.collect()) : Promise.resolve(null),
    settled(getHealth()),
    settled(listInstalledExtensions()),
    settled(getScraperHealth()),
    settled(getRecentServerDiagnostics()),
    settled(getServerRuntimeDiagnostics()),
    settled(getSourceHealth()),
    settled(getExtensionEngine()),
    settled(getAnimeEngine()),
  ]);
  // Read after the calls above, so a failure among them is listed too.
  const client = readClientDiagnostics();
  const problems = likelyProblems({
    desktop,
    reachable: health !== null,
    runtime,
    requests: client.requests,
    errors: client.errors,
    sourceHealth,
    mangaEngine,
    animeEngine,
  });
  const page = read(() => (typeof location === 'undefined' ? undefined : location.pathname));

  const sections = [
    '## Projekt Manga diagnostic report',
    '',
    `Generated: ${new Date().toISOString()}`,
    `Page: ${scrubText(page ?? 'unknown')} (open ${duration(client.pageAgeSeconds)})`,
    '',
    '### Likely problems',
    problems.length === 0 ? '_Nothing stands out._' : problems.map((p) => `- ${p}`).join('\n'),
    '',
    '### Application health',
    appHealthSection(desktop).join('\n'),
  ];

  const servers = serverProcessSection(desktop);
  if (servers) sections.push('', '### Supervised servers', servers);
  if (desktop?.startupErrors?.length)
    sections.push(
      '',
      '### Start-up errors',
      codeBlock(scrubLogs(desktop.startupErrors.map((e) => `${e.at} [${e.stage}] ${e.message}`))),
    );

  sections.push(
    '',
    '### Server',
    `- API base URL: ${redactUrl(getApiBaseUrl())}`,
    `- Reachable: ${health ? 'yes' : 'no'}`,
    ...runtimeSection(runtime),
    '',
    '### Extension engines',
    enginesSection(mangaEngine, animeEngine),
    '',
    '### Failed requests (this page)',
    requestsSection(client.requests),
    '',
    '### Client errors (this page)',
    clientErrorsSection(client.errors),
    '',
    '### Pages visited',
    pagesSection(client.pages),
    '',
    '### Installed sources',
    extensionRows(installed),
    '',
    '### Source health',
    sourceHealthSection(sourceHealth),
    '',
    '### Scraper health',
    scraperSection(scraper),
    '',
    '### Recent server events',
    codeBlock(serverEventsSection(serverEvents)),
  );

  if (desktop) {
    sections.push(
      '',
      '### Recent API log',
      codeBlock(scrubLogs(desktop.logs.api)),
      '',
      '### Recent web log',
      codeBlock(scrubLogs(desktop.logs.web)),
    );
    if (desktop.logs.main.length > 0) {
      sections.push('', '### Recent shell log', codeBlock(scrubLogs(desktop.logs.main)));
    }
  }

  return sections.join('\n');
}
