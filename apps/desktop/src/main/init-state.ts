export type SeedStatus = 'idle' | 'running' | 'done' | 'failed';

/** Readiness of the supervised API; `'unmanaged'` in dev or when no bundle is present. */
export type ApiStatus = 'unmanaged' | 'starting' | 'ready' | 'failed';

export interface DesktopInitState {
  seedStatus: SeedStatus;
  /** True when local.db already held titles at launch, so the splash need not block on re-seeding. */
  hadLocalData: boolean;
  seededManga: number;
  apiStatus: ApiStatus;
  apiStartedAt: number | null;
}

let state: DesktopInitState = {
  seedStatus: 'idle',
  hadLocalData: false,
  seededManga: 0,
  apiStatus: 'unmanaged',
  apiStartedAt: null,
};

export function getInitState(): DesktopInitState {
  return state;
}

export function markLocalDataPresence(hadLocalData: boolean): void {
  state = { ...state, hadLocalData };
}

export function markSeedStarted(): void {
  state = { ...state, seedStatus: 'running' };
}

export function markSeedFinished(seededManga: number): void {
  state = { ...state, seedStatus: 'done', seededManga };
}

export function markSeedFailed(): void {
  state = { ...state, seedStatus: 'failed' };
}

export function markApiStarting(): void {
  state = { ...state, apiStatus: 'starting', apiStartedAt: Date.now() };
}

export function markApiReady(): void {
  state = { ...state, apiStatus: 'ready' };
}

export function markApiFailed(): void {
  state = { ...state, apiStatus: 'failed' };
}
