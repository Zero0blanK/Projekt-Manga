// Must be imported first to load and validate .env before other modules evaluate.
import './configs/bootstrap.js';
import { loadEnv } from './configs/env.js';
import app from './app.js';
import { disposeAllSandboxedSources } from './services/sandboxedSourceRegistry.service.js';
import { closeAllLibraryEventStreams } from './routes/libraryEvents.route.js';
import { closeAllDownloadEventClients } from './routes/download-events.route.js';
import trackerService from './services/tracker.service.js';
import downloadWorker from './workers/download.worker.js';
import extensionRepositoryService from './services/extensionRepository.service.js';
import cacheService from './services/cache.service.js';
import { backfillLibraryCovers } from './workers/thumbnailSync.js';

const COVER_BACKFILL_DELAY_MS = 60_000;
import { applySqlitePragmas } from './configs/prisma.config.js';
import prisma from './configs/prisma.config.js';
import { migrateWithBackup } from './configs/migrate.js';
import { resolveDatabaseConfig } from './configs/env.js';
import { recoverRestoreJobs } from './services/restore.service.js';
import { startBackupScheduler, stopBackupScheduler } from './services/backup.service.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bootBuiltInEngine,
  checkEngineUpdates,
  killBuiltInEngineNow,
  shutdownBuiltInEngine,
} from './services/suwayomi/engine/index.js';
import {
  bootAnimeEngine,
  checkAnimeEngineUpdates,
  killAnimeEngineNow,
  stopAnimeEngine,
} from './services/animeEngine/managed.js';
import { stopOrphanedLlama } from './services/llamaRuntime.service.js';

const env = loadEnv();

const processStartedAt = Date.now() - Math.round(process.uptime() * 1000);

const EXTENSION_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const EXTENSION_UPDATE_INITIAL_DELAY_MS = 30_000;

function startExtensionUpdateChecks(): void {
  const run = async () => {
    try {
      const { checked, updated, failed } = await extensionRepositoryService.checkForUpdates();
      if (updated.length > 0) {
        console.log(`[Extensions] Updated ${updated.length} of ${checked}: ${updated.join(', ')}`);
      }
      for (const failure of failed) {
        console.warn(`[Extensions] Update check failed for ${failure.source_key}:`, failure.reason);
      }
    } catch (error) {
      console.warn('[Extensions] Update check could not run:', error);
    }
  };

  // unref() so background timers don't keep the process alive on shutdown.
  setTimeout(() => void run(), EXTENSION_UPDATE_INITIAL_DELAY_MS).unref();
  setInterval(() => void run(), EXTENSION_UPDATE_INTERVAL_MS).unref();
}

const ENGINE_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const ENGINE_UPDATE_INITIAL_DELAY_MS = 45_000;

function startEngineUpdateChecks(): void {
  const run = async () => {
    const [mangaResult, animeResult] = await Promise.allSettled([
      checkEngineUpdates(),
      checkAnimeEngineUpdates(),
    ]);
    if (mangaResult.status === 'fulfilled' && mangaResult.value) {
      console.log(`[Engine] Manga engine update available: ${mangaResult.value.server}`);
    } else if (mangaResult.status === 'rejected') {
      console.warn('[Engine] Manga engine update check failed:', mangaResult.reason);
    }
    if (animeResult.status === 'fulfilled' && animeResult.value) {
      console.log(`[anime-engine] Update available: ${animeResult.value.version}`);
    } else if (animeResult.status === 'rejected') {
      console.warn('[anime-engine] Update check failed:', animeResult.reason);
    }
  };

  setTimeout(() => void run(), ENGINE_UPDATE_INITIAL_DELAY_MS).unref();
  setInterval(() => void run(), ENGINE_UPDATE_INTERVAL_MS).unref();
}

async function runStartupMigrations(): Promise<void> {
  if (process.env.PROJEKT_MANGA_AUTO_MIGRATE === '0') return;

  const file = path.resolve(resolveDatabaseConfig(env).file);
  const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  if (!fs.existsSync(path.join(serverRoot, 'prisma', 'migrations'))) {
    console.error(
      `[server] No Prisma migrations were found under ${serverRoot}. The server package is incomplete; reinstall or rebuild it.`,
    );
    process.exit(1);
  }
  const result = await migrateWithBackup(file, serverRoot, process.env.npm_package_version);

  if (!result.ok) {
    console.error('[server] Schema migration failed:', result.error);
    if (result.backupPath) {
      if (result.recovery?.status === 'restored') {
        console.error(`[server] Your database was restored from ${result.backupPath}.`);
      } else if (result.recovery?.status === 'failed') {
        console.error(
          `[server] Automatic database recovery failed: ${result.recovery.error}. Your pre-migration backup is available at ${result.backupPath}.`,
        );
      } else {
        console.error(
          `[server] The database was not restored because the migration did not modify it. A pre-migration backup is available at ${result.backupPath}.`,
        );
      }
    } else if (result.backupError) {
      console.error(`[server] A pre-migration backup could not be created: ${result.backupError}`);
      if (result.partialBackupPath) {
        console.error(
          `[server] An incomplete backup artifact may remain at ${result.partialBackupPath}.`,
        );
      }
    }
    if (result.failedPath) {
      console.error(`[server] The failed database was kept at ${result.failedPath}.`);
    }
    console.error(
      '[server] Not starting against a half-migrated database. Copy a diagnostic report from Settings → About and include it in a bug report.',
    );
    process.exit(1);
  }
}

