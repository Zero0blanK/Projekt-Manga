import os from 'node:os';
import { app, BrowserWindow, clipboard, dialog, Menu } from 'electron';
import { createMainWindow } from './window';
import { rescueAnonymousLibrary } from './library-rescue';
import { registerIpcHandlers } from './ipc';
import { getDb } from './db/connection';
import { localStore } from './db/local-store';
import { resolveApiUrl } from '../shared/config';
import { stopServers } from './servers';
import { startManagedServers } from './managed-servers';
import { resolveServerTokenKey } from './server-secrets';
import { appendLog, captureConsole } from './log-buffer';
import { recordStartupError } from './diagnostics';
import {
  applyPendingPatchOnQuit,
  checkForUpdates,
  initUpdater,
  startPeriodicUpdateChecks,
} from './updater';
import {
  markApiFailed,
  markApiReady,
  markApiStarting,
  markLocalDataPresence,
  markSeedFailed,
  markSeedFinished,
  markSeedStarted,
} from './init-state';
import { buildAppMenu } from './app-menu';
import { initializeAppLock, isAppLocked, whenUnlocked } from './app-lock';
import { sendRendererCommand, setMainWindow } from './renderer-commands';
import { comicPathsFromArgs, onComicOpenQueued, queueComicOpen } from './local-archives';
import {
  initializeCloseToTray,
  initializeStartupBackground,
  markQuitting,
  shouldHideWindowOnClose,
  showBackgroundWindow,
} from './startup-background';

captureConsole();

// Tracker sign-in pages ask about passkeys, and Chromium then prints a Bluetooth error on a PC
// without an adapter. Its own ERROR lines go; the app's log (captureConsole) is separate.
if (!app.commandLine.hasSwitch('log-level')) app.commandLine.appendSwitch('log-level', '3');

let handlingFatalError = false;

function handleFatalMainError(stage: string, error: unknown): void {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(`[main] Fatal ${stage}:`, error);
  appendLog('main', `[main] Fatal ${stage}: ${detail}`);
  recordStartupError(stage, error);
  if (handlingFatalError) return;
  handlingFatalError = true;
  try {
    markQuitting();
    stopServers();
  } catch {
    // Best-effort cleanup before exiting.
  }
  if (app.isReady()) {
    app.exit(1);
  } else {
    process.exitCode = 1;
    app.quit();
  }
}

process.on('uncaughtException', (error) => {
  handleFatalMainError('uncaught-exception', error);
});

process.on('unhandledRejection', (reason) => {
  const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  console.error('[main] Unhandled promise rejection:', reason);
  appendLog('main', `[main] Unhandled promise rejection: ${detail}`);
  recordStartupError('unhandled-rejection', reason);
});

app.on('child-process-gone', (_event, details) => {
  if (details.reason === 'clean-exit') return;
  console.error(
    `[main] ${details.type} process gone (${details.reason}, exit code ${details.exitCode})`,
  );
});

