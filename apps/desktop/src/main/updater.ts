import path from 'node:path';
import { app, BrowserWindow, Notification } from 'electron';
import { autoUpdater } from 'electron-updater';
import { appendLog } from './log-buffer';
import { getUpdatePreferences, setSkippedVersion } from './update-preferences';
import {
  activateStagedPatch,
  downloadAndStagePatch,
  fetchPatchManifest,
  readActivePatch,
  readRuntimeManifest,
  type ActivePatchRecord,
  type PatchManifest,
  type RuntimeManifest,
} from './app-patch';
import { stopServers } from './servers';
import { markQuitting, showBackgroundWindow } from './startup-background';

export type UpdateStatus =
  | 'unsupported'
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'up-to-date'
  | 'error';

export interface UpdateState {
  supported: boolean;
  status: UpdateStatus;
  currentVersion: string;
  availableVersion: string | null;
  downloadPercent: number | null;
  error: string | null;
  /** Plain-text fallback when `changelog` could not be fetched. */
  releaseNotes: string | null;
  changelog: ChangelogEntry | null;
  changelogPending: boolean;
  /** True when the launch prompt should be shown (not skipped or dismissed). */
  prompt: boolean;
  updateMode: 'patch' | 'full';
  downloadBytes: number | null;
}

let state: UpdateState = {
  supported: false,
  status: 'unsupported',
  currentVersion: app.getVersion(),
  availableVersion: null,
  downloadPercent: null,
  error: null,
  releaseNotes: null,
  changelog: null,
  changelogPending: false,
  prompt: false,
  updateMode: 'full',
  downloadBytes: null,
};

export type ChangelogChangeType = 'added' | 'changed' | 'fixed' | 'removed';

export interface ChangelogEntry {
  version: string;
  date: string;
  summary: string | null;
  upgrade: string | null;
  changes: { type: ChangelogChangeType; text: string }[];
}

const CHANGELOG_URL =
  'https://raw.githubusercontent.com/Zero0blanK/Projekt-Manga/v{version}/apps/web/src/data/changelog.json';
