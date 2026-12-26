import fs from 'node:fs/promises';
import os from 'node:os';
import type {
  LocalTranslationConfigBody,
  TranslateTarget,
  TranslationModelId,
} from '@projekt-manga/schemas';
import { AppError, ServiceUnavailableError, ValidationError } from '../utils/customErrors.js';
import { detectRasterImageType } from '../utils/imageContent.js';
import {
  BASE_FILES,
  MANGA_OCR_REPO,
  MANGA_OCR_VOCAB_REPO,
  TRANSLATOR_REPO,
  TRANSLATION_MODELS,
  availableModels,
  currentDownload,
  ensureModels,
  localPath,
  localTranslationEnabled,
  modelById,
  modelSize,
  modelsDir,
  modelsState,
  readConfig,
  recommendModel,
  removeModels,
  writeConfig,
  type LocalConfig,
  type TranslationModel,
} from './translationModels.service.js';
import { detectText, placeText, releaseDetector } from './textDetection.service.js';
import {
  chat,
  listDevices,
  MIN_CONTEXT,
  stopLlama,
  type ChatMessage,
} from './llamaRuntime.service.js';

/**
 * Local page translation, on this server: the detector finds the text on a page, manga-ocr
 * reads the Japanese, and the model picked in Settings translates it. Nothing leaves the
 * server. The models download on first use (translationModels.service.ts).
 *
 * manga-ocr runs on ONNX Runtime directly (a vision encoder, then a character decoder
 * stepped greedily: bubbles are short). FuguMT runs through Transformers.js, one line at a
 * time: it can't take a page's context. The GGUF models run in llama.cpp's llama-server
 * (llamaRuntime.service.ts) and read the page as a whole. Libraries are imported on first
 * use, so a server that never translates doesn't load them. One job runs at a time:
 * inference already uses every core.
 */

/** manga-ocr's ViT input, and the decoder's start/end tokens (its generation config). */
const IMAGE_SIZE = 224;
const DECODER_START = 2;
const END_OF_TEXT = 3;
const MAX_TOKENS = 300;
const MAX_IMAGE_PIXELS = 4096 * 4096;

type Ort = typeof import('onnxruntime-node');
type Session = import('onnxruntime-node').InferenceSession;

interface MangaOcr {
  ort: Ort;
  encoder: Session;
  decoder: Session;
  vocab: string[];
}

type Translator = (
  text: string,
  options: Record<string, unknown>,
) => Promise<Array<{ translation_text?: string }>>;

const MAX_QUEUE_DEPTH = 8;
let ocrModel: Promise<MangaOcr> | null = null;
let translator: Promise<Translator> | null = null;
let queue: Promise<unknown> = Promise.resolve();
let queuedJobs = 0;

/** Runs `work` after everything already queued, bounded by depth and caller cancellation. */
function serially<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new ServiceUnavailableError('Translation request was cancelled'));
  }
  if (queuedJobs >= MAX_QUEUE_DEPTH) {
    return Promise.reject(
      new ServiceUnavailableError('Local translation queue is full — please try again shortly'),
    );
  }
  queuedJobs++;
  const run = queue.then(
    async () => {
      try {
        if (signal?.aborted) {
          throw new ServiceUnavailableError('Translation request was cancelled');
        }
        return await work();
      } finally {
        queuedJobs = Math.max(0, queuedJobs - 1);
      }
    },
    async () => {
      try {
        if (signal?.aborted) {
          throw new ServiceUnavailableError('Translation request was cancelled');
        }
        return await work();
      } finally {
        queuedJobs = Math.max(0, queuedJobs - 1);
      }
    },
  );
  queue = run.catch(() => undefined);
  return run;
}

const fileOf = (repo: string, file: string) =>
  localPath(
    [...BASE_FILES, ...TRANSLATION_MODELS.flatMap((model) => model.files)].find(
      (entry) => entry.repo === repo && entry.path === file,
    )!,
  );

