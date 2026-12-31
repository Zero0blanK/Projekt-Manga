import { request } from './client.js';
import type { PreviewBackupBody, ReplaceBackupBody } from '@projekt-manga/schemas';
import type { RestoreJob, RestorePreview } from '@projekt-manga/types';
export type { RestoreJob, RestorePreview, SyncConflictCode } from '@projekt-manga/types';

const RESTORE_REQUEST_TIMEOUT_MS = 300_000;

export const previewRestore = (backup: PreviewBackupBody, signal?: AbortSignal) =>
  request<RestorePreview>('/restore/preview', {
    method: 'POST',
    body: backup,
    signal,
    timeoutMs: RESTORE_REQUEST_TIMEOUT_MS,
  });

export const startReplaceRestore = (backup: ReplaceBackupBody) =>
  request<Pick<RestoreJob, 'id' | 'state'>>('/restore/jobs', {
    method: 'POST',
    body: backup,
    timeoutMs: RESTORE_REQUEST_TIMEOUT_MS,
  });

export const getReplaceRestore = (id: string, owner: string, signal?: AbortSignal) =>
  request<RestoreJob>(`/restore/jobs/${encodeURIComponent(id)}`, { query: { owner }, signal });

export const cancelReplaceRestore = (id: string, owner: string) =>
  request<RestoreJob>(`/restore/jobs/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    query: { owner },
  });