const CHANGELOG_TIMEOUT_MS = 10_000;
const CHANGELOG_MAX_BYTES = 512 * 1024;
const CHANGE_TYPES: readonly string[] = ['added', 'changed', 'fixed', 'removed'];
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function boundedText(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

/** Validates and extracts a single release entry from a fetched changelog.json payload. */
export function parseChangelogEntry(json: unknown, version: string): ChangelogEntry | null {
  const releases = (json as { releases?: unknown } | null)?.releases;
  if (!Array.isArray(releases)) return null;
  const raw = releases.find(
    (entry): entry is Record<string, unknown> =>
      typeof entry === 'object' &&
      entry !== null &&
      (entry as { version?: unknown }).version === version,
  );
  if (!raw || !Array.isArray(raw.changes)) return null;
  const changes = raw.changes
    .filter(
      (change): change is { type: ChangelogChangeType; text: string } =>
        typeof change === 'object' &&
        change !== null &&
        CHANGE_TYPES.includes((change as { type?: unknown }).type as string) &&
        typeof (change as { text?: unknown }).text === 'string',
    )
    .slice(0, 200)
    .map((change) => ({ type: change.type, text: change.text.trim().slice(0, 500) }))
    .filter((change) => change.text);
  if (!changes.length) return null;
  return {
    version,
    date: boundedText(raw.date, 32) ?? '',
    summary: boundedText(raw.summary, 1000),
    upgrade: boundedText(raw.upgrade, 2000),
    changes,
  };
}

async function fetchChangelog(version: string): Promise<ChangelogEntry | null> {
  if (!VERSION_PATTERN.test(version)) return null;
  try {
    const response = await fetch(CHANGELOG_URL.replace('{version}', version), {
      signal: AbortSignal.timeout(CHANGELOG_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    if (text.length > CHANGELOG_MAX_BYTES) throw new Error('changelog too large');
    const entry = parseChangelogEntry(JSON.parse(text), version);
    if (!entry) throw new Error(`no entry for ${version}`);
    return entry;
  } catch (error) {
    log(
      `changelog for ${version} unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

function loadChangelog(version: string): void {
  if (state.changelog?.version === version) return;
  patch({ changelog: null, changelogPending: true });
  void fetchChangelog(version).then((changelog) => {
    if (state.availableVersion === version) patch({ changelog, changelogPending: false });
  });
}

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

let dismissedVersion: string | null = null;
let installWhenDownloaded = false;
let baseRuntimeManifest: RuntimeManifest | null = null;
let updaterResourcesPath: string = process.resourcesPath ?? '';
let pendingPatchManifest: PatchManifest | null = null;
let pendingPatchCheck: Promise<void> | null = null;
let stagedPatchRecord: ActivePatchRecord | null = null;
let notifiedDesktopVersion: string | null = null;

function formatCompactSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

function isAnyWindowFocused(): boolean {
  if (typeof BrowserWindow?.getAllWindows !== 'function') return false;
  return BrowserWindow.getAllWindows().some(
    (win) => !win.isDestroyed() && win.isVisible() && win.isFocused(),
  );
}

function notifyDesktopUpdate(version: string, downloadBytes: number | null): void {
  if (!shouldPrompt(version) || notifiedDesktopVersion === version) return;
  if (isAnyWindowFocused()) return;
  if (typeof Notification !== 'function' || !Notification.isSupported?.()) return;
  notifiedDesktopVersion = version;
  const body =
    typeof downloadBytes === 'number' && downloadBytes > 0
      ? `${formatCompactSize(downloadBytes)} quick update available. Click to view what's new.`
      : "A new version is available. Click to view what's new.";
  try {
    const notification = new Notification({
      title: `Projekt Manga ${version} is available`,
      body,
    });
    notification.on?.('click', () => showBackgroundWindow());
    notification.show();
    log(`desktop notification shown for ${version}`);
  } catch (error) {
    log(`desktop notification failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function loadPatchOffer(version: string, runtime: RuntimeManifest): void {
  pendingPatchManifest = null;
  pendingPatchCheck = fetchPatchManifest(version, runtime)
    .then((manifest) => {
      if (
        state.availableVersion !== version ||
        (state.status !== 'available' && state.status !== 'checking')
      ) {
        return;
      }
      if (manifest) {
        pendingPatchManifest = manifest;
        patch({ updateMode: 'patch', downloadBytes: manifest.size });
        log(
          `incremental patch available for ${version} (${Math.round(manifest.size / 1024)} KB, runtime matched)`,
        );
      }
      notifyDesktopUpdate(version, manifest?.size ?? null);
    })
    .catch(() => {
      if (state.availableVersion === version && state.status === 'available') {
        notifyDesktopUpdate(version, null);
      }
    });
}

/** Strips HTML from GitHub release notes into plain text. */
export function releaseNotesToText(notes: unknown): string | null {
  const html = Array.isArray(notes)
    ? notes
        .map((entry) =>
          typeof entry === 'object' && entry !== null && 'note' in entry
            ? String((entry as { note: unknown }).note ?? '')
            : '',
        )
        .join('\n\n')
    : typeof notes === 'string'
      ? notes
      : '';
  const text = html
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '\n• ')
    .replace(/<\s*\/(p|div|h[1-6]|ul|ol)\s*>/gi, '\n')
    .replace(/<\s*(p|h[1-6])(\s[^>]*)?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text || null;
}

function shouldPrompt(version: string): boolean {
  return dismissedVersion !== version && getUpdatePreferences().skippedVersion !== version;
}

function log(message: string): void {
  appendLog('main', `[updater] ${message}`);
}

function patch(next: Partial<UpdateState>): void {
  state = { ...state, ...next };
}

function isMissingFeed(raw: string): boolean {
  return /app-update\.yml/i.test(raw);
}

/** Extracts the error message before electron-updater's appended XML release feed. */
export function updaterErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const xml = raw.indexOf('\nXML:\n');
  return (xml === -1 ? raw : raw.slice(0, xml)).slice(0, 4000);
}

/** Formats an updater error into a concise user-facing message with local paths redacted. */
export function describeError(error: unknown): string {
  const raw = updaterErrorText(error);
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|net::ERR_|getaddrinfo/i.test(raw)) {
    return 'Could not reach GitHub to check for updates.';
  }
  const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
  const status =
    typeof statusCode === 'number' ? statusCode : Number(/HttpError: (\d{3})\b/.exec(raw)?.[1]);
  if (status >= 500 && status <= 599) {
    return `GitHub isn't responding right now (HTTP ${status}). Try again later.`;
  }
  if (status === 429 || /rate limit/i.test(raw)) {
    return 'GitHub rate-limited the update check. Try again later.';
  }
  if (status === 404 || /No published versions|Cannot find latest\.yml/i.test(raw)) {
    return 'No published releases to update to yet.';
  }
  return raw
    .split('\n')[0]
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>')
    .replace(/\/(?:home|Users)\/[^\s'"]+/g, '<path>')
    .slice(0, 200);
}

function recordFailure(error: unknown, context: string): void {
  const raw = updaterErrorText(error);
  if (isMissingFeed(raw)) {
    patch({ supported: false, status: 'unsupported', downloadPercent: null, error: null });
    log('this build has no update feed (app-update.yml absent) — self-update is unavailable');
    return;
  }
  installWhenDownloaded = false;
  patch({
    status: state.availableVersion ? 'available' : 'error',
    downloadPercent: null,
    error: describeError(error),
  });
  log(`${context}: ${raw}`);
}

/** Configures autoUpdater listeners once from `whenReady` without starting a check. */
export function initUpdater(options: { resourcesPath?: string } = {}): void {
  updaterResourcesPath = options.resourcesPath ?? process.resourcesPath ?? '';
  baseRuntimeManifest = updaterResourcesPath ? readRuntimeManifest(updaterResourcesPath) : null;
  pendingPatchManifest = null;
  pendingPatchCheck = null;
  stagedPatchRecord = null;
  notifiedDesktopVersion = null;

  if (!app.isPackaged) {
    patch({ supported: false, status: 'unsupported' });
    return;
  }

  const activePatch = readActivePatch(app.getPath('userData'), baseRuntimeManifest);
  patch({
    supported: true,
    status: 'idle',
    currentVersion: activePatch?.version ?? app.getVersion(),
    updateMode: 'full',
    downloadBytes: null,
  });

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  // Keep updates in the running install directory rather than the registry-recorded default.
  if (process.platform === 'win32') {
    (autoUpdater as { installDirectory?: string }).installDirectory = path.dirname(
      process.execPath,
    );
  }

  autoUpdater.logger = {
    info: (m: unknown) => log(`info: ${String(m)}`),
    warn: (m: unknown) => log(`warn: ${String(m)}`),
    error: (m: unknown) => log(`error: ${updaterErrorText(m)}`),
    debug: () => {},
  };

  autoUpdater.on('checking-for-update', () => {
    patch({ status: 'checking', error: null });
    log('checking for updates');
  });

  autoUpdater.on('update-available', (info) => {
    // Base EXE version trails an active patch; suppress re-offering the same version.
    if (info.version === state.currentVersion) {
      pendingPatchManifest = null;
      stagedPatchRecord = null;
      patch({
        status: 'up-to-date',
        availableVersion: null,
        downloadPercent: null,
        updateMode: 'full',
        downloadBytes: null,
        prompt: false,
      });
      log(`already running patched version ${info.version}`);
      return;
    }

    pendingPatchManifest = null;
    stagedPatchRecord = null;
    patch({
      status: 'available',
      availableVersion: info.version,
      downloadPercent: null,
      releaseNotes: releaseNotesToText(info.releaseNotes),
      prompt: shouldPrompt(info.version),
      updateMode: 'full',
      downloadBytes: null,
    });
    loadChangelog(info.version);
    if (baseRuntimeManifest) {
      loadPatchOffer(info.version, baseRuntimeManifest);
    } else {
      notifyDesktopUpdate(info.version, null);
    }
    log(`update available: ${info.version}`);
  });

  autoUpdater.on('update-not-available', () => {
    pendingPatchManifest = null;
    patch({
      status: 'up-to-date',
      availableVersion: null,
      downloadPercent: null,
      updateMode: 'full',
      downloadBytes: null,
    });
    log('already up to date');
  });

  autoUpdater.on('download-progress', (progress) => {
    patch({ status: 'downloading', downloadPercent: Math.round(progress.percent) });
  });

  autoUpdater.on('update-downloaded', (info) => {
    patch({
      status: 'downloaded',
      availableVersion: info.version,
      downloadPercent: 100,
      releaseNotes: releaseNotesToText(info.releaseNotes) ?? state.releaseNotes,
    });
    log(`update downloaded: ${info.version}`);
    if (installWhenDownloaded) readyToInstall();
  });

  autoUpdater.on('error', (error) => recordFailure(error, 'failed'));
}

/** Checks for updates without rejecting; errors are recorded in state. */
export async function checkForUpdates(): Promise<UpdateState> {
  if (!state.supported) return state;
  if (state.status === 'downloading' || state.status === 'downloaded') return state;
  try {
    await autoUpdater.checkForUpdates();
  } catch (error) {
    recordFailure(error, 'check threw');
  }
  return state;
}

export function startPeriodicUpdateChecks(): void {
  if (!state.supported) return;
  setInterval(() => {
    if (!state.prompt) void checkForUpdates();
  }, CHECK_INTERVAL_MS).unref();
}

export async function downloadUpdate(): Promise<UpdateState> {
  if (!state.supported || state.status !== 'available') return state;
  if (pendingPatchCheck) {
    await pendingPatchCheck;
  }
  if (
    pendingPatchManifest &&
    pendingPatchManifest.version === state.availableVersion &&
    baseRuntimeManifest
  ) {
    const manifest = pendingPatchManifest;
    try {
      patch({ status: 'downloading', downloadPercent: 0, error: null });
      const record = await downloadAndStagePatch({
        manifest,
        resourcesPath: updaterResourcesPath,
        userDataDir: app.getPath('userData'),
        baseVersion: baseRuntimeManifest.version,
        onProgress: (percent) => patch({ status: 'downloading', downloadPercent: percent }),
      });
      stagedPatchRecord = record;
      patch({ status: 'downloaded', downloadPercent: 100 });
      log(`incremental patch downloaded: ${record.version}`);
      if (installWhenDownloaded) readyToInstall();
    } catch (error) {
      stagedPatchRecord = null;
      recordFailure(error, 'patch download threw');
    }
    return state;
  }

  try {
    patch({ status: 'downloading', downloadPercent: 0, error: null });
    await autoUpdater.downloadUpdate();
  } catch (error) {
    recordFailure(error, 'download threw');
  }
  return state;
}

/** Quits and applies the downloaded update (killing supervised servers first so Windows exe files are unlocked). */
export function installNow(): void {
  if (!state.supported || state.status !== 'downloaded') return;
  if (stagedPatchRecord) {
    const record = stagedPatchRecord;
    stagedPatchRecord = null;
    installWhenDownloaded = false;
    activateStagedPatch(app.getPath('userData'), record);
    log(`restarting to apply incremental update ${record.version}`);
    markQuitting();
    stopServers();
    app.relaunch();
    app.quit();
    return;
  }
  log('restarting to install');
  markQuitting();
  stopServers();
  autoUpdater.quitAndInstall(true, true);
}

/** Activates a downloaded incremental patch when the app quits. */
export function applyPendingPatchOnQuit(): void {
  if (!installWhenDownloaded || !stagedPatchRecord) return;
  const record = stagedPatchRecord;
  stagedPatchRecord = null;
  activateStagedPatch(app.getPath('userData'), record);
  log(`activated incremental update ${record.version} on quit`);
}

function readyToInstall(): void {
  if (stagedPatchRecord) {
    log('incremental update ready: applies on restart, or when the app quits');
    return;
  }
  autoUpdater.autoInstallOnAppQuit = true;
  log('update ready: installs on restart, or when the app quits');
}

/** Downloads the available update and arms it to install on restart or quit. */
export async function updateNow(): Promise<UpdateState> {
  if (!state.supported) return state;
  installWhenDownloaded = true;
  if (state.status === 'downloaded') {
    readyToInstall();
    return state;
  }
  log('update now requested');
  if (state.status === 'available') return downloadUpdate();
  return state;
}

export function dismissUpdatePrompt(choice: 'later' | 'skip'): UpdateState {
  dismissedVersion = state.availableVersion;
  installWhenDownloaded = false;
  if (choice === 'skip' && state.availableVersion) {
    setSkippedVersion(state.availableVersion);
  }
  patch({ prompt: false });
  log(`launch prompt dismissed (${choice}) for ${state.availableVersion ?? 'unknown version'}`);
  return state;
}

export function getUpdateState(): UpdateState {
  return state;
}