function loadOcr(): Promise<MangaOcr> {
  ocrModel ??= (async () => {
    const ort = (await import('onnxruntime-node')) as unknown as Ort;
    const options = { graphOptimizationLevel: 'all' as const };
    const [encoder, decoder, vocab] = await Promise.all([
      ort.InferenceSession.create(
        fileOf(MANGA_OCR_REPO, 'onnx/encoder_model_quantized.onnx'),
        options,
      ),
      ort.InferenceSession.create(
        fileOf(MANGA_OCR_REPO, 'onnx/decoder_model_quantized.onnx'),
        options,
      ),
      fs.readFile(fileOf(MANGA_OCR_VOCAB_REPO, 'vocab.txt'), 'utf8'),
    ]);
    return { ort, encoder, decoder, vocab: vocab.split(/\r?\n/) };
  })().catch((error) => {
    ocrModel = null;
    throw error;
  });
  return ocrModel;
}

function loadTranslator(): Promise<Translator> {
  translator ??= (async () => {
    const { pipeline, env } = await import('@huggingface/transformers');
    // Only the files downloaded and checked here: never a fetch of its own.
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.localModelPath = `${modelsDir()}/`;
    const translate = await pipeline('translation', TRANSLATOR_REPO, { dtype: 'fp32' });
    return translate as unknown as Translator;
  })().catch((error) => {
    translator = null;
    throw error;
  });
  return translator;
}

/** Lets go of FuguMT, before its files are deleted or another model takes over. */
async function releaseTranslator(): Promise<void> {
  const translate = (await translator?.catch(() => null)) as
    (Translator & { dispose?: () => Promise<void> }) | null | undefined;
  translator = null;
  await translate?.dispose?.().catch(() => undefined);
}

/** The ViT input: greyscale (as manga-ocr reads), resized to 224², scaled to [-1, 1]. */
async function pixelValues(image: Buffer): Promise<Float32Array> {
  const sharp = (await import('sharp')).default;
  const { data } = await sharp(image, { limitInputPixels: MAX_IMAGE_PIXELS })
    .grayscale()
    .resize(IMAGE_SIZE, IMAGE_SIZE, { fit: 'fill', kernel: 'linear' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const plane = IMAGE_SIZE * IMAGE_SIZE;
  const pixels = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const value = data[i] / 127.5 - 1;
    pixels[i] = value;
    pixels[i + plane] = value;
    pixels[i + 2 * plane] = value;
  }
  return pixels;
}

/** manga-ocr's own clean-up: no spaces, and ASCII punctuation and digits made full-width. */
export function tidyRecognisedText(raw: string): string {
  return raw
    .replace(/\s+/g, '')
    .replace(/…/g, '...')
    .replace(/[・.]{2,}/g, (dots) => '.'.repeat(dots.length))
    .replace(/[!-~]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 0xfee0));
}

