import { createHash, type Hash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  translationAcceleratorSchema,
  translationModelIdSchema,
  type TranslateTarget,
  type TranslationAccelerator,
  type TranslationModelId,
} from '@projekt-manga/schemas';
import { resolveSharedDataDir } from '../configs/env.js';
import { AppError } from '../utils/customErrors.js';
import { unpack } from './suwayomi/engine/unpack.js';

/**
 * The models behind local page translation, downloaded on first use and kept:
 *
 * - always: manga-ocr (kha-white, Apache-2.0), Japanese text recognition made for manga
 *   speech bubbles, and ogkalu's comic text and bubble detector (Apache-2.0);
 * - the translator the reader picked in Settings: FuguMT (ONNX, through Transformers.js),
 *   or a GGUF model run by a llama.cpp `llama-server` that is itself downloaded on demand,
 *   so the app ships no native runtime of its own for them.
 *
 * Every file is pinned to a revision and checked against its SHA-256 before it is used, so
 * the server only ever runs the exact files listed here, whatever the host serves later.
 * They go to TRANSLATION_MODELS_DIR (the desktop app points it at its data folder), else
 * `<cwd>/data/translation-models`, with the reader's choice in `config.json` beside them.
 */

const HUB = 'https://huggingface.co';

export interface ModelFile {
  repo: string;
  revision: string;
  path: string;
  bytes: number;
  sha256: string;
}

const MANGA_OCR_REVISION = 'f9023406bb2f6b17df67bc4a327c56ecd20611f0';
const MANGA_OCR_VOCAB_REVISION = 'aa6573bd10b0d446cbf622e29c3e084914df9741';
const TRANSLATOR_REVISION = '9b09cd7e6263223ac4a5988da1d881ef02b55be8';

export const MANGA_OCR_REPO = 'onnx-community/manga-ocr-base-ONNX';
export const MANGA_OCR_VOCAB_REPO = 'kha-white/manga-ocr-base';
/** Speech bubbles and text on a page: RT-DETR-v2 trained on about 11k manga, webtoon, manhua
 * and western comic pages (ogkalu, Apache-2.0). */
export const TEXT_DETECTOR_REPO = 'ogkalu/comic-text-and-bubble-detector';
const TEXT_DETECTOR_REVISION = '16e8a622f91fabc6b5b65c96d32d1183f8843546';
export const TRANSLATOR_REPO = 'Kadonox/fugumt-ja-en-onnx';

/** Models an earlier version downloaded and no longer uses: removed once the current ones are
 * in, so an update doesn't leave them taking up the disk. */
export const RETIRED_REPOS = ['Xenova/opus-mt-ja-en'];
/** Single files likewise: FuguMT's 8-bit weights, before the full-precision ones. */
export const RETIRED_FILES: ReadonlyArray<Pick<ModelFile, 'repo' | 'path'>> = [
  { repo: TRANSLATOR_REPO, path: 'onnx/encoder_model_quantized.onnx' },
  { repo: TRANSLATOR_REPO, path: 'onnx/decoder_model_merged_quantized.onnx' },
];

/** What every model needs: finding the text on a page, and reading it. */
export const BASE_FILES: readonly ModelFile[] = [
  {
    repo: MANGA_OCR_REPO,
    revision: MANGA_OCR_REVISION,
    path: 'onnx/encoder_model_quantized.onnx',
    bytes: 86967767,
    sha256: 'ddd1af56963093795705fa38da6ce7e6567d1658e7c7359db7e13fcd37dbf279',
  },
  {
    repo: MANGA_OCR_REPO,
    revision: MANGA_OCR_REVISION,
    path: 'onnx/decoder_model_quantized.onnx',
    bytes: 29627936,
    sha256: '2e7177d2b0a59f1c612b694ed70c13971bee765cc2b2bc7bc9376e4753652f27',
  },
  {
    repo: MANGA_OCR_VOCAB_REPO,
    revision: MANGA_OCR_VOCAB_REVISION,
    path: 'vocab.txt',
    bytes: 24072,
    sha256: '344fbb6b8bf18c57839e924e2c9365434697e0227fac00b88bb4899b78aa594d',
  },
  {
    repo: TEXT_DETECTOR_REPO,
    revision: TEXT_DETECTOR_REVISION,
    path: 'detector-v4-s_int8.onnx',
    bytes: 11120765,
    sha256: '5fe9e4f576e49d4e7e8b0e029d6d3cdc252abd4694113e1cae120e62c931ea79',
  },
];

