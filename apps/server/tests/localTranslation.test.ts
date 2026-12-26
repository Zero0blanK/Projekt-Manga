import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import localTranslation, {
  detokenise,
  isDegenerate,
  isLikelySfx,
  parseNumbered,
  prepareForTranslation,
  tidyRecognisedText,
  tidyTranslation,
} from '../src/services/localTranslation.service.js';
import {
  BASE_FILES,
  ensureModels,
  localPath,
  modelById,
  modelsState,
  readConfig,
  recommendModel,
  resetModelsState,
} from '../src/services/translationModels.service.js';
import { resetTranslateState } from '../src/services/translate.service.js';

// A 1×1 PNG: an image as far as the signature check goes. The models themselves are faked.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
).toString('base64');

let modelsDir = '';

beforeEach(async () => {
  process.env.LOCAL_TRANSLATION = 'on';
  modelsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-models-'));
  process.env.TRANSLATION_MODELS_DIR = modelsDir;
  resetModelsState();
  resetTranslateState();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.TRANSLATION_MODELS_DIR;
  await fs.rm(modelsDir, { recursive: true, force: true });
});

describe("manga-ocr's output", () => {
  it('is tidied as manga-ocr does: no spaces, ASCII made full-width', () => {
    expect(tidyRecognisedText('ちょっと 待って!')).toBe('ちょっと待って！');
    expect(tidyRecognisedText('え…?')).toBe('え．．．？');
  });

  it('leaves out the special tokens', () => {
    const vocab = ['[PAD]', '[UNK]', '[CLS]', '[SEP]', '<unused0>', '猫', 'で', 'す'];
    expect(detokenise([5, 6, 4, 7, 0], vocab)).toBe('猫です');
  });
});

describe('local translation', () => {
  it('reads bubbles and translates them to English on this server', async () => {
    const read = vi.spyOn(localTranslation, 'read').mockResolvedValue(['猫です']);
    const translate = vi.spyOn(localTranslation, 'translate').mockResolvedValue(['A cat']);

    const status = await request(app).get('/api/translate/status');
    expect(status.body.data).toMatchObject({ enabled: true, provider: 'local', origin: 'local' });

    const texts = await request(app)
      .post('/api/translate/read')
      .send({ images: [PNG] });
    expect(texts.status).toBe(200);
    expect(texts.body.data).toEqual({ texts: ['猫です'] });
    expect(read).toHaveBeenCalledTimes(1);

    const english = await request(app)
      .post('/api/translate')
      .send({ texts: ['猫です'], target: 'en' });
    expect(english.body.data).toEqual({ translations: ['A cat'] });
    expect(translate).toHaveBeenCalledWith(['猫です'], 'en', []);
  });

  it('is English only, and says where other languages come from', async () => {
    const res = await request(app)
      .post('/api/translate')
      .send({ texts: ['猫です'], target: 'es' });
    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/English only/);
  });

  it('refuses anything that is not an image', async () => {
    const res = await request(app)
      .post('/api/translate/read')
      .send({ images: [Buffer.from('not an image').toString('base64')] });
    expect(res.status).toBe(400);
  });

  it('answers 503 while the models are missing without starting an implicit download', async () => {
    const fetchMock = vi.fn(() => new Promise<Response>(() => undefined));
    vi.stubGlobal('fetch', fetchMock);
    const res = await request(app)
      .post('/api/translate/read')
      .send({ images: [PNG] });
    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/not installed/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await modelsState('fugumt-fp32')).state).toBe('missing');

    const dl = await request(app).post('/api/translate/local/download').send({});
    expect(dl.status).toBe(200);
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining(`/${BASE_FILES[0].repo}/resolve/${BASE_FILES[0].revision}/`),
        expect.anything(),
      ),
    );
    expect((await modelsState('fugumt-fp32')).state).toBe('downloading');
  });

  it('keeps no file that does not match its checksum', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('tampered', { status: 200 })),
    );
    await expect(ensureModels('fugumt-fp32')).rejects.toThrow(/checksum/);
    expect(await modelsState('fugumt-fp32')).toEqual({
      state: 'error',
      message: "A downloaded model file didn't match its checksum",
    });
    const left = await fs.readdir(modelsDir, { recursive: true });
    expect(left.filter((entry) => String(entry).endsWith('.onnx'))).toEqual([]);
  });

  it('deletes the downloaded models, back to not installed', async () => {
    // A partial set on disk stands in for the models: each repository's folder exists.
    for (const file of BASE_FILES) {
      const dir = path.join(modelsDir, ...file.repo.split('/'));
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'leftover.bin'), 'x');
    }
    const res = await request(app).delete('/api/translate/local');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ enabled: true, state: 'missing' });
    expect(await fs.readdir(modelsDir)).toEqual([]);
  });

  it('will not delete the models while they are downloading', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => undefined)),
    );
    void ensureModels('fugumt-fp32').catch(() => undefined);
    expect((await modelsState('fugumt-fp32')).state).toBe('downloading');
    const res = await request(app).delete('/api/translate/local');
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/still downloading/);
  });

  it('can be turned off by the host', async () => {
    process.env.LOCAL_TRANSLATION = 'off';
    expect((await request(app).get('/api/translate/local')).body.data).toEqual({
      enabled: false,
    });
    const res = await request(app)
      .post('/api/translate/read')
      .send({ images: [PNG] });
    expect(res.status).toBe(503);
  });
});

