import type {
  LocalTranslationConfigBody,
  SavePageTranslationBody,
  SavedTranslationVisibilityBody,
  SavedTranslationsQuery,
  TranslationModelId,
  TranslateBody,
  TranslatePageBody,
  TranslateReadBody,
  TranslateSettingsBody,
} from '@projekt-manga/schemas';
import { translateProviders } from '@projekt-manga/schemas';
import { request } from './client.js';
import type {
  LocalTranslationStatus,
  SavedPageTranslation,
  TranslateStatus,
  TranslateSettings,
} from '@projekt-manga/types';
export type {
  LocalTranslationStatus,
  SavedPageTranslation,
  TranslateStatus,
  TranslateSettings,
} from '@projekt-manga/types';

export const getTranslateStatus = (signal?: AbortSignal) =>
  request<TranslateStatus>('/translate/status', { signal });

/** Japanese text read off a page, translated in the same order. */
export const translateTexts = (body: TranslateBody, signal?: AbortSignal) =>
  request<{ translations: string[] }>('/translate', { method: 'POST', body, signal });

/**
 * A reply without a provider this client knows (an empty object, an older or newer server)
 * reads as no service chosen, and the optional fields get their defaults.
 */
export const normalizeTranslateSettings = (reply: unknown): TranslateSettings | null => {
  if (!reply || typeof reply !== 'object') return null;
  const value = reply as Partial<Record<keyof TranslateSettings, unknown>>;
  if (!(translateProviders as readonly unknown[]).includes(value.provider)) return null;
  return {
    provider: value.provider as TranslateSettings['provider'],
    url: typeof value.url === 'string' ? value.url : null,
    has_key: value.has_key === true,
    key_readable: value.key_readable !== false,
    updated_at: typeof value.updated_at === 'string' ? value.updated_at : '',
  };
};

export const getTranslateSettings = (signal?: AbortSignal) =>
  request<unknown>('/translate/settings', { signal }).then(normalizeTranslateSettings);

/** Saves the service. Leave `api_key` out to keep the saved key. */
export const saveTranslateSettings = (body: TranslateSettingsBody) =>
  request<TranslateSettings>('/translate/settings', { method: 'PUT', body });

export const removeTranslateSettings = () =>
  request<null>('/translate/settings', { method: 'DELETE' });

/** Local translation's models on the server: whether they are here, or downloading. */
export const getLocalTranslationStatus = (signal?: AbortSignal) =>
  request<LocalTranslationStatus>('/translate/local', { signal });

/** Starts (or joins) downloading `model`, else the active model (admin only). */
export const downloadLocalTranslation = (model?: TranslationModelId) =>
  request<LocalTranslationStatus>('/translate/local/download', {
    method: 'POST',
    body: model ? { model } : {},
  });

/** Picks local translation's model, or where it runs (admin only). */
export const configureLocalTranslation = (body: LocalTranslationConfigBody) =>
  request<LocalTranslationStatus>('/translate/local/config', { method: 'PUT', body });

/** Deletes one model, or (without `model`) every downloaded one (admin only). */
export const removeLocalTranslation = (model?: TranslationModelId) =>
  request<LocalTranslationStatus>(
    model ? `/translate/local?model=${encodeURIComponent(model)}` : '/translate/local',
    { method: 'DELETE' },
  );

/** A chapter's saved page translations in one language. */
export const getSavedTranslations = (query: SavedTranslationsQuery, signal?: AbortSignal) =>
  request<{ pages: SavedPageTranslation[] }>(
    `/translate/saved?${new URLSearchParams(query).toString()}`,
    { signal },
  );

/** Saves (or replaces) one page's translation. */
export const savePageTranslation = (body: SavePageTranslationBody) =>
  request<null>('/translate/saved', { method: 'PUT', body });

/** Show original / Show translation, kept for the saved page. */
export const setSavedTranslationVisibility = (body: SavedTranslationVisibilityBody) =>
  request<{ saved: boolean }>('/translate/saved/visibility', { method: 'PATCH', body });

/** How many pages are saved for this reader. */
export const countSavedTranslations = () => request<{ count: number }>('/translate/saved/count');

/** Clears one page, a chapter, or (neither) every saved translation of this reader. */
export const clearSavedTranslations = (query: { scope?: string; page?: string } = {}) => {
  const params = new URLSearchParams();
  if (query.scope !== undefined) params.set('scope', query.scope);
  if (query.page !== undefined) params.set('page', query.page);
  const qs = params.toString();
  return request<{ removed: number }>(`/translate/saved${qs ? `?${qs}` : ''}`, {
    method: 'DELETE',
  });
};

/** The Japanese in one page's speech bubbles, read by the server's manga-ocr. */
export const readBubbleTexts = (body: TranslateReadBody, signal?: AbortSignal) =>
  request<{ texts: string[] }>('/translate/read', { method: 'POST', body, signal });

/**
 * The text on one whole page, found and read by the server's models, with where each
 * translation goes (fractions of the page).
 */
export const readPageRegions = (body: TranslatePageBody, signal?: AbortSignal) =>
  request<{ regions: Array<{ text: string; x: number; y: number; w: number; h: number }> }>(
    '/translate/page',
    { method: 'POST', body, signal },
  );
