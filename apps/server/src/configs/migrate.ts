import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyMigrations, MigrationFailedError } from './applyMigrations.js';

export interface MigrationOutcome {
  ok: boolean;
  applied: boolean;
  backupPath?: string;
  backupError?: string;
  partialBackupPath?: string;
  recovery?: { status: 'restored' | 'failed' | 'not-required'; error?: string };
  failedPath?: string;
  error?: string;
}

const KEEP_BACKUPS = 3;
const SIDECARS = ['-wal', '-shm'];

function hasPendingMigrations(dbFile: string, cwd: string): boolean {
  const directory = path.join(cwd, 'prisma', 'migrations');
  if (!fs.existsSync(dbFile) || !fs.existsSync(directory)) return true;
  const available = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && fs.existsSync(path.join(directory, entry.name, 'migration.sql')),
    )
    .map((entry) => entry.name);
  if (available.length === 0) return true;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const applied = new Set(
      (
        db
          .prepare(
            'SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL',
          )
          .all() as { migration_name: string }[]
      ).map((row) => row.migration_name),
    );
    return available.some((name) => !applied.has(name));
  } catch {
    return true;
  } finally {
    db?.close();
  }
}

const LOCK_RETRY_ATTEMPTS = 6;
const LOCK_RETRY_DELAY_MS = 750;

// Mid-migration locks throw MigrationFailedError and must trigger restore; only pre-start
// locks are safe to retry.
function isLockedBeforeStarting(error: unknown): boolean {
  if (error instanceof MigrationFailedError) return false;
  const text = error instanceof Error ? error.message : String(error);
  return /database is locked|SQLITE_BUSY/i.test(text);
}

async function runMigrations(dbFile: string, cwd: string): Promise<void> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= LOCK_RETRY_ATTEMPTS; attempt++) {
    try {
      await applyMigrations(dbFile, path.join(cwd, 'prisma', 'migrations'));
      return;
    } catch (error) {
      lastError = error;
      if (!isLockedBeforeStarting(error) || attempt === LOCK_RETRY_ATTEMPTS) throw error;

      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_DELAY_MS * attempt));
    }
  }

  throw lastError;
}

function copyDatabase(dbFile: string, destination: string): void {
  fs.copyFileSync(dbFile, destination);
  for (const suffix of SIDECARS) {
    const sidecar = `${dbFile}${suffix}`;
    if (fs.existsSync(sidecar)) fs.copyFileSync(sidecar, `${destination}${suffix}`);
  }
}

function restoreDatabase(backup: string, dbFile: string): void {
  fs.copyFileSync(backup, dbFile);
  for (const suffix of SIDECARS) {
    const from = `${backup}${suffix}`;
    const to = `${dbFile}${suffix}`;
    if (fs.existsSync(from)) fs.copyFileSync(from, to);
    else if (fs.existsSync(to)) fs.rmSync(to, { force: true });
  }
}

function pruneBackups(dir: string, base: string): void {
  const backups = fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(`${base}.pre-`) && name.endsWith('.bak'))
    .sort();

  for (const stale of backups.slice(0, Math.max(0, backups.length - KEEP_BACKUPS))) {
    for (const suffix of ['', ...SIDECARS]) {
      fs.rmSync(path.join(dir, `${stale}${suffix}`), { force: true });
    }
  }
}

/** Applies pending SQLite migrations forward-only, backing up and restoring on failure. */
export async function migrateWithBackup(
  dbFile: string,
  cwd: string,
  version = 'unknown',
): Promise<MigrationOutcome> {
  const dir = path.dirname(path.resolve(cwd, dbFile));
  const base = path.basename(dbFile);
  const resolved = path.resolve(cwd, dbFile);
  if (!hasPendingMigrations(resolved, cwd)) return { ok: true, applied: false };

  const isFirstRun = !fs.existsSync(resolved);
  let backupPath: string | undefined;

  if (!isFirstRun) {
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = path.join(dir, `${base}.pre-${stamp}-${version}.bak`);
    try {
      copyDatabase(resolved, backupPath);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      let cleanupFailed = false;
      for (const suffix of ['', ...SIDECARS]) {
        try {
          fs.rmSync(`${backupPath}${suffix}`, { force: true });
        } catch {
          cleanupFailed = true;
        }
      }
      return {
        ok: false,
        applied: false,
        backupError: detail,
        partialBackupPath:
          cleanupFailed &&
          ['', ...SIDECARS].some((suffix) => fs.existsSync(`${backupPath}${suffix}`))
            ? backupPath
            : undefined,
        error: `Could not create the pre-migration backup at ${backupPath}: ${detail}`,
      };
    }
  }

  try {
    await runMigrations(resolved, cwd);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    // No writes occurred on a pre-start lock; avoid overwriting live WAL files.
    if (isLockedBeforeStarting(error)) {
      return {
        ok: false,
        applied: false,
        backupPath,
        recovery: backupPath ? { status: 'not-required' } : undefined,
        error: message,
      };
    }

    if (!backupPath) {
      return { ok: false, applied: false, error: message };
    }

    // Preserve the broken database for diagnosis before overwriting it with the backup.
    let failedPath: string | undefined;
    try {
      const candidate = `${resolved}.failed-${Date.now()}`;
      fs.copyFileSync(resolved, candidate);
      failedPath = candidate;
    } catch {
      // Best effort; losing the forensic copy must not stop the restore.
    }

    try {
      restoreDatabase(backupPath, resolved);
      return {
        ok: false,
        applied: false,
        backupPath,
        failedPath,
        recovery: { status: 'restored' },
        error: message,
      };
    } catch (restoreError) {
      const detail = restoreError instanceof Error ? restoreError.message : String(restoreError);
      return {
        ok: false,
        applied: false,
        backupPath,
        failedPath,
        recovery: { status: 'failed', error: detail },
        error: `${message}; automatic database restore failed: ${detail}`,
      };
    }
  }

  const integrity = await checkIntegrity(resolved);
  if (!integrity.ok) {
    try {
      if (backupPath) restoreDatabase(backupPath, resolved);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        applied: false,
        backupPath,
        recovery: { status: 'failed', error: detail },
        error: `Database failed integrity_check and could not be restored automatically (${detail}). Your backup is at ${backupPath}.`,
      };
    }
    return {
      ok: false,
      applied: false,
      backupPath,
      recovery: backupPath ? { status: 'restored' } : undefined,
      error: `Database failed integrity_check after migrating: ${integrity.detail}`,
    };
  }

  if (backupPath) pruneBackups(dir, base);
  return { ok: true, applied: true, backupPath };
}

async function checkIntegrity(dbFile: string): Promise<{ ok: boolean; detail: string }> {
  // Use node:sqlite rather than Prisma/libSQL, which holds the OS file handle open after
  // $disconnect() on Windows and causes EPERM on restore.
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const rows = db.prepare('PRAGMA integrity_check').all() as Record<string, unknown>[];
    const first = String(Object.values(rows[0] ?? {})[0] ?? '');
    return { ok: first === 'ok', detail: first || 'no result' };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  } finally {
    db?.close();
  }
}
