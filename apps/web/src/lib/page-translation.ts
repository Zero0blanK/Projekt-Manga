import { useSyncExternalStore } from 'react';
import {
  ApiError,
  downloadLocalTranslation,
  getLocalTranslationStatus,
  getTranslateStatus,
  readBubbleTexts,
  readPageRegions,
  translateTexts,
} from '@projekt-manga/api-client';
import type { TranslateTarget } from '@projekt-manga/schemas';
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
  | { status: 'done'; regions: TextRegion[]; target: TranslateTarget; shown: boolean };

const pages = new Map<string, PageTranslation>();
const listeners = new Set<() => void>();
const CACHE_LIMIT = 100;

function set(url: string, value: PageTranslation | null) {
  if (value) pages.set(url, value);
  else pages.delete(url);
  if (pages.size > CACHE_LIMIT) pages.delete(pages.keys().next().value!);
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
}

export interface ModelPrompt {
  size: number;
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
    promptHosts -= 1;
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
  if (download) void downloadLocalTranslation().catch(() => undefined);
  else declined = true;
  modelPrompt = null;
  answerPrompt?.(download);
  answerPrompt = null;
  pendingAnswer = null;
  announcePrompt();
}

function askToDownloadModels(size: number): Promise<boolean> {
  if (declined || promptHosts === 0) return Promise.resolve(false);
  pendingAnswer ??= new Promise<boolean>((resolve) => {
    answerPrompt = resolve;
    modelPrompt = { size };
    announcePrompt();
  });
  return pendingAnswer;
}

async function readPage(url: string): Promise<TextRegion[]> {
  if (!serverReads) {
    const local = await getLocalTranslationStatus().catch(() => null);
    if (local?.enabled && local.state === 'ready') serverReads = true;
    else if (local?.enabled && (local.state === 'missing' || local.state === 'error')) {
      await askToDownloadModels(local.size);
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

/** OCRs and translates a page, or re-shows an existing translation for `target`. */
export async function translatePage(url: string, target: TranslateTarget): Promise<void> {
  const known = pages.get(url);
  if (known?.status === 'working') return;
  if (known?.status === 'done' && known.target === target) {
    set(url, { ...known, shown: true });
    return;
  }
  set(url, { status: 'working' });
  try {
    const regions = await readPage(url);
    if (regions.length === 0) {
      set(url, { status: 'error', message: 'No Japanese text was found on this page' });
      return;
    }
    const { translations } = await translateTexts({
      texts: regions.map((region) => region.text.slice(0, 2000)).slice(0, 60),
      target,
    });
    set(url, {
      status: 'done',
      target,
      shown: true,
      regions: regions
        .slice(0, 60)
        .map((region, index) => ({ ...region, text: translations[index] ?? '' }))
        .filter((region) => region.text.trim()),
    });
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

/** Translates `urls` sequentially; a new call supersedes any active run. */
export async function translateAll(urls: readonly string[], target: TranslateTarget) {
  const run = ++allRun;
  const total = urls.length;
  let translated = 0;
  let failed = 0;
  setAll({ status: 'running', done: 0, total });
  for (const [index, url] of urls.entries()) {
    if (run !== allRun) return;
    await translatePage(url, target);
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

export function showOriginal(url: string) {
  const known = pages.get(url);
  if (known?.status === 'done') set(url, { ...known, shown: false });
  else if (known) set(url, null);
}

/** Computes a font size (as a fraction of page width) to fit `text` in a normalized `w` x `h` box. */
export function fitFontSize(text: string, w: number, h: number, aspect: number): number {
  const characters = Math.max(1, text.length);
  const area = w * h * aspect;
  const size = Math.sqrt(area / (characters * 0.62 * 1.2));
  return Math.max(0.008, Math.min(size, w * 0.5, h * aspect * 0.5));
}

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
      if (pages.has(url)) return;
      if (!(await translationAvailable())) return;
      await translatePage(url, target);
    })
    .catch(() => undefined)
    .finally(() => autoQueued.delete(url));
}
