'use client';

import type { ExternalBackup } from './decode';
import type { InstalledSource } from './mapping';
import type { FoundTitle } from './search';

export type PersistedUnmatchedPolicy = 'ask' | 'import' | 'skip';

export interface PersistedImportJob {
  version: 1;
  owner: string;
  expectedUserId: string | null;
  status: 'running' | 'unresolved';
  fileName: string;
  backup: ExternalBackup;
  installed: InstalledSource[];
  choices: Array<[string, string | null]>;
  defaultOrder: string[];
  customOrders: Array<[string, string[]]>;
  unmatched: PersistedUnmatchedPolicy;
  addedIndexes: number[];
  /** Search matches added before reload so categories/trackers/history still apply on resume. */
  foundBySearch?: Array<[number, FoundTitle]>;
  failedSources: string[];
  addedCount: number;
  cancelled: boolean;
  /** Set when resuming or saving a retry-search subset from the unresolved dialog. */
  retryTargets?: number[];
  retryOrder?: string[];
  updatedAt: number;
}

const DB_NAME = 'projekt-manga-external-import';
const STORE = 'jobs';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function idbAvailable(): boolean {
  return typeof indexedDB !== 'undefined';
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = run(tx.objectStore(STORE));
      let result: T;
      let hasResult = false;
      request.onsuccess = () => {
        result = request.result;
        hasResult = true;
      };
      request.onerror = () => reject(request.error);
      tx.oncomplete = () => resolve(hasResult ? result : request.result);
      tx.onerror = () => reject(tx.error ?? request.error);
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
  } finally {
    db.close();
  }
}

// Serialize writes so rapid progress updates never race against completion or clear.
let writeChain: Promise<void> = Promise.resolve();

export function savePersistedImportJob(job: PersistedImportJob): Promise<void> {
  if (!idbAvailable()) return Promise.resolve();
  writeChain = writeChain
    .catch(() => undefined)
    .then(async () => {
      try {
        await withStore('readwrite', (store) => store.put(job, job.owner));
      } catch {
        // Storage full or privacy mode: in-memory import still completes normally.
      }
    });
  return writeChain;
}

export async function loadPersistedImportJob(owner: string): Promise<PersistedImportJob | null> {
  if (!idbAvailable()) return null;
  try {
    await writeChain.catch(() => undefined);
    const job = await withStore<PersistedImportJob | undefined>('readonly', (store) =>
      store.get(owner),
    );
    if (!job || job.version !== 1 || job.owner !== owner) return null;
    if (Date.now() - job.updatedAt > MAX_AGE_MS) {
      void clearPersistedImportJob(owner);
      return null;
    }
    return job;
  } catch {
    return null;
  }
}

export function clearPersistedImportJob(owner: string): Promise<void> {
  if (!idbAvailable()) return Promise.resolve();
  writeChain = writeChain
    .catch(() => undefined)
    .then(async () => {
      try {
        await withStore('readwrite', (store) => store.delete(owner));
      } catch {
        // Ignore cleanup errors.
      }
    });
  return writeChain;
}
