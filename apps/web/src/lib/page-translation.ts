import { useSyncExternalStore } from 'react';
import {
  ApiError,
  configureLocalTranslation,
  downloadLocalTranslation,
  getLocalTranslationStatus,
  getSavedTranslations,
  getTranslateStatus,
  readBubbleTexts,
  readPageRegions,
  savePageTranslation,
  setSavedTranslationVisibility,
  translateTexts,
  type SavedPageTranslation,
} from '@projekt-manga/api-client';
import type { TranslateTarget, TranslationModelId } from '@projekt-manga/schemas';
import { isAppIncognito } from '@/lib/incognito';
import { onQueryClientClear } from '@/lib/query-client';
import {
  readPageText,
  readPageTextOnServer,
  readPageTextWith,
  type TextRegion,
} from '@/lib/page-ocr';

export const READER_TRANSLATE_TARGET = 'readerTranslateTarget';

export const TRANSLATE_LANGUAGES: ReadonlyArray<readonly [string, TranslateTarget]> = [
  ['English', 'en'],
  ['Spanish', 'es'],
  ['French', 'fr'],
  ['German', 'de'],
  ['Italian', 'it'],
  ['Portuguese', 'pt'],
  ['Indonesian', 'id'],
  ['Russian', 'ru'],
  ['Chinese', 'zh'],
  ['Korean', 'ko'],
];

export const translateTargetFor = (name: string): TranslateTarget =>
  TRANSLATE_LANGUAGES.find(([label]) => label === name)?.[1] ?? 'en';

export type PageTranslation =
  | { status: 'working' }
  | { status: 'error'; message: string }
  | {
      status: 'done';
      regions: TextRegion[];
      target: TranslateTarget;
      shown: boolean;
      /** What translated it: local:<model id>, deepl or libretranslate; unknown on older saves. */
      model?: string;
    };

const pages = new Map<string, PageTranslation>();

/**
 * Where a page sits, for saving its translation: its chapter ("ch:<source>:<manga>:<chapter
 * key>" or "local:<archive>") and its number. A page's URL changes between launches, and
 * between reading online and downloaded, so saved translations are keyed by this instead.
 */
export interface PageRef {
  scope: string;
  page: number;
}
const refs = new Map<string, PageRef>();
/** Saved translations by `scope|page|target`, and each page's Japanese by `scope|page`. */
const saved = new Map<string, SavedPageTranslation>();
const sources = new Map<string, string[]>();
const hydrated = new Map<string, Promise<void>>();
const pageKey = (ref: PageRef) => `${ref.scope}|${ref.page}`;
const REFS_LIMIT = 500;
const SAVED_LIMIT = 500;
const SOURCES_LIMIT = 500;
const HYDRATED_LIMIT = 100;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Loads a chapter's saved translations for `target`, once. Nothing is kept in incognito. */
function hydrate(scope: string, target: TranslateTarget): Promise<void> {
  if (isAppIncognito()) return Promise.resolve();
  const key = `${scope}|${target}`;
  let loading = hydrated.get(key);
  if (!loading) {
    loading = getSavedTranslations({ scope, target })
      .then(({ pages: found }) => {
        for (const entry of found) {
          const ref = { scope, page: Number(entry.page.slice(1)) };
          setBounded(saved, `${pageKey(ref)}|${target}`, entry, SAVED_LIMIT);
          setBounded(sources, pageKey(ref), entry.sourceTexts, SOURCES_LIMIT);
        }
      })
      .catch(() => {
        // An older server, or offline: translated afresh this time, tried again next time.
        hydrated.delete(key);
      });
    setBounded(hydrated, key, loading, HYDRATED_LIMIT);
  }
  return loading;
}

/** Shows a page's saved translation, unless it is already shown or being made. */
function applySaved(url: string, target: TranslateTarget): void {
  const ref = refs.get(url);
  const entry = ref && saved.get(`${pageKey(ref)}|${target}`);
  const known = pages.get(url);
  if (!entry || known?.status === 'working') return;
  if (known?.status === 'done' && known.target === target) return;
  set(url, {
    status: 'done',
    target,
    shown: entry.shown,
    model: entry.model,
    regions: entry.regions.filter((region) => region.text.trim()),
  });
}