const ALL_TARGETS: readonly TranslateTarget[] = [
  'en',
  'es',
  'fr',
  'de',
  'it',
  'pt',
  'id',
  'ru',
  'zh',
  'ko',
];

export interface TranslationModel {
  id: TranslationModelId;
  name: string;
  license: string;
  /** Transformers.js in this process, or a llama.cpp server beside it. */
  runtime: 'onnx' | 'llama';
  /** How its prompts are written (llama.cpp models). */
  family?: 'plamo' | 'hymt3';
  targets: readonly TranslateTarget[];
  files: readonly ModelFile[];
}

const fuguFile = (file: string, bytes: number, sha256: string): ModelFile => ({
  repo: TRANSLATOR_REPO,
  revision: TRANSLATOR_REVISION,
  path: file,
  bytes,
  sha256,
});

export const TRANSLATION_MODELS: readonly TranslationModel[] = [
  {
    // staka/fugumt-ja-en, a Marian model, in Kadonox's ONNX export, full precision.
    id: 'fugumt-fp32',
    name: 'FuguMT',
    license: 'CC-BY-SA-4.0',
    runtime: 'onnx',
    targets: ['en'],
    files: [
      fuguFile(
        'config.json',
        1045,
        '24e201e35f20db82adcd87924d59398bf986560a46532d01fb2ae19cf606f17f',
      ),
      fuguFile(
        'generation_config.json',
        289,
        '23a8b82900404c37f3f85170507dbc929dc3a6be1ba24fe340d9336d1cf841da',
      ),
      fuguFile(
        'tokenizer.json',
        3169716,
        'e0bb9bef12bb06c118b2bcf7e6ec5975a0dfa3d89191df6cc331767b1643af78',
      ),
      fuguFile(
        'tokenizer_config.json',
        280,
        '414e9e7e2492b95fa80f24ccb295645d35c4dd0a74d7ef8b89820c0c7e8ec356',
      ),
      fuguFile(
        'onnx/encoder_model.onnx',
        142366928,
        'ce16e5f7cf1fde5dffbae8ed5a9c8d915de8084edc34ce5549a8e7c7271a5d2e',
      ),
      fuguFile(
        'onnx/decoder_model_merged.onnx',
        168243976,
        '320097bd6adee9ebd7afaabf197683d73cc32d7cbdd407cce6986f849e70f148',
      ),
    ],
  },
  {
    id: 'plamo-3-translate-0.8b',
    name: 'PLaMo 3 Translate 0.8B',
    license: 'PLaMo Community License (personal and non-commercial use)',
    runtime: 'llama',
    family: 'plamo',
    targets: ['en'],
    files: [
      {
        repo: 'pfnet/plamo-3-translate-0.8b-GGUF',
        revision: '437115d67f543bcf630eac1cdc0735f8cdee4b2e',
        path: 'plamo-3-translate-0.8b-Q4_K_M.gguf',
        bytes: 573126848,
        sha256: '70891ec70dc7ab4205745a38307867c2881b99239f20327927633abfe4bc9ec6',
      },
    ],
  },
  {
    id: 'hy-mt3-1.8b',
    name: 'Hunyuan-MT 3 1.8B',
    license: 'Apache-2.0',
    runtime: 'llama',
    family: 'hymt3',
    targets: ALL_TARGETS,
    files: [
      {
        repo: 'tencent/Hy-MT3-1.8B-GGUF',
        revision: '02969629feae5b30a9c084179517a5de188f8862',
        path: 'Hy-MT3-1.8B-Q4_K_M.gguf',
        bytes: 1348432160,
        sha256: 'bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942',
      },
    ],
  },
  {
    id: 'hy-mt3-7b',
    name: 'Hunyuan-MT 3 7B',
    license: 'Apache-2.0',
    runtime: 'llama',
    family: 'hymt3',
    targets: ALL_TARGETS,
    files: [
      {
        repo: 'tencent/Hy-MT3-7B-GGUF',
        revision: '4447cb3fa166b0a9b7219fe942a7fa979ac46423',
        path: 'Hy-MT3-7B-Q4_K_M.gguf',
        bytes: 5145531232,
        sha256: 'e08a5098918c6615e1a84fbe714637237bfdc832e17761bdde4bb65878eb17c9',
      },
    ],
  },
];