describe('around the translator', () => {
  it("gives it manga-ocr's text with ordinary punctuation", () => {
    expect(prepareForTranslation('ちょっと待って！')).toBe('ちょっと待って!');
    expect(prepareForTranslation('え．．．？')).toBe('え…?');
    expect(prepareForTranslation('おー赤神  これから')).toBe('おー赤神 これから');
  });

  it('evens out drawn-out vowels, piled-up marks and a spoken ending', () => {
    expect(prepareForTranslation('えーーーっ！！？')).toBe('えーっ?');
    expect(prepareForTranslation('なにィ〜〜！！！')).toBe('なにィー!');
    expect(prepareForTranslation('だって好きだもん！')).toBe('だって好きなんだ!');
    // A clean line is left as it is.
    expect(prepareForTranslation('昨日のこと、まだ怒っているのか?')).toBe(
      '昨日のこと、まだ怒っているのか?',
    );
  });

  it('capitalises what it writes in lower case', () => {
    expect(tidyTranslation("wait a minute! you can't run. i see")).toBe(
      "Wait a minute! You can't run. I see",
    );
    expect(tidyTranslation('Thank you.')).toBe('Thank you.');
    expect(tidyTranslation('<unk> what , really ?')).toBe('What, really?');
  });
});

describe('choosing the model', () => {
  it('starts on FuguMT, and saves the choice and where it runs', async () => {
    const before = await request(app).get('/api/translate/local');
    expect(before.body.data).toMatchObject({
      activeModel: 'fugumt-fp32',
      accelerator: 'auto',
      targets: ['en'],
    });
    expect(before.body.data.models.map((model: { id: string }) => model.id)).toContain(
      'fugumt-fp32',
    );

    const res = await request(app)
      .put('/api/translate/local/config')
      .send({ model: 'hy-mt3-7b', accelerator: 'cpu' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ activeModel: 'hy-mt3-7b', accelerator: 'cpu' });
    expect(res.body.data.targets).toContain('es');

    resetModelsState();
    expect(await readConfig()).toEqual({ activeModel: 'hy-mt3-7b', accelerator: 'cpu' });
    expect((await request(app).put('/api/translate/local/config').send({})).status).toBe(400);
  });

  it('gives a page-reading model the whole page and its context, cached as a page', async () => {
    await request(app).put('/api/translate/local/config').send({ model: 'hy-mt3-1.8b' });
    const translate = vi
      .spyOn(localTranslation, 'translate')
      .mockImplementation(async (texts) => texts.map((text) => `ES(${text})`));
    const page = { texts: ['猫です', '猫です'], target: 'es', context: ['前のページ'] };
    const first = await request(app).post('/api/translate').send(page);
    expect(first.body.data.translations).toEqual(['ES(猫です)', 'ES(猫です)']);
    // Not de-duplicated: the model reads both lines in their places.
    expect(translate).toHaveBeenCalledWith(['猫です', '猫です'], 'es', ['前のページ']);
    await request(app).post('/api/translate').send(page);
    expect(translate).toHaveBeenCalledTimes(1);
    await request(app)
      .post('/api/translate')
      .send({ ...page, context: ['別のページ'] });
    expect(translate).toHaveBeenCalledTimes(2);
  });

  it('names the model when it is English only', async () => {
    const res = await request(app)
      .post('/api/translate')
      .send({ texts: ['猫です'], target: 'de' });
    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/FuguMT translates into English only/);
  });

  it('deletes one model and keeps the rest', async () => {
    const plamo = modelById('plamo-3-translate-0.8b').files[0];
    for (const file of [BASE_FILES[0], plamo]) {
      await fs.mkdir(path.dirname(localPath(file)), { recursive: true });
      await fs.writeFile(localPath(file), 'x');
    }
    const res = await request(app).delete('/api/translate/local?model=plamo-3-translate-0.8b');
    expect(res.status).toBe(200);
    await expect(fs.stat(localPath(plamo))).rejects.toThrow();
    await expect(fs.stat(localPath(BASE_FILES[0]))).resolves.toBeTruthy();
    // Its empty folders go too.
    expect(await fs.readdir(modelsDir)).not.toContain('pfnet');
  });

  it('downloads one model at a time', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => undefined)),
    );
    void ensureModels('fugumt-fp32').catch(() => undefined);
    const res = await request(app)
      .post('/api/translate/local/download')
      .send({ model: 'hy-mt3-1.8b' });
    expect(res.status).toBe(409);
  });

  it('recommends a model for the memory and GPU at hand', () => {
    const GiB = 1024 ** 3;
    expect(recommendModel(32 * GiB, [{ vramBytes: 12 * GiB }], true)).toBe('hy-mt3-7b');
    expect(recommendModel(16 * GiB, [{ vramBytes: 4 * GiB }], true)).toBe('hy-mt3-1.8b');
    expect(recommendModel(16 * GiB, [], true)).toBe('plamo-3-translate-0.8b');
    expect(recommendModel(4 * GiB, [], true)).toBe('fugumt-fp32');
    expect(recommendModel(64 * GiB, [{ vramBytes: 24 * GiB }], false)).toBe('fugumt-fp32');
  });
});