/**
 * Tells the store where the page at `url` sits, and shows its saved translation for
 * `target` if it has one: on opening a chapter, whether or not pages translate by
 * themselves.
 */
export function bindPage(url: string, ref: PageRef, target: TranslateTarget): Promise<void> {
  setBounded(refs, url, ref, REFS_LIMIT);
  return hydrate(ref.scope, target).then(() => applySaved(url, target));
}

/** The model a saved page was translated by, for "Retranslate (saved: FuguMT)". */
export function savedModelOf(url: string): string | undefined {
  const known = pages.get(url);
  return known?.status === 'done' ? known.model : undefined;
}

let modelLabel: Promise<string> | null = null;
/** What translates pages now, as saved with them. */
function currentModel(): Promise<string> {
  modelLabel ??= getTranslateStatus()
    .then(async (current) => {
      if (current.provider !== 'local') return current.provider ?? 'unknown';
      const local = await getLocalTranslationStatus().catch(() => null);
      return `local:${(local?.enabled && local.activeModel) || 'fugumt'}`;
    })
    .catch(() => {
      modelLabel = null;
      return 'unknown';
    });
  return modelLabel;
}

function persist(
  url: string,
  value: Extract<PageTranslation, { status: 'done' }>,
  texts: string[],
) {
  const ref = refs.get(url);
  if (!ref || isAppIncognito()) return;
  const entry: SavedPageTranslation = {
    page: `p${ref.page}`,
    target: value.target,
    model: value.model ?? 'unknown',
    regions: value.regions.map(({ text, x, y, w, h }) => ({ text, x, y, w, h })),
    sourceTexts: texts,
    shown: value.shown,
    updatedAt: new Date().toISOString(),
  };
  setBounded(saved, `${pageKey(ref)}|${value.target}`, entry, SAVED_LIMIT);
  void savePageTranslation({
    scope: ref.scope,
    page: entry.page,
    target: value.target,
    model: entry.model,
    regions: entry.regions,
    sourceTexts: texts,
    shown: value.shown,
  }).catch(() => undefined);
}

function persistShown(url: string, target: TranslateTarget, shown: boolean) {
  const ref = refs.get(url);
  if (!ref || isAppIncognito()) return;
  const entry = saved.get(`${pageKey(ref)}|${target}`);
  if (entry) entry.shown = shown;
  void setSavedTranslationVisibility({
    scope: ref.scope,
    page: `p${ref.page}`,
    target,
    shown,
  }).catch(() => undefined);
}
const listeners = new Set<() => void>();
const CACHE_LIMIT = 100;