const SEED_MAX_ATTEMPTS = 30;
const SEED_RETRY_DELAY_MS = 2000;
let revealWhenReady = false;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  for (const file of comicPathsFromArgs(process.argv)) queueComicOpen(file);
  app.on('open-file', (event, file) => {
    event.preventDefault();
    queueComicOpen(file);
  });
  onComicOpenQueued(() => {
    showBackgroundWindow();
    sendRendererCommand({ type: 'open-pending' });
  });

  app.on('second-instance', (_event, commandLine) => {
    for (const file of comicPathsFromArgs(commandLine)) queueComicOpen(file);
    if (commandLine.includes('--pm-background-start')) return;
    if (BrowserWindow.getAllWindows().length === 0) revealWhenReady = true;
    else showBackgroundWindow();
  });

  app.on('will-quit', stopServers);
  app.on('before-quit', () => {
    applyPendingPatchOnQuit();
    markQuitting();
  });

  async function reportLocalCacheFailure(error: unknown): Promise<boolean> {
    const message = (error instanceof Error ? error.message : String(error))
      .split(os.homedir())
      .join('~');
    const { response } = await dialog.showMessageBox({
      type: 'error',
      title: 'Projekt Manga',
      message: "Projekt Manga couldn't open its local data",
      detail:
        `${message}\n\nThe app can still open, but offline reading, local progress and ` +
        'downloads may not work until this is fixed. Settings › About › Review diagnostic ' +
        'report has the details.',
      buttons: ['Open anyway', 'Copy details', 'Quit'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    if (response === 1) {
      // Asynchronous since Electron 44. A failed copy must not stop the app opening.
      await clipboard
        .writeText(
          [
            `Projekt Manga ${app.getVersion()} (Electron ${process.versions.electron}, ${process.platform} ${process.arch})`,
            `Local cache failed to open: ${message}`,
          ].join('\n'),
        )
        .catch(() => undefined);
    }
    return response !== 2;
  }

  app
    .whenReady()
    .then(async () => {
      if (process.platform === 'win32') app.setAppUserModelId('com.projektmanga.desktop');
      Menu.setApplicationMenu(buildAppMenu());

      let localDbAvailable = false;
      try {
        getDb();
        localDbAvailable = true;
      } catch (error) {
        console.error('[main] Could not open the local cache:', error);
        recordStartupError('local-cache', error);
        if (!(await reportLocalCacheFailure(error))) {
          app.quit();
          return;
        }
      }

      // Keep local servers stopped while App Lock is active so localhost isn't exposed before unlock.
      initializeAppLock();
      if (isAppLocked()) {
        await new Promise<void>((resolve) => whenUnlocked(resolve));
      }

      const servers = await startManagedServers({
        isPackaged: app.isPackaged,
        appPath: app.getAppPath(),
        resourcesPath: process.resourcesPath,
        userDataDir: app.getPath('userData'),
        resolveTokenKey: resolveServerTokenKey,
        onApiStarting: markApiStarting,
        onApiReady: markApiReady,
        onApiFailed: markApiFailed,
        recordStartupError,
      });
      const apiBaseUrl = servers.kind === 'managed' ? servers.apiBaseUrl : undefined;
      if (servers.kind === 'managed') {
        void servers.ready
          .then(() => rescueAnonymousLibrary(servers.apiUrl))
          .catch(() => undefined);
      }

      registerIpcHandlers({ managedServers: servers.kind !== 'unmanaged' });

      const startHidden = await initializeStartupBackground();
      await initializeCloseToTray();
      const openWindow = (hidden = false) => {
        const win = createMainWindow({ apiBaseUrl, startHidden: hidden });
        setMainWindow(win);
        win.on('close', (event) => {
          if (shouldHideWindowOnClose()) {
            event.preventDefault();
            win.hide();
          }
        });
        return win;
      };
      openWindow(startHidden && !revealWhenReady);

      initUpdater();
      void checkForUpdates();
      startPeriodicUpdateChecks();

      if (localDbAvailable) {
        void seedWhenServerIsUp();
      } else {
        markSeedFailed();
      }

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) openWindow();
        else showBackgroundWindow();
      });
    })
    .catch((error) => {
      handleFatalMainError('startup', error);
    });

  async function seedWhenServerIsUp(): Promise<void> {
    const apiUrl = resolveApiUrl();

    try {
      markLocalDataPresence(localStore.listLibrary().length > 0);
    } catch (error) {
      console.error('[main] Local cache unavailable during seed startup:', error);
      recordStartupError('local-cache-seed', error);
      markSeedFailed();
      return;
    }
    markSeedStarted();

    for (let attempt = 1; attempt <= SEED_MAX_ATTEMPTS; attempt++) {
      try {
        const { mangaCount, historyCount } = await localStore.seedFromServer(apiUrl);
        console.log(`[main] Local DB seeded: ${mangaCount} manga, ${historyCount} history rows`);
        markSeedFinished(mangaCount);
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (attempt === SEED_MAX_ATTEMPTS) {
          console.warn(
            `[main] Local DB not seeded — ${apiUrl} did not respond after ${SEED_MAX_ATTEMPTS} attempts (${message}). ` +
              'The app works offline from its local database; start the API (npm run dev:server) and relaunch to seed it.',
          );
          markSeedFailed();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, SEED_RETRY_DELAY_MS));
      }
    }
  }

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
