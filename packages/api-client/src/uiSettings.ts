import { request } from './client.js';

export type UiSettingValue = string | boolean | number;

export interface UiSettingsSnapshot {
  settings: Record<string, UiSettingValue>;
  view?: 'grid' | 'compact' | 'list';
  sort?: 'latest' | 'title' | 'rating' | 'progress' | 'lastRead';
  sortDir?: 'asc' | 'desc';
  updatedAt: number;
}

/** Reads shared UI settings stored beside the database (`<data_dir>/ui-settings.json`). */
export const getUiSettings = (signal?: AbortSignal) =>
  request<UiSettingsSnapshot | null>('/ui-settings', { signal, cache: 'no-store' });

/** Persists shared UI settings beside the database (`<data_dir>/ui-settings.json`). */
export const saveUiSettings = (snapshot: UiSettingsSnapshot) =>
  request<UiSettingsSnapshot>('/ui-settings', { method: 'PUT', body: snapshot });