function set(url: string, value: PageTranslation | null) {
  if (value) setBounded(pages, url, value, CACHE_LIMIT);
  else pages.delete(url);
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePageTranslation(url: string | undefined): PageTranslation | null {
  return useSyncExternalStore(
    subscribe,
    () => (url ? (pages.get(url) ?? null) : null),
    () => null,
  );
}

export function pageTranslation(url: string): PageTranslation | null {
  return pages.get(url) ?? null;
}

let status: Promise<boolean> | null = null;

export function forgetTranslationStatus(): void {
  status = null;
  modelLabel = null;
}

export function translationAvailable(): Promise<boolean> {
  status ??= getTranslateStatus()
    .then((result) => result.enabled)
    .catch(() => {
      status = null;
      return false;
    });
  return status;
}

let serverReads = false;
let serverFindsText = true;

export function forgetLocalModels(): void {
  serverReads = false;
  modelLabel = null;
}

export interface ModelPrompt {
  size: number;
  /** The model that suits this computer, offered instead of the active one (newer servers). */
  model?: { id: TranslationModelId; name: string };
}
let modelPrompt: ModelPrompt | null = null;
let answerPrompt: ((download: boolean) => void) | null = null;
let pendingAnswer: Promise<boolean> | null = null;
let declined = false;
let promptHosts = 0;
const promptListeners = new Set<() => void>();
const announcePrompt = () => promptListeners.forEach((listener) => listener());

function subscribePrompt(listener: () => void) {
  promptListeners.add(listener);
  promptHosts += 1;
  return () => {
    promptListeners.delete(listener);
    promptHosts = Math.max(0, promptHosts - 1);
    if (promptHosts === 0 && answerPrompt) {
      const resolve = answerPrompt;
      modelPrompt = null;
      answerPrompt = null;
      pendingAnswer = null;
      resolve(false);
      announcePrompt();
    }
  };
}

/** Subscribes the reader's model-download dialog; mounting enables the prompt. */
export function useModelPrompt(): ModelPrompt | null {
  return useSyncExternalStore(
    subscribePrompt,
    () => modelPrompt,
    () => null,
  );
}

export function answerModelPrompt(download: boolean): void {
  if (!answerPrompt) return;
  const model = modelPrompt?.model?.id;
  if (download) {
    void (model ? configureLocalTranslation({ model }) : Promise.resolve())
      .then(() => downloadLocalTranslation(model))
      .catch(() => undefined);
    modelLabel = null;
  } else declined = true;
  modelPrompt = null;
  answerPrompt?.(download);
  answerPrompt = null;
  pendingAnswer = null;
  announcePrompt();
}

function askToDownloadModels(prompt: ModelPrompt): Promise<boolean> {
  if (declined || promptHosts === 0) return Promise.resolve(false);
  pendingAnswer ??= new Promise<boolean>((resolve) => {
    answerPrompt = resolve;
    modelPrompt = prompt;
    announcePrompt();
  });
  return pendingAnswer;
}

async function readPage(url: string): Promise<TextRegion[]> {
  if (!serverReads) {
    const local = await getLocalTranslationStatus().catch(() => null);
    if (local?.enabled && local.state === 'ready') serverReads = true;
    else if (local?.enabled && (local.state === 'missing' || local.state === 'error')) {
      // First time: the model that suits this computer, unless one is already on disk.
      const recommended = local.models?.some((model) => model.installed)
        ? undefined
        : local.models?.find((model) => model.recommended);
      await askToDownloadModels(
        recommended
          ? { size: recommended.size, model: { id: recommended.id, name: recommended.name } }
          : { size: local.size },
      );
    }
  }
  if (serverReads && serverFindsText) {
    try {
      return await readPageTextOnServer(
        url,
        async (image) => (await readPageRegions({ image })).regions,
      );
    } catch (error) {
      // Fallback for older servers without server-side region detection.
      if (!(error instanceof ApiError && error.status === 404)) throw error;
      serverFindsText = false;
    }
  }
  if (serverReads) {
    try {
      return await readPageTextWith(
        url,
        async (images) => (await readBubbleTexts({ images })).texts,
      );
    } catch (error) {
      // Fallback for older servers without local manga-ocr.
      if (!(error instanceof ApiError && error.status === 404)) throw error;
      serverReads = false;
    }
  }
  return readPageText(url);
}

const messageOf = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "The page couldn't be translated";

/**
 * OCRs and translates a page, or re-shows an existing (or saved) translation for `target`.
 * `force` translates it again, after a model change. The page before it, when known, is
 * sent along as context, and the result is saved under the page's chapter and number.
 */
export async function translatePage(
  url: string,
  target: TranslateTarget,
  { force = false }: { force?: boolean } = {},
): Promise<void> {
  const ref = refs.get(url);
  if (ref && !force) {
    await hydrate(ref.scope, target);
    applySaved(url, target);
  }
  const known = pages.get(url);
  if (known?.status === 'working') return;
  if (known?.status === 'done' && known.target === target && !force) {
    if (!known.shown) persistShown(url, target, true);
    set(url, { ...known, shown: true });
    return;
  }
  set(url, { status: 'working' });
  try {
    const regions = (await readPage(url)).slice(0, 60);
    if (regions.length === 0) {
      set(url, { status: 'error', message: 'No Japanese text was found on this page' });
      return;
    }
    const texts = regions.map((region) => region.text.slice(0, 2000));
    if (ref) setBounded(sources, pageKey(ref), texts, SOURCES_LIMIT);
    const before = ref && sources.get(pageKey({ scope: ref.scope, page: ref.page - 1 }));
    const context = before?.filter((line) => line.trim()).slice(-4);
    const [{ translations }, model] = await Promise.all([
      translateTexts({ texts, target, ...(context?.length ? { context } : {}) }),
      currentModel(),
    ]);
    const done = {
      status: 'done' as const,
      target,
      shown: true,
      model,
      regions: regions
        .map((region, index) => ({ ...region, text: translations[index] ?? '' }))
        .filter((region) => region.text.trim()),
    };
    set(url, done);
    persist(url, done, texts);
  } catch (error) {
    set(url, { status: 'error', message: messageOf(error) });
  }
}

export type TranslateAllState =
  | { status: 'idle' }
  | { status: 'running'; done: number; total: number }
  | { status: 'finished'; translated: number; failed: number; total: number };

let allState: TranslateAllState = { status: 'idle' };
let allRun = 0;
const allListeners = new Set<() => void>();

function setAll(state: TranslateAllState) {
  allState = state;
  allListeners.forEach((listener) => listener());
}

export function useTranslateAll(): TranslateAllState {
  return useSyncExternalStore(
    (listener) => {
      allListeners.add(listener);
      return () => allListeners.delete(listener);
    },
    () => allState,
    () => allState,
  );
}

/**
 * Translates `urls` sequentially; a new call supersedes any active run. With the chapter's
 * `scope`, pages already saved are shown, not translated again (unless `force`).
 */
export async function translateAll(
  urls: readonly string[],
  target: TranslateTarget,
  { scope, force = false }: { scope?: string; force?: boolean } = {},
) {
  const run = ++allRun;
  const total = urls.length;
  let translated = 0;
  let failed = 0;
  setAll({ status: 'running', done: 0, total });
  if (scope)
    urls.forEach((url, index) => setBounded(refs, url, { scope, page: index + 1 }, REFS_LIMIT));
  for (const [index, url] of urls.entries()) {
    if (run !== allRun) return;
    await translatePage(url, target, { force });
    const result = pages.get(url);
    if (result?.status === 'done') translated++;
    else failed++;
    if (run !== allRun) return;
    setAll({ status: 'running', done: index + 1, total });
  }
  setAll({ status: 'finished', translated, failed, total });
}

export function stopTranslateAll() {
  allRun++;
  setAll({ status: 'idle' });
}

/** Shows the art as drawn; a saved page stays that way when it is opened again. */
export function showOriginal(url: string) {
  const known = pages.get(url);
  if (known?.status === 'done') {
    set(url, { ...known, shown: false });
    persistShown(url, known.target, false);
  } else if (known) set(url, null);
}

/** Computes a font size (as a fraction of page width) to fit `text` in a normalized `w` x `h` box. */
export function fitFontSize(text: string, w: number, h: number, aspect: number): number {
  const characters = Math.max(1, text.length);
  const area = w * h * aspect;
  const size = Math.sqrt(area / (characters * 0.62 * 1.2));
  return Math.max(0.008, Math.min(size, w * 0.5, h * aspect * 0.5));
}

export function clearPageTranslationCache() {
  if (answerPrompt) {
    const resolve = answerPrompt;
    modelPrompt = null;
    answerPrompt = null;
    pendingAnswer = null;
    resolve(false);
    announcePrompt();
  }
  resetPageTranslations();
}

onQueryClientClear(clearPageTranslationCache);

export function resetPageTranslations() {
  autoQueued.clear();
  pages.clear();
  allRun++;
  allState = { status: 'idle' };
  status = null;
  serverReads = false;
  serverFindsText = true;
  modelPrompt = null;
  answerPrompt = null;
  pendingAnswer = null;
  declined = false;
  modelLabel = null;
  refs.clear();
  saved.clear();
  sources.clear();
  hydrated.clear();
  listeners.forEach((listener) => listener());
}

export const READER_AUTO_TRANSLATE = 'readerAutoTranslate';

let autoQueue: Promise<void> = Promise.resolve();
const autoQueued = new Set<string>();

/** Enqueues automatic page translation one at a time to avoid server rate limits. */
export function autoTranslatePage(url: string, target: TranslateTarget): void {
  if (pages.has(url) || autoQueued.has(url)) return;
  autoQueued.add(url);
  autoQueue = autoQueue
    .then(async () => {
      // A saved translation (or Show original) wins over translating the page again.
      const ref = refs.get(url);
      if (ref) {
        await hydrate(ref.scope, target);
        applySaved(url, target);
      }
      if (pages.has(url)) return;
      if (!(await translationAvailable())) return;
      await translatePage(url, target);
    })
    .catch(() => undefined)
    .finally(() => autoQueued.delete(url));
}