async function main() {
  const timings: string[] = [`modules ${Date.now() - processStartedAt}ms`];
  const timed = async (label: string, step: () => Promise<unknown>) => {
    const started = Date.now();
    await step();
    timings.push(`${label} ${Date.now() - started}ms`);
  };

  await timed('migrations', runStartupMigrations);

  // Apply WAL and busy_timeout pragmas before workers start writing.
  await timed('pragmas', applySqlitePragmas);

  // Recover interrupted IN_PROGRESS jobs before accepting requests.
  await timed('download recovery', () => downloadWorker.recoverInterruptedDownloads());
  await timed('restore recovery', recoverRestoreJobs);
  // A translation model left running by a crash of this server holds GPU memory.
  void stopOrphanedLlama().catch(() => undefined);
  void cacheService.pruneOrphanedThumbnails().catch((error) => {
    console.error('Failed to prune orphaned thumbnails', error);
  });
  if (process.env.NODE_ENV !== 'test') {
    setTimeout(() => {
      void backfillLibraryCovers()
        .then((count) => {
          if (count > 0) console.log(`[covers] Storing ${count} library covers in the background`);
        })
        .catch((error) => console.warn('[covers] Could not look for missing covers', error));
    }, COVER_BACKFILL_DELAY_MS).unref();
  }

  trackerService.initializeTrackerPolling();
  startExtensionUpdateChecks();
  startBackupScheduler();
  bootBuiltInEngine();
  bootAnimeEngine();
  if (process.env.NODE_ENV !== 'test') {
    startEngineUpdateChecks();
  }

  // Omit host when SERVER_HOST is unset so listen(port) binds both IPv4 and IPv6.
  const onListening = () => {
    const shown = env.SERVER_HOST ?? 'localhost';
    console.log(`Server running in ${env.NODE_ENV} mode on http://${shown}:${env.SERVER_PORT}`);
    console.log(
      `[server] Ready ${Date.now() - processStartedAt}ms after launch (${timings.join(', ')})`,
    );
  };

  httpServer = env.SERVER_HOST
    ? app.listen(env.SERVER_PORT, env.SERVER_HOST, onListening)
    : app.listen(env.SERVER_PORT, onListening);
}

let httpServer: import('node:http').Server | null = null;
let shuttingDown = false;

const SHUTDOWN_GRACE_MS = 10_000;

function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] Received ${signal}, shutting down`);

  const forceExit = setTimeout(() => {
    console.warn(
      `[server] Connections did not close within ${SHUTDOWN_GRACE_MS}ms, exiting anyway`,
    );
    disposeAllSandboxedSources();
    killBuiltInEngineNow();
    killAnimeEngineNow();
    process.exit(0);
  }, SHUTDOWN_GRACE_MS);
  forceExit.unref();

  const finish = () => {
    // Stop background schedulers/workers and dispose child processes after HTTP drains.
    stopBackupScheduler();
    disposeAllSandboxedSources();
    void Promise.all([
      shutdownBuiltInEngine().catch(() => killBuiltInEngineNow()),
      stopAnimeEngine().catch(() => killAnimeEngineNow()),
    ])
      .then(() => prisma.$disconnect().catch(() => undefined))
      .finally(() => {
        clearTimeout(forceExit);
        process.exit(0);
      });
  };

  if (!httpServer) {
    finish();
    return;
  }
  httpServer.close((error) => {
    if (error) console.warn('[server] Error while closing the HTTP server:', error);
    finish();
  });
  // Close SSE streams and idle keep-alive sockets so httpServer.close() can resolve promptly.
  closeAllLibraryEventStreams();
  closeAllDownloadEventClients();
  httpServer.closeIdleConnections();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
// Whatever the exit path, the engine never outlives this process.
process.on('exit', () => {
  killBuiltInEngineNow();
  killAnimeEngineNow();
});

main().catch((error) => {
  console.error('Fatal startup error:', error);
  process.exit(1);
});