export const modelById = (id: TranslationModelId): TranslationModel =>
  TRANSLATION_MODELS.find((model) => model.id === id)!;

/** llama.cpp's release whose `llama-server` runs the GGUF models, per platform. */
export const LLAMA_BUILD = 'b13101';
const LLAMA_ASSETS: Record<string, { file: string; bytes: number; sha256: string }> = {
  'win32-x64': {
    file: 'llama-b13101-bin-win-vulkan-x64.zip',
    bytes: 38744798,
    sha256: '48bc017923cc5ea55587de306ffabb9197af9df288eeb91b043df110f67ad578',
  },
  'win32-arm64': {
    file: 'llama-b13101-bin-win-vulkan-arm64.zip',
    bytes: 26227503,
    sha256: 'c62f6bd7d7a0aef59d1b87b44bda9eb265e3155b0523f7ba519648f452dfdd55',
  },
  'darwin-arm64': {
    file: 'llama-b13101-bin-macos-arm64.tar.gz',
    bytes: 17257206,
    sha256: '48871cb849a7a1154adc984e956b001ca83a98d583254c6c29417a21305595a1',
  },
  'darwin-x64': {
    file: 'llama-b13101-bin-macos-x64.tar.gz',
    bytes: 12837695,
    sha256: '9ab5f4feed474e904a45bf36602f757f9567bfa57ab38399539bd6d7ff644f16',
  },
  'linux-x64': {
    file: 'llama-b13101-bin-ubuntu-vulkan-x64.tar.gz',
    bytes: 36670734,
    sha256: '23e72df0717ae62589f03a8b9e23191dca8ef17d6d7015c733c797e4e48ae9a2',
  },
  'linux-arm64': {
    file: 'llama-b13101-bin-ubuntu-vulkan-arm64.tar.gz',
    bytes: 29418507,
    sha256: '10347cab95ed5d56a7eb36d6e63d195e3b9c157644d9f2959c1b6a34d77e2e4b',
  },
};

export function llamaAsset(platform: string = process.platform, arch: string = process.arch) {
  return LLAMA_ASSETS[`${platform}-${arch}`] ?? null;
}

/** The models this platform can run: the llama.cpp ones need a published build for it. */
export const availableModels = (): TranslationModel[] =>
  TRANSLATION_MODELS.filter((model) => model.runtime === 'onnx' || llamaAsset());

const sumBytes = (files: readonly { bytes: number }[]) =>
  files.reduce((sum, file) => sum + file.bytes, 0);

/** Everything a model needs downloaded when nothing is here yet. */
export function modelSize(model: TranslationModel): number {
  const runtime = model.runtime === 'llama' ? (llamaAsset()?.bytes ?? 0) : 0;
  return sumBytes(BASE_FILES) + sumBytes(model.files) + runtime;
}

export function modelsDir(): string {
  return path.resolve(
    process.env.TRANSLATION_MODELS_DIR || path.join(resolveSharedDataDir(), 'translation-models'),
  );
}

/** Where a model file lives on disk: `<dir>/<repo>/<path>`, the layout Transformers.js reads. */
export function localPath(file: Pick<ModelFile, 'repo' | 'path'>): string {
  return path.join(modelsDir(), ...file.repo.split('/'), ...file.path.split('/'));
}

export const llamaDir = () => path.join(modelsDir(), 'llama.cpp', LLAMA_BUILD);

/** The host can turn local translation off (for a small server, or to save the disk). */
export function localTranslationEnabled(): boolean {
  return process.env.LOCAL_TRANSLATION?.trim().toLowerCase() !== 'off';
}

