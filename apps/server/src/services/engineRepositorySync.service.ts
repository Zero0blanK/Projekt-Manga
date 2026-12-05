import extensionRepositoryRepository from '../repositories/extensionRepository.repository.js';
import { getEngineRepositories, setEngineRepositories } from './suwayomi/engine/repositories.js';
import { engineProcess } from './suwayomi/engine/process.js';
import { patchRecord, readRecord } from './suwayomi/engine/layout.js';
import { onEngineStatusChange } from './suwayomi/engine/index.js';

/**
 * The extension engine's repositories follow the app's one repository list: every Mihon
 * repository in it, and nothing else. The list is the record; the engine only mirrors it, so
 * a repository can be added before the engine is installed and is handed over once it runs.
 *
 * The first time the engine runs with this, repositories it already had (added through its
 * own form, which no longer exists) are copied into the list rather than dropped.
 */
export async function syncEngineRepositories(): Promise<void> {
  if (engineProcess.status().state !== 'running') return;
  const record = readRecord();
  if (record && !record.repositoriesAdopted) {
    const known = new Set(
      (await extensionRepositoryRepository.getAllRepositories()).map((repo) => repo.url),
    );
    for (const repo of await getEngineRepositories()) {
      if (known.has(repo.url)) continue;
      await extensionRepositoryRepository.createRepository(
        repo.url,
        {
          name: repo.name === repo.url ? null : repo.name,
          badge_label: null,
          description: null,
          website: null,
        },
        'mihon',
      );
    }
    // A patch, not the record read above: the engine's start may have changed it meanwhile.
    await patchRecord({ repositoriesAdopted: true });
  }
  const mihon = (await extensionRepositoryRepository.getAllRepositories())
    .filter((repo) => repo.format === 'mihon')
    .map((repo) => repo.url);
  await setEngineRepositories(mihon);
}

/** Never throws: a repository the engine refuses must not fail the request that added it. */
export async function syncEngineRepositoriesQuietly(): Promise<void> {
  try {
    await syncEngineRepositories();
  } catch (error) {
    console.warn('[extensions] Could not update the extension engine repositories:', error);
  }
}

// Whenever the engine comes up, it gets the list as it is now.
let wasRunning = false;
onEngineStatusChange(() => {
  const running = engineProcess.status().state === 'running';
  if (running && !wasRunning) void syncEngineRepositoriesQuietly();
  wasRunning = running;
});
