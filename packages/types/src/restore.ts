export const RESTORE_STATES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;

export type RestoreState = (typeof RESTORE_STATES)[number];

/** States where a restore holds the library lock and blocks concurrent restores or sync pushes. */
export const ACTIVE_RESTORE_STATES = [
  'queued',
  'running',
] as const satisfies readonly RestoreState[];

export function isRestoreState(value: unknown): value is RestoreState {
  return typeof value === 'string' && (RESTORE_STATES as readonly string[]).includes(value);
}

export function isRestoreActive(state: RestoreState): boolean {
  return (ACTIVE_RESTORE_STATES as readonly RestoreState[]).includes(state);
}

/** 409 error codes returned when a sync push conflicts with a library restore. */
export const SYNC_CONFLICT = {
  /** A restore replaced the account's library since this device last synced. */
  resetRequired: 'SYNC_RESET_REQUIRED',
  /** A restore is queued or running; try again when it ends. */
  restoreInProgress: 'RESTORE_IN_PROGRESS',
} as const;

export type SyncConflictCode = (typeof SYNC_CONFLICT)[keyof typeof SYNC_CONFLICT];
