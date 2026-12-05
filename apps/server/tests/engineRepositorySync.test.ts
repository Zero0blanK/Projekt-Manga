import { describe, expect, it, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  running: true,
  record: { repositoriesAdopted: false } as Record<string, unknown> | null,
  engineRepos: [] as Array<{ url: string; name: string }>,
  appRepos: [] as Array<{ url: string; format: string }>,
}));

vi.mock('../src/services/suwayomi/engine/process.js', () => ({
  engineProcess: { status: () => ({ state: state.running ? 'running' : 'stopped' }) },
}));
vi.mock('../src/services/suwayomi/engine/index.js', () => ({ onEngineStatusChange: vi.fn() }));
vi.mock('../src/services/suwayomi/engine/layout.js', () => ({
  readRecord: () => state.record,
  patchRecord: vi.fn(async (patch: Record<string, unknown>) => {
    if (state.record) state.record = { ...state.record, ...patch };
  }),
}));
vi.mock('../src/services/suwayomi/engine/repositories.js', () => ({
  getEngineRepositories: vi.fn(async () => state.engineRepos),
  setEngineRepositories: vi.fn(async (urls: string[]) => urls),
}));
vi.mock('../src/repositories/extensionRepository.repository.js', () => ({
  default: {
    getAllRepositories: vi.fn(async () => state.appRepos),
    createRepository: vi.fn(async (url: string, _meta: unknown, format: string) => {
      state.appRepos.push({ url, format });
    }),
  },
}));

import { setEngineRepositories } from '../src/services/suwayomi/engine/repositories.js';
import extensionRepositoryRepository from '../src/repositories/extensionRepository.repository.js';
import { syncEngineRepositories } from '../src/services/engineRepositorySync.service.js';

beforeEach(() => {
  vi.clearAllMocks();
  state.running = true;
  state.record = { repositoriesAdopted: false };
  state.engineRepos = [];
  state.appRepos = [];
});

describe('the extension engine follows the one repository list', () => {
  it("gives the engine exactly the app's Mihon repositories", async () => {
    state.record = { repositoriesAdopted: true };
    state.appRepos = [
      { url: 'https://a/index.min.json', format: 'mihon' },
      { url: 'https://b/index.json', format: 'projekt' },
      { url: 'https://c/index.min.json', format: 'aniyomi' },
    ];
    await syncEngineRepositories();
    expect(setEngineRepositories).toHaveBeenCalledWith(['https://a/index.min.json']);
  });

  it('keeps repositories the engine already had, once, then never brings a removed one back', async () => {
    state.engineRepos = [{ url: 'https://old/index.min.json', name: 'Old repo' }];
    await syncEngineRepositories();
    expect(extensionRepositoryRepository.createRepository).toHaveBeenCalledTimes(1);
    expect(setEngineRepositories).toHaveBeenLastCalledWith(['https://old/index.min.json']);
    expect(state.record?.repositoriesAdopted).toBe(true);

    // Removed from the list later: the next start must not adopt it again.
    state.appRepos = [];
    await syncEngineRepositories();
    expect(extensionRepositoryRepository.createRepository).toHaveBeenCalledTimes(1);
    expect(setEngineRepositories).toHaveBeenLastCalledWith([]);
  });

  it('does nothing while the engine is not running', async () => {
    state.running = false;
    await syncEngineRepositories();
    expect(setEngineRepositories).not.toHaveBeenCalled();
  });
});