/** The decoder's vocabulary tokens for `ids`, without the special ones. */
export function detokenise(ids: readonly number[], vocab: readonly string[]): string {
  return ids
    .map((id) => vocab[id] ?? '')
    .filter((token) => token && !/^\[[A-Z]+\]$/.test(token) && !/^<unused\d+>$/.test(token))
    .map((token) => token.replace(/^##/, ''))
    .join('');
}

async function recognise(model: MangaOcr, image: Buffer): Promise<string> {
  const { ort, encoder, decoder, vocab } = model;
  const input = new ort.Tensor('float32', await pixelValues(image), [1, 3, IMAGE_SIZE, IMAGE_SIZE]);
  const { last_hidden_state: hidden } = await encoder.run({ pixel_values: input });
  const ids = [DECODER_START];
  for (let step = 0; step < MAX_TOKENS; step++) {
    const { logits } = await decoder.run({
      input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
      encoder_hidden_states: hidden,
    });
    const width = logits.dims[2];
    const scores = logits.data as Float32Array;
    const offset = (ids.length - 1) * width;
    let best = 0;
    for (let token = 1; token < width; token++) {
      if (scores[offset + token] > scores[offset + best]) best = token;
    }
    if (best === END_OF_TEXT) break;
    ids.push(best);
  }
  return tidyRecognisedText(detokenise(ids.slice(1), vocab));
}

function requireEnabled() {
  if (!localTranslationEnabled()) {
    throw new ServiceUnavailableError('Local translation is turned off on this server');
  }
}

/**
 * Requires the models to already be on disk. Model downloads are host-admin actions triggered
 * explicitly via `POST /api/translate/local/download` so ordinary reader requests cannot fill
 * the server disk with multi-gigabyte downloads.
 */
async function requireModels(id: TranslationModelId): Promise<void> {
  const state = await modelsState(id);
  if (state.state === 'ready') return;
  if (state.state === 'downloading' || currentDownload()) {
    const percent =
      state.state === 'downloading' && state.total > 0
        ? Math.floor((state.downloaded / state.total) * 100)
        : 0;
    const error = new ServiceUnavailableError(
      `The translation models are downloading (${percent}%). Try again when they finish.`,
    );
    error.code = 'TRANSLATION_MODELS_DOWNLOADING';
    throw error;
  }
  const error = new ServiceUnavailableError(
    'The local translation models are not installed yet. Download them from Settings first.',
  );
  error.code = 'TRANSLATION_MODELS_MISSING';
  throw error;
}

/** Strips sound-effect marks and punctuation, to see what words a line has. */
const wordsOf = (text: string) => text.replace(/[\s\p{P}\p{S}ーっッ〜～゛゜]/gu, '');

/**
 * Text that is a sound effect, not something said: a line of only punctuation ("……",
 * "！？"), or, outside a bubble, a short katakana word or a repeated one (ドン, ゴゴゴ,
 * ザワザワ). Left out before translating, so the art stays as drawn and the noise doesn't
 * reach the model as context. Kept narrow: speech in a bubble is always translated.
 */
export function isLikelySfx(text: string, free: boolean): boolean {
  const words = wordsOf(text);
  if (!words) return true;
  if (!free) return false;
  return /^[ァ-ヺ]{1,4}$/.test(words) || /^(.{1,3})\1{2,}$/u.test(words);
}

/**
 * A bubble's text as the translators read it best: manga-ocr writes ASCII punctuation in
 * full width (！？．), which is not how the text they learned from is written, and drags out
 * vowels and dots in ways that only add noise.
 */
export function prepareForTranslation(text: string): string {
  return text
    .replace(/[！-～]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/\.{2,}|・{2,}|…+/g, '…')
    .replace(/[ー〜~]{2,}/g, 'ー')
    .replace(/[!?]{2,}/g, (marks) => (marks.includes('?') ? '?' : '!'))
    .replace(/だもん([!?…]*)$/, 'なんだ$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** FuguMT writes in lower case and leaves its tokenizer's marks: tidied for reading. */
export function tidyTranslation(text: string): string {
  return text
    .replace(/<unk>/g, '')
    .replace(/\s+([,.!?…])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/\bi\b/g, 'I')
    .replace(
      /(^|[.!?…]\s+)([a-z])/g,
      (_, start: string, letter: string) => start + letter.toUpperCase(),
    );
}

/**
 * A translation that is mostly repetition, far longer than the Japanese it came from, or
 * the Japanese echoed back: what a sound effect or a misread scribble turns into ("ge ge e
 * ge ge…"). Better shown as the original art than as a block of noise.
 */
export function isDegenerate(source: string, translation: string): boolean {
  const words = translation.toLowerCase().match(/[a-z']+/g) ?? [];
  if (words.length >= 8 && new Set(words).size / words.length < 0.5) return true;
  const kana = translation.match(/[぀-ヿ]/g)?.length ?? 0;
  if (kana > 0 && kana >= translation.replace(/\s/g, '').length * 0.3) return true;
  return translation.length > source.length * 8 + 40;
}

export function decodeImages(images: readonly string[]): Buffer[] {
  return images.map((data) => {
    const bytes = Buffer.from(data, 'base64');
    if (!detectRasterImageType(bytes)) throw new ValidationError('A bubble image was not an image');
    return bytes;
  });
}

const LANGUAGE_NAMES: Record<TranslateTarget, string> = {
  en: 'English',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  it: 'Italian',
  pt: 'Portuguese',
  id: 'Indonesian',
  ru: 'Russian',
  zh: 'Simplified Chinese',
  ko: 'Korean',
};

/** `[1] …` lines from a model's answer, by number; markdown and stray marks dropped. */
export function parseNumbered(raw: string, count: number): Map<number, string> {
  const found = new Map<number, string>();
  for (const match of raw.matchAll(/^[ \t]*(?:[-*][ \t]*)?\**\[(\d+)\]\**[:.)]?[ \t]*(.*)$/gm)) {
    const index = Number(match[1]);
    const text = match[2].replace(/\*\*/g, '').trim();
    if (index >= 1 && index <= count && text && !found.has(index)) found.set(index, text);
  }
  return found;
}

/** Lines translated lately, so the next page's context comes with its translations. */
const recent = new Map<string, string>();
const RECENT_LIMIT = 500;
function rememberLine(source: string, translation: string) {
  if (!translation) return;
  recent.delete(source);
  recent.set(source, translation);
  if (recent.size > RECENT_LIMIT) recent.delete(recent.keys().next().value!);
}

/** A context big enough for the prompt and the answer, by a rough token count. */
const contextFor = (characters: number, answerTokens: number) =>
  Math.min(
    8192,
    2 ** Math.ceil(Math.log2(Math.max(MIN_CONTEXT, characters * 2 + answerTokens + 256))),
  );

async function translateWithFugu(texts: readonly string[]): Promise<string[]> {
  const translate = await loadTranslator();
  const out: string[] = [];
  for (const text of texts) {
    const [result] = await translate(prepareForTranslation(text), {
      no_repeat_ngram_size: 3,
      max_new_tokens: 256,
    });
    out.push(tidyTranslation(result?.translation_text ?? ''));
  }
  return out;
}

/** PLaMo translates line by line, with the lines before as earlier turns of the chat. */
async function translateWithPlamo(
  model: TranslationModel,
  accelerator: LocalConfig['accelerator'],
  lines: readonly string[],
  context: readonly string[],
): Promise<string[]> {
  const history: ChatMessage[] = [];
  for (const line of context) {
    const known = recent.get(line);
    if (known) history.push({ role: 'user', content: line }, { role: 'assistant', content: known });
  }
  const out: string[] = [];
  for (const line of lines) {
    const turns = history.slice(-8);
    const characters = turns.reduce((sum, turn) => sum + turn.content.length, line.length);
    const answer = await chat(
      model,
      accelerator,
      contextFor(characters, 256),
      [...turns, { role: 'user', content: line }],
      {
        max_tokens: 256,
        chat_template_kwargs: { source_lang: 'ja', target_lang: 'en' },
        stop: ['<|plamo:tag|>', '<|plamo:bos|>'],
      },
    );
    out.push(answer);
    history.push({ role: 'user', content: line }, { role: 'assistant', content: answer });
  }
  return out;
}

const singleLinePrompt = (line: string, language: string) =>
  `Translate the following text into ${language}. Note that you should only output the translated result without any additional explanation:\n\n${line}`;

/**
 * Hunyuan-MT reads the page as one numbered list, with the end of the previous page before
 * it for context; any line it leaves out is asked for on its own.
 */
async function translateWithHunyuan(
  model: TranslationModel,
  accelerator: LocalConfig['accelerator'],
  lines: readonly string[],
  context: readonly string[],
  target: TranslateTarget,
): Promise<string[]> {
  const language = LANGUAGE_NAMES[target];
  const one = (line: string) =>
    chat(
      model,
      accelerator,
      contextFor(line.length, 256),
      [{ role: 'user', content: singleLinePrompt(line, language) }],
      { max_tokens: 256 },
    );
  if (lines.length === 1 && context.length === 0) return [await one(lines[0])];

  const numbered = lines.map((line, index) => `[${index + 1}] ${line}`).join('\n');
  const background = context.length
    ? `Earlier lines on the previous page, for context only (do not translate them):\n${context.join('\n')}\n\n`
    : '';
  const prompt =
    `${background}Translate the numbered Japanese manga dialogue lines into concise, natural ${language} ` +
    `matching each speaker's tone. Keep pronouns consistent across lines. Output ONLY the lines ` +
    `[1]..[${lines.length}], one per line, as plain text without markdown or explanation:\n\n${numbered}`;
  const answerTokens = Math.min(2048, 48 * lines.length + 3 * prompt.length);
  const raw = await chat(
    model,
    accelerator,
    contextFor(prompt.length, answerTokens),
    [{ role: 'user', content: prompt }],
    { max_tokens: answerTokens },
  );
  const found = parseNumbered(raw, lines.length);
  const out: string[] = [];
  for (const [index, line] of lines.entries()) out.push(found.get(index + 1) ?? (await one(line)));
  return out;
}

const localTranslation = {
  async status() {
    if (!localTranslationEnabled()) return { enabled: false as const };
    const { activeModel, accelerator } = await readConfig();
    const active = modelById(activeModel);
    const gpus = await listDevices();
    const ramBytes = os.totalmem();
    const recommended = recommendModel(ramBytes, gpus);
    const downloading = currentDownload();
    const models = await Promise.all(
      availableModels().map(async (model) => ({
        id: model.id,
        name: model.name,
        size: modelSize(model),
        license: model.license,
        targets: model.targets,
        installed: (await modelsState(model.id)).state === 'ready',
        recommended: model.id === recommended,
        ...(downloading?.model === model.id
          ? { downloading: { downloaded: downloading.downloaded, total: downloading.total } }
          : {}),
      })),
    );
    return {
      enabled: true as const,
      ...(await modelsState(activeModel)),
      size: modelSize(active),
      targets: active.targets,
      activeModel,
      accelerator,
      models,
      hardware: { ramBytes, gpus },
    };
  },

  /** Starts (or joins) the download of `model`, else of the active one. */
  async download(model?: TranslationModelId) {
    requireEnabled();
    const id = model ?? (await readConfig()).activeModel;
    const running = currentDownload();
    if (running && running.model !== id) {
      throw new AppError('Another translation model is downloading', 409, 'ConflictError');
    }
    void ensureModels(id).catch(() => undefined);
    return this.status();
  },

  /** Picks the model, or where llama.cpp runs it; the running one stops between pages. */
  async configure(body: LocalTranslationConfigBody) {
    requireEnabled();
    await serially(async () => {
      const before = await readConfig();
      const after = await writeConfig({
        ...(body.model ? { activeModel: body.model } : {}),
        ...(body.accelerator ? { accelerator: body.accelerator } : {}),
      });
      if (before.activeModel !== after.activeModel || before.accelerator !== after.accelerator) {
        stopLlama();
      }
      if (modelById(after.activeModel).runtime !== 'onnx') await releaseTranslator();
    });
    return this.status();
  },

  /**
   * Deletes one model's files, or (without `model`) everything downloaded. Waits for any
   * page being read to finish, then lets go of what is loaded, so no file is in use while
   * it is deleted.
   */
  async remove(model?: TranslationModelId) {
    requireEnabled();
    await serially(async () => {
      if (!model || modelById(model).runtime === 'llama') stopLlama();
      if (!model || model === 'fugumt-fp32') await releaseTranslator();
      if (!model) {
        const ocr = await ocrModel?.catch(() => null);
        ocrModel = null;
        await ocr?.encoder.release().catch(() => undefined);
        await ocr?.decoder.release().catch(() => undefined);
        await releaseDetector();
      }
      await removeModels(model);
    });
    return this.status();
  },

  /**
   * The text on a whole page: found by the detector, each piece read by manga-ocr, with
   * where its translation goes as fractions of the page. Sound effects are left out.
   */
  async readPage(
    image: Buffer,
    signal?: AbortSignal,
  ): Promise<Array<{ text: string; x: number; y: number; w: number; h: number }>> {
    requireEnabled();
    await requireModels((await readConfig()).activeModel);
    return serially(async () => {
      const { width, height, boxes } = await detectText(image);
      if (!width || !height) return [];
      const model = await loadOcr();
      const sharp = (await import('sharp')).default;
      const page = sharp(image, { limitInputPixels: MAX_IMAGE_PIXELS }).rotate();
      const regions: Array<{ text: string; x: number; y: number; w: number; h: number }> = [];
      for (const { crops, place, free } of placeText(boxes, width, height)) {
        if (signal?.aborted) throw new ServiceUnavailableError('Translation request was cancelled');
        let text = '';
        for (const crop of crops) {
          if (signal?.aborted) {
            throw new ServiceUnavailableError('Translation request was cancelled');
          }
          const cropWidth = crop.x1 - crop.x0;
          const cropHeight = crop.y1 - crop.y0;
          if (cropWidth < 4 || cropHeight < 4) continue;
          const piece = await page
            .clone()
            .extract({ left: crop.x0, top: crop.y0, width: cropWidth, height: cropHeight })
            .png()
            .toBuffer();
          text += await recognise(model, piece);
        }
        if (!text || isLikelySfx(text, free)) continue;
        regions.push({
          text,
          x: place.x0 / width,
          y: place.y0 / height,
          w: (place.x1 - place.x0) / width,
          h: (place.y1 - place.y0) / height,
        });
      }
      return regions;
    }, signal);
  },

  /** The Japanese text in each bubble image, in the same order. */
  async read(images: readonly Buffer[], signal?: AbortSignal): Promise<string[]> {
    requireEnabled();
    await requireModels((await readConfig()).activeModel);
    return serially(async () => {
      const model = await loadOcr();
      const texts: string[] = [];
      for (const image of images) {
        if (signal?.aborted) throw new ServiceUnavailableError('Translation request was cancelled');
        texts.push(await recognise(model, image));
      }
      return texts;
    }, signal);
  },

  /** The active model, and whether it reads a page as a whole (and so uses context). */
  async activeModel(): Promise<{ id: TranslationModelId; pageAware: boolean }> {
    const { activeModel } = await readConfig();
    return { id: activeModel, pageAware: modelById(activeModel).runtime === 'llama' };
  },

  /** Japanese to `target`, by the active model; `context` is the previous page's end. */
  async translate(
    texts: readonly string[],
    target: TranslateTarget = 'en',
    context: readonly string[] = [],
  ): Promise<string[]> {
    requireEnabled();
    const config = await readConfig();
    const model = modelById(config.activeModel);
    if (!model.targets.includes(target)) {
      throw new ServiceUnavailableError(
        `${model.name} translates into English only. For other languages, pick Hunyuan-MT in Settings › Reader › Page translation, or add DeepL or LibreTranslate`,
      );
    }
    await requireModels(model.id);
    return serially(async () => {
      const lines = texts.map(prepareForTranslation);
      const before = context.map(prepareForTranslation);
      const out =
        model.runtime === 'onnx'
          ? await translateWithFugu(texts)
          : model.family === 'plamo'
            ? await translateWithPlamo(model, config.accelerator, lines, before)
            : await translateWithHunyuan(model, config.accelerator, lines, before, target);
      return out.map((translation, index) => {
        // Empty is dropped by the reader, which then shows the art under it unchanged.
        const kept = isDegenerate(texts[index], translation) ? '' : translation;
        rememberLine(lines[index], kept);
        return kept;
      });
    });
  },
};

export default localTranslation;