describe('reading a model answer', () => {
  it('takes numbered lines, without markdown, and only the numbers asked for', () => {
    const found = parseNumbered(
      "Here you go:\n[1] Wait!\n**[2]** Don't go.\n- [3]: **Why?**\n[9] extra\n[2] again",
      3,
    );
    expect([...found.entries()]).toEqual([
      [1, 'Wait!'],
      [2, "Don't go."],
      [3, 'Why?'],
    ]);
    expect(parseNumbered('[1]\n[2] Yes', 2).has(1)).toBe(false);
  });
});

describe('sound effects', () => {
  it('leaves out punctuation-only lines and sound effects outside bubbles', () => {
    expect(isLikelySfx('……！？', false)).toBe(true);
    expect(isLikelySfx('ドン', true)).toBe(true);
    expect(isLikelySfx('ゴゴゴゴ', true)).toBe(true);
    expect(isLikelySfx('ザワザワザワ', true)).toBe(true);
    // Speech in a bubble is always translated; so is narration.
    expect(isLikelySfx('ドン', false)).toBe(false);
    expect(isLikelySfx('ははは', false)).toBe(false);
    expect(isLikelySfx('その頃、東京では', true)).toBe(false);
  });
});

describe('noise from sound effects', () => {
  it('drops a translation that is mostly repetition or far too long', () => {
    expect(
      isDegenerate('ゲゲッ', 'Ge ge e ge! Geh geo ge go geoo ge Eh e! E e e! E goe E e ge go'),
    ).toBe(true);
    expect(isDegenerate('ア', 'a'.repeat(80))).toBe(true);
    expect(isDegenerate('おー赤神', 'Hey, Akagami! Look at the track and field girls too!')).toBe(
      false,
    );
    // The Japanese echoed back is no translation; Chinese is.
    expect(isDegenerate('なにそれ', 'なにそれ')).toBe(true);
    expect(isDegenerate('なにそれ', '那是什么？')).toBe(false);
  });
});