// ---------------------------------------------------------------------------------------
// The reader's choice: which model, and where llama.cpp runs it.

export interface LocalConfig {
  activeModel: TranslationModelId;
  accelerator: TranslationAccelerator;
}

const DEFAULT_CONFIG: LocalConfig = { activeModel: 'fugumt-fp32', accelerator: 'auto' };
let config: LocalConfig | null = null;

const configPath = () => path.join(modelsDir(), 'config.json');

export async function readConfig(): Promise<LocalConfig> {
  if (config) return config;
  let saved: Partial<Record<keyof LocalConfig, unknown>> = {};
  try {
    saved = JSON.parse(await fs.readFile(configPath(), 'utf8')) as typeof saved;
  } catch {
    // Missing or unreadable: the defaults.
  }
  const model = translationModelIdSchema.safeParse(saved.activeModel);
  const accelerator = translationAcceleratorSchema.safeParse(saved.accelerator);
  config = {
    activeModel:
      model.success && availableModels().some((entry) => entry.id === model.data)
        ? model.data
        : DEFAULT_CONFIG.activeModel,
    accelerator: accelerator.success ? accelerator.data : DEFAULT_CONFIG.accelerator,
  };
  return config;
}

/** Saves the choice whole: written beside it, then moved over it. */
export async function writeConfig(patch: Partial<LocalConfig>): Promise<LocalConfig> {
  const next = { ...(await readConfig()), ...patch };
  await fs.mkdir(modelsDir(), { recursive: true });
  const temporary = `${configPath()}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(next, null, 2));
    await fs.rename(temporary, configPath());
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  config = next;
  return next;
}

/**
 * The model that suits this computer: the 7B where the GPU holds it, the 1.8B on a smaller
 * GPU, PLaMo on the CPU with room for it, and FuguMT on anything else.
 */
export function recommendModel(
  ramBytes: number,
  gpus: ReadonlyArray<{ vramBytes: number }>,
  llamaSupported = llamaAsset() !== null,
): TranslationModelId {
  if (!llamaSupported) return 'fugumt-fp32';
  const GiB = 1024 ** 3;
  const vram = Math.max(0, ...gpus.map((gpu) => gpu.vramBytes));
  if (vram >= 6 * GiB) return 'hy-mt3-7b';
  if (vram >= 2 * GiB) return 'hy-mt3-1.8b';
  if (ramBytes >= 8 * GiB) return 'plamo-3-translate-0.8b';
  return 'fugumt-fp32';
}

// ---------------------------------------------------------------------------------------
// Downloads.

export type ModelsState =
  | { state: 'missing' }
  | { state: 'downloading'; downloaded: number; total: number }
  | { state: 'ready' }
  | { state: 'error'; message: string };

interface Download {
  model: TranslationModelId;
  promise: Promise<void>;
  downloaded: number;
  total: number;
}

let download: Download | null = null;
let lastError: { model: TranslationModelId; message: string } | null = null;
/** Models whose files were found or fetched whole since the server started. */
const verified = new Set<string>();
let llamaServerPath: string | null = null;

/** A download stalls out after a minute without a byte, and is tried this many times. */
const STALL_MS = 60_000;
const DOWNLOAD_ATTEMPTS = 4;

class ChecksumError extends Error {}

async function hasFile(file: ModelFile): Promise<boolean> {
  try {
    return (await fs.stat(localPath(file))).size === file.bytes;
  } catch {
    return false;
  }
}

async function hashInto(file: string, hash: Hash): Promise<number> {
  let bytes = 0;
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return bytes;
}

/**
 * One attempt at `url`: picks up a `.partial` left by an earlier one where the host serves
 * ranges, checks the size and hash, then moves the file into place. `onProgress` gets the
 * bytes of this file so far.
 */
async function fetchOnce(
  url: string,
  target: string,
  expected: { bytes: number; sha256: string },
  onProgress: (bytes: number) => void,
): Promise<void> {
  const partial = `${target}.partial`;
  let hash = createHash('sha256');
  let have = 0;
  const size = await fs
    .stat(partial)
    .then((stat) => stat.size)
    .catch(() => 0);
  if (size > 0 && size < expected.bytes) have = await hashInto(partial, hash);
  else if (size) await fs.rm(partial, { force: true });

  const controller = new AbortController();
  let stall = setTimeout(() => controller.abort(), STALL_MS);
  const alive = () => {
    clearTimeout(stall);
    stall = setTimeout(() => controller.abort(), STALL_MS);
  };
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      ...(have ? { headers: { Range: `bytes=${have}-` } } : {}),
    });
    if (have && response.status !== 206) {
      // The host sent the whole file: start over.
      hash = createHash('sha256');
      have = 0;
    }
    if (!response.ok || !response.body) {
      const error = new Error(`The model download failed (HTTP ${response.status})`);
      if (response.status < 500) Object.assign(error, { final: true });
      throw error;
    }
    let received = have;
    onProgress(received);
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (received > expected.bytes)
          return done(new ChecksumError('A model file was larger than expected'));
        alive();
        hash.update(chunk);
        onProgress(received);
        done(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body as never),
      counter,
      createWriteStream(partial, { flags: have ? 'a' : 'w' }),
    );
    if (received !== expected.bytes || hash.digest('hex') !== expected.sha256) {
      throw new ChecksumError("A downloaded model file didn't match its checksum");
    }
    await fs.rename(partial, target);
  } finally {
    clearTimeout(stall);
  }
}

/** Downloads one checked file, resuming after a dropped connection; nothing is kept that
 * doesn't match. */
export async function fetchVerified(
  url: string,
  target: string,
  expected: { bytes: number; sha256: string },
  onProgress: (bytes: number) => void,
): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchOnce(url, target, expected, onProgress);
    } catch (error) {
      const final =
        error instanceof ChecksumError ||
        (error as { final?: boolean }).final === true ||
        attempt >= DOWNLOAD_ATTEMPTS;
      if (final) {
        await fs.rm(`${target}.partial`, { force: true });
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
}

async function findFile(dir: string, name: string): Promise<string | null> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile() && entry.name === name) return path.join(dir, entry.name);
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = await findFile(path.join(dir, entry.name), name);
    if (found) return found;
  }
  return null;
}

/** The unpacked `llama-server`, or null when the runtime isn't here. */
export async function findLlamaServer(): Promise<string | null> {
  if (llamaServerPath) return llamaServerPath;
  const name = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  llamaServerPath = await findFile(llamaDir(), name);
  return llamaServerPath;
}

/** Downloads llama.cpp's release archive, checks it, and unpacks it beside the models. */
async function installLlama(onProgress: (bytes: number) => void): Promise<void> {
  const asset = llamaAsset();
  if (!asset) throw new Error('llama.cpp has no build for this computer');
  const archive = path.join(modelsDir(), 'llama.cpp', asset.file);
  await fetchVerified(
    `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_BUILD}/${asset.file}`,
    archive,
    asset,
    onProgress,
  );
  const unpacking = `${llamaDir()}.partial`;
  await fs.rm(unpacking, { recursive: true, force: true });
  try {
    await unpack(archive, unpacking);
    await fs.rm(llamaDir(), { recursive: true, force: true });
    await fs.rename(unpacking, llamaDir());
  } finally {
    await fs.rm(unpacking, { recursive: true, force: true });
    await fs.rm(archive, { force: true });
  }
  llamaServerPath = null;
  if (!(await findLlamaServer())) throw new Error("llama.cpp's archive had no llama-server");
}

async function downloadAll(model: TranslationModel, state: Download): Promise<void> {
  const missing: ModelFile[] = [];
  for (const file of [...BASE_FILES, ...model.files])
    if (!(await hasFile(file))) missing.push(file);
  const runtime = model.runtime === 'llama' && !(await findLlamaServer());
  state.total = sumBytes(missing) + (runtime ? (llamaAsset()?.bytes ?? 0) : 0);
  let done = 0;
  for (const file of missing) {
    await fetchVerified(
      `${HUB}/${file.repo}/resolve/${file.revision}/${file.path}`,
      localPath(file),
      file,
      (bytes) => {
        state.downloaded = done + bytes;
      },
    );
    done += file.bytes;
  }
  if (runtime) {
    await installLlama((bytes) => {
      state.downloaded = done + bytes;
    });
  }
  verified.add(model.id);
  await removeRetiredModels();
}

/** Best effort: a leftover only costs disk space. */
async function removeRetiredModels(): Promise<void> {
  for (const repo of RETIRED_REPOS) {
    await fs
      .rm(path.join(modelsDir(), ...repo.split('/')), { recursive: true, force: true })
      .catch(() => undefined);
  }
  for (const file of RETIRED_FILES) {
    await fs.rm(localPath(file), { force: true }).catch(() => undefined);
  }
}

/**
 * Starts downloading `id` if it isn't here or on its way; resolves when it is ready. One
 * model downloads at a time.
 */
export function ensureModels(id: TranslationModelId): Promise<void> {
  if (verified.has(id)) return Promise.resolve();
  if (download) {
    if (download.model === id) return download.promise;
    return Promise.reject(
      new AppError('Another translation model is downloading', 409, 'ConflictError'),
    );
  }
  const state: Download = { model: id, promise: Promise.resolve(), downloaded: 0, total: 0 };
  lastError = null;
  state.promise = downloadAll(modelById(id), state)
    .catch((error: unknown) => {
      lastError = {
        model: id,
        message: error instanceof Error ? error.message : 'The model download failed',
      };
      throw error;
    })
    .finally(() => {
      if (download === state) download = null;
    });
  download = state;
  return state.promise;
}

export async function modelsState(id: TranslationModelId): Promise<ModelsState> {
  if (verified.has(id)) return { state: 'ready' };
  if (download?.model === id) {
    return {
      state: 'downloading',
      downloaded: download.downloaded,
      total: download.total || modelSize(modelById(id)),
    };
  }
  const model = modelById(id);
  const present = await Promise.all([...BASE_FILES, ...model.files].map(hasFile));
  const runtime = model.runtime !== 'llama' || (await findLlamaServer()) !== null;
  if (present.every(Boolean) && runtime) {
    verified.add(id);
    void removeRetiredModels();
    return { state: 'ready' };
  }
  if (lastError?.model === id) return { state: 'error', message: lastError.message };
  return { state: 'missing' };
}

/** Deletes a file, then its folders up to the models folder once they are empty. */
async function removeFile(file: Pick<ModelFile, 'repo' | 'path'>): Promise<void> {
  const target = localPath(file);
  await fs.rm(target, { force: true });
  await fs.rm(`${target}.partial`, { force: true });
  for (let dir = path.dirname(target); dir.startsWith(modelsDir() + path.sep);) {
    const removed = await fs.rmdir(dir).then(
      () => true,
      () => false,
    );
    if (!removed) break;
    dir = path.dirname(dir);
  }
}

/**
 * Deletes one model's own files, or (without `id`) everything: the OCR models, every
 * translator and llama.cpp, back to not installed. Refused while a download runs: it would
 * only write them again.
 */
export async function removeModels(id?: TranslationModelId): Promise<void> {
  if (download) {
    throw new AppError('The translation models are still downloading', 409, 'ConflictError');
  }
  lastError = null;
  if (id) {
    verified.delete(id);
    for (const file of modelById(id).files) await removeFile(file);
    return;
  }
  verified.clear();
  llamaServerPath = null;
  const repos = new Set(
    [...BASE_FILES, ...TRANSLATION_MODELS.flatMap((model) => model.files)].map((f) => f.repo),
  );
  for (const repo of repos) {
    await fs.rm(path.join(modelsDir(), ...repo.split('/')), { recursive: true, force: true });
    // The owner's folder too, once nothing else of theirs is in it.
    await fs.rmdir(path.join(modelsDir(), repo.split('/')[0])).catch(() => undefined);
  }
  await fs.rm(path.join(modelsDir(), 'llama.cpp'), { recursive: true, force: true });
  await removeRetiredModels();
}

/** The model downloading now, if any. */
export const currentDownload = () =>
  download && { model: download.model, downloaded: download.downloaded, total: download.total };

/** For tests. */
export function resetModelsState(): void {
  download = null;
  lastError = null;
  verified.clear();
  config = null;
  llamaServerPath = null;
}
