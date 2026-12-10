import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const readPageText = vi.fn();
const readPageTextWith = vi.fn();
// The whole-page path hands the page to the server; the server is faked below.
const readPageTextOnServer = vi.fn(
  async (_url: string, read: (image: string) => Promise<unknown>) => read('page-base64'),
);
const translateTexts = vi.fn();
const api = vi.hoisted(() => ({
  localStatus: vi.fn(async (): Promise<unknown> => ({ enabled: false })),
  download: vi.fn(async () => ({})),
  readBubbles: vi.fn(),
  readPage: vi.fn(),
  getSaved: vi.fn(async (): Promise<{ pages: unknown[] }> => ({ pages: [] })),
  save: vi.fn(async () => ({})),
  visibility: vi.fn(async () => ({})),
  incognito: false,
}));
vi.mock('@/lib/incognito', () => ({ isAppIncognito: () => api.incognito }));
vi.mock('@/lib/page-ocr', async (original) => ({
  ...(await original<typeof import('@/lib/page-ocr')>()),
  readPageText: (url: string) => readPageText(url),
  readPageTextWith: (url: string, read: (images: string[]) => Promise<string[]>) =>
    readPageTextWith(url, read),
  readPageTextOnServer: (url: string, read: (image: string) => Promise<unknown>) =>
    readPageTextOnServer(url, read),
}));
vi.mock('@projekt-manga/api-client', () => {
  class ApiError extends Error {
    constructor(
      message: string,
      public status: number,
    ) {
      super(message);
    }
  }
  return {
    ApiError,
    getTranslateStatus: vi.fn(async () => ({ enabled: true, provider: 'libretranslate' })),
    translateTexts: (body: unknown) => translateTexts(body),
    getLocalTranslationStatus: () => api.localStatus(),
    downloadLocalTranslation: () => api.download(),
    readBubbleTexts: (body: unknown) => api.readBubbles(body),
    readPageRegions: (body: unknown) => api.readPage(body),
    getSavedTranslations: (query: unknown) => api.getSaved(query),
    savePageTranslation: (body: unknown) => api.save(body),
    setSavedTranslationVisibility: (body: unknown) => api.visibility(body),
  };
});

import { cleanText, findTextAreas, inReadingOrder } from '@/lib/page-ocr';
import {
  answerModelPrompt,
  bindPage,
  savedModelOf,
  translateAll,
  fitFontSize,
  pageTranslation,
  resetPageTranslations,
  showOriginal,
  translatePage,
  translateTargetFor,
  useModelPrompt,
} from '@/lib/page-translation';

afterEach(() => {
  resetPageTranslations();
  readPageText.mockReset();
  readPageTextWith.mockReset();
  translateTexts.mockReset();
  api.localStatus.mockReset().mockResolvedValue({ enabled: false });
  api.download.mockClear();
  api.readBubbles.mockReset();
  api.getSaved.mockReset().mockResolvedValue({ pages: [] });
  api.save.mockClear();
  api.visibility.mockClear();
  api.incognito = false;
  // A server from before it could find the text itself, unless a test says otherwise.
  api.readPage.mockReset().mockImplementation(async () => {
    const { ApiError } = await import('@projekt-manga/api-client');
    throw new (ApiError as unknown as new (message: string, status: number) => Error)(
      'Not found',
      404,
    );
  });
});

/** A synthetic scan: paper, with hatching, ellipses and glyph-like marks painted on. */
function scan(width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const set = (x: number, y: number, value: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const i = (y * width + x) * 4;
    data[i] = data[i + 1] = data[i + 2] = value;
  };
  return {
    data,
    width,
    height,
    hatch(x0: number, y0: number, x1: number, y1: number) {
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) if ((x + y) % 6 === 0) set(x, y, 0);
    },
    /** A white ellipse with a black outline. */
    bubble(cx: number, cy: number, rx: number, ry: number) {
      for (let y = cy - ry - 2; y <= cy + ry + 2; y++)
        for (let x = cx - rx - 2; x <= cx + rx + 2; x++) {
          const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
          if (d <= 1) set(x, y, 255);
          else if (d <= 1.08) set(x, y, 0);
        }
    },
    /** A column of glyph-sized marks: a vertical line of text. */
    column(x: number, y0: number, count: number, glyph = 8) {
      for (let n = 0; n < count; n++)
        for (let y = 0; y < glyph; y++)
          for (let dx = 0; dx < glyph; dx++)
            if (dx === 0 || y === 0 || dx === glyph - 1 || y === glyph - 1)
              set(x + dx, y0 + n * (glyph + 3) + y, 0);
    },
  };
}

describe('finding text on a page', () => {
  it('finds a bubble over hatching, and keeps the art outside it out of the reading', () => {
    const page = scan(300, 450);
    page.hatch(0, 0, 300, 450);
    page.bubble(150, 150, 60, 90);
    page.column(160, 90, 9);
    page.column(140, 90, 6);
    const areas = findTextAreas(page.data, page.width, page.height);
    expect(areas).toHaveLength(1);
    const [bubble] = areas;
    expect(bubble.kind).toBe('bubble');
    expect(bubble.box.x0).toBeGreaterThanOrEqual(88);
    expect(bubble.box.x1).toBeLessThanOrEqual(212);
    expect(bubble.keep(150, 150)).toBe(true);
    // A corner of the bounding box is hatching outside the ellipse.
    expect(bubble.keep(bubble.box.x0 + 1, bubble.box.y0 + 1)).toBe(false);
  });

  it('finds text running into the margin, by its glyphs in solid paper', () => {
    const page = scan(300, 450);
    page.hatch(20, 120, 280, 430);
    // Paper reaching the page's edge (a bubble cut off by it), so no closed bubble.
    page.column(240, 10, 8);
    page.column(225, 10, 5);
    const areas = findTextAreas(page.data, page.width, page.height);
    expect(areas.map((area) => area.kind)).toEqual(['loose']);
    expect(areas[0].box.x0).toBeLessThanOrEqual(225);
    expect(areas[0].box.y1).toBeLessThanOrEqual(120);
  });

  it('ignores an empty bubble, white art and hatching', () => {
    const page = scan(300, 450);
    page.hatch(0, 0, 300, 450);
    page.bubble(150, 220, 60, 60); // no text in it
    expect(findTextAreas(page.data, page.width, page.height)).toEqual([]);
  });
});

describe('cleaning up and laying out what OCR read', () => {
  it('drops spaces and stray Latin, and puts vertical punctuation right', () => {
    expect(cleanText('こ ん に ち は')).toBe('こんにちは');
    expect(cleanText('俺はまだ負けてないkklb')).toBe('俺はまだ負けてない');
    expect(cleanText('ありがとう本当に)助かった')).toBe('ありがとう本当に助かった');
    expect(cleanText('もう遅いよ:::ずっと')).toBe('もう遅いよ…ずっと');
    expect(cleanText('どうしてここにいるの7')).toBe('どうしてここにいるの？');
    // A digit that is part of the text stays.
    expect(cleanText('第2話')).toBe('第2話');
  });

  it('orders bubbles right to left within a row, rows top to bottom', () => {
    const at = (x: number, y: number) => ({ x, y, w: 0.1, h: 0.1 });
    expect(inReadingOrder([at(0.2, 0.03), at(0.6, 0.06), at(0.5, 0.5)])).toEqual([
      at(0.6, 0.06),
      at(0.2, 0.03),
      at(0.5, 0.5),
    ]);
  });

  it('reads a tall right-hand panel before the stacked panels on its left', () => {
    const tallRight = { x: 0.6, y: 0.1, w: 0.3, h: 0.8 };
    const topLeft = { x: 0.1, y: 0.1, w: 0.3, h: 0.3 };
    const bottomLeft = { x: 0.1, y: 0.6, w: 0.3, h: 0.3 };
    const footer = { x: 0.4, y: 0.95, w: 0.2, h: 0.04 };
    expect(inReadingOrder([bottomLeft, footer, topLeft, tallRight])).toEqual([
      tallRight,
      topLeft,
      bottomLeft,
      footer,
    ]);
  });

  it('sizes text to its box', () => {
    const short = fitFontSize('Hi', 0.2, 0.1, 1.5);
    const long = fitFontSize('A much longer line of dialogue here', 0.2, 0.1, 1.5);
    expect(short).toBeGreaterThan(long);
    expect(short).toBeLessThanOrEqual(0.1);
    expect(fitFontSize('x'.repeat(5000), 0.01, 0.01, 1)).toBe(0.008);
  });
});

describe('translating a page', () => {
  it('translates the regions, then switches between original and translation', async () => {
    readPageText.mockResolvedValue([
      { text: 'こんにちは', x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
      { text: 'ありがとう', x: 0.5, y: 0.5, w: 0.2, h: 0.2 },
    ]);
    translateTexts.mockResolvedValue({ translations: ['Hello', 'Thanks'] });
    await translatePage('page-1.png', translateTargetFor('French'));
    expect(translateTexts).toHaveBeenCalledWith({
      texts: ['こんにちは', 'ありがとう'],
      target: 'fr',
    });
    expect(pageTranslation('page-1.png')).toMatchObject({
      status: 'done',
      shown: true,
      regions: [{ text: 'Hello' }, { text: 'Thanks' }],
    });

    showOriginal('page-1.png');
    expect(pageTranslation('page-1.png')).toMatchObject({ status: 'done', shown: false });
    // Showing it again reuses the translation.
    await translatePage('page-1.png', 'fr');
    expect(translateTexts).toHaveBeenCalledTimes(1);
    expect(pageTranslation('page-1.png')).toMatchObject({ shown: true });
  });

  it('says so when there is nothing to translate or the server fails', async () => {
    readPageText.mockResolvedValue([]);
    await translatePage('blank.png', 'en');
    expect(pageTranslation('blank.png')).toEqual({
      status: 'error',
      message: 'No Japanese text was found on this page',
    });
    expect(translateTexts).not.toHaveBeenCalled();

    readPageText.mockResolvedValue([{ text: '猫です', x: 0, y: 0, w: 0.1, h: 0.1 }]);
    translateTexts.mockRejectedValue(new Error('Translation is not set up on this server'));
    await translatePage('cat.png', 'en');
    expect(pageTranslation('cat.png')).toEqual({
      status: 'error',
      message: 'Translation is not set up on this server',
    });
    expect(translateTargetFor('Klingon')).toBe('en');
  });

  it('asks before downloading the models, and reads here while they download', async () => {
    api.localStatus.mockResolvedValue({
      enabled: true,
      state: 'missing',
      size: 275_000_000,
      targets: ['en'],
    });
    readPageText.mockResolvedValue([{ text: '猫です', x: 0, y: 0, w: 0.1, h: 0.1 }]);
    translateTexts.mockResolvedValue({ translations: ['A cat'] });
    const prompt = renderHook(() => useModelPrompt());
    const first = translatePage('first.png', 'en');
    const second = translatePage('first-b.png', 'en');
    // One question for both pages, with the download's size.
    await vi.waitFor(() => expect(prompt.result.current).toEqual({ size: 275_000_000 }));
    expect(api.download).not.toHaveBeenCalled();
    act(() => answerModelPrompt(true));
    await Promise.all([first, second]);
    expect(prompt.result.current).toBeNull();
    expect(api.download).toHaveBeenCalledTimes(1);
    expect(readPageText).toHaveBeenCalledWith('first.png');
    prompt.unmount();

    api.localStatus.mockResolvedValue({ enabled: true, state: 'ready', size: 1, targets: ['en'] });
    // A server that can read bubbles but not yet find the text on a page itself.
    const { ApiError } = await import('@projekt-manga/api-client');
    api.readPage.mockRejectedValue(new ApiError('Not found', 404));
    api.readBubbles.mockResolvedValue({ texts: ['犬です'] });
    readPageTextWith.mockImplementation(async (_url, read) => {
      const [text] = await read(['png-base64']);
      return [{ text, x: 0, y: 0, w: 0.1, h: 0.1 }];
    });
    translateTexts.mockResolvedValue({ translations: ['A dog'] });
    await translatePage('second.png', 'en');
    expect(api.readBubbles).toHaveBeenCalledWith({ images: ['png-base64'] });
    expect(readPageText).toHaveBeenCalledTimes(2); // the two pages read here before the models were in
    expect(pageTranslation('second.png')).toMatchObject({ regions: [{ text: 'A dog' }] });
  });

  it('after "Not now", translates on this device and does not ask again', async () => {
    api.localStatus.mockResolvedValue({
      enabled: true,
      state: 'missing',
      size: 1,
      targets: ['en'],
    });
    readPageText.mockResolvedValue([{ text: '猫です', x: 0, y: 0, w: 0.1, h: 0.1 }]);
    translateTexts.mockResolvedValue({ translations: ['A cat'] });
    const prompt = renderHook(() => useModelPrompt());
    const first = translatePage('one.png', 'en');
    await vi.waitFor(() => expect(prompt.result.current).not.toBeNull());
    act(() => answerModelPrompt(false));
    await first;
    expect(pageTranslation('one.png')).toMatchObject({ status: 'done' });

    await translatePage('two.png', 'en');
    expect(prompt.result.current).toBeNull();
    expect(pageTranslation('two.png')).toMatchObject({ status: 'done' });
    expect(api.download).not.toHaveBeenCalled();
    prompt.unmount();
  });

  it('never downloads without asking, even where no one is there to ask', async () => {
    api.localStatus.mockResolvedValue({
      enabled: true,
      state: 'missing',
      size: 1,
      targets: ['en'],
    });
    readPageText.mockResolvedValue([{ text: '猫です', x: 0, y: 0, w: 0.1, h: 0.1 }]);
    translateTexts.mockResolvedValue({ translations: ['A cat'] });
    await translatePage('unasked.png', 'en');
    expect(pageTranslation('unasked.png')).toMatchObject({ status: 'done' });
    expect(api.download).not.toHaveBeenCalled();
  });

  it('reads here again on a server from before local translation', async () => {
    const { ApiError } = await import('@projekt-manga/api-client');
    api.localStatus.mockResolvedValue({ enabled: true, state: 'ready', size: 1, targets: ['en'] });
    readPageTextWith.mockRejectedValue(new ApiError('Not found', 404));
    readPageText.mockResolvedValue([{ text: '猫です', x: 0, y: 0, w: 0.1, h: 0.1 }]);
    translateTexts.mockResolvedValue({ translations: ['A cat'] });
    await translatePage('old-server.png', 'en');
    expect(readPageText).toHaveBeenCalledWith('old-server.png');
    expect(pageTranslation('old-server.png')).toMatchObject({ status: 'done' });
  });
});

describe('translating every page', () => {
  it('translates each page in turn and says how it went', async () => {
    readPageText.mockImplementation(async (url: string) =>
      url === 'blank.png' ? [] : [{ text: '猫です', x: 0, y: 0, w: 0.1, h: 0.1 }],
    );
    translateTexts.mockResolvedValue({ translations: ['A cat'] });
    const { translateAll } = await import('@/lib/page-translation');
    await translateAll(['one.png', 'blank.png', 'three.png'], 'en');
    expect(
      ['one.png', 'blank.png', 'three.png'].map((url) => pageTranslation(url)?.status),
    ).toEqual(['done', 'error', 'done']);
  });

  it('stops after the page in hand', async () => {
    const { translateAll, stopTranslateAll } = await import('@/lib/page-translation');
    readPageText.mockImplementation(async () => {
      stopTranslateAll();
      return [{ text: '猫です', x: 0, y: 0, w: 0.1, h: 0.1 }];
    });
    translateTexts.mockResolvedValue({ translations: ['A cat'] });
    await translateAll(['first.png', 'second.png'], 'en');
    expect(pageTranslation('first.png')?.status).toBe('done');
    expect(pageTranslation('second.png')).toBeNull();
  });
});

describe('one reading per bubble', () => {
  it('drops a region found again inside a larger one', async () => {
    const { withoutOverlaps } = await import('@/lib/page-ocr');
    const bubble = { text: 'a', x: 0.1, y: 0.1, w: 0.3, h: 0.3 };
    const inside = { text: 'b', x: 0.15, y: 0.15, w: 0.1, h: 0.1 };
    const elsewhere = { text: 'c', x: 0.6, y: 0.6, w: 0.2, h: 0.2 };
    expect(
      withoutOverlaps([inside, bubble, elsewhere])
        .map((r) => r.text)
        .sort(),
    ).toEqual(['a', 'c']);
  });
});

describe('finding the text on the server', () => {
  it("uses the server's text detector when it has one", async () => {
    api.localStatus.mockResolvedValue({ enabled: true, state: 'ready', size: 1, targets: ['en'] });
    api.readPage.mockReset().mockResolvedValue({
      regions: [{ text: '犬です', x: 0.1, y: 0.1, w: 0.2, h: 0.1 }],
    });
    translateTexts.mockResolvedValue({ translations: ['A dog'] });
    await translatePage('detected.png', 'en');
    expect(api.readPage).toHaveBeenCalledWith({ image: 'page-base64' });
    expect(readPageTextWith).not.toHaveBeenCalled();
    expect(readPageText).not.toHaveBeenCalled();
    expect(pageTranslation('detected.png')).toMatchObject({ regions: [{ text: 'A dog' }] });
  });
});

describe('translating pages as they load', () => {
  it('translates each loaded page once, one at a time', async () => {
    const { autoTranslatePage } = await import('@/lib/page-translation');
    let running = 0;
    let most = 0;
    readPageText.mockImplementation(async () => {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      return [{ text: '猫です', x: 0, y: 0, w: 0.1, h: 0.1 }];
    });
    translateTexts.mockResolvedValue({ translations: ['A cat'] });
    autoTranslatePage('a.png', 'en');
    autoTranslatePage('b.png', 'en');
    autoTranslatePage('a.png', 'en');
    await vi.waitFor(() => expect(pageTranslation('b.png')?.status).toBe('done'));
    expect(pageTranslation('a.png')?.status).toBe('done');
    expect(readPageText).toHaveBeenCalledTimes(2);
    expect(most).toBe(1);
  });

  it('leaves a page shown in the original as it is', async () => {
    const { autoTranslatePage } = await import('@/lib/page-translation');
    readPageText.mockResolvedValue([{ text: '猫です', x: 0, y: 0, w: 0.1, h: 0.1 }]);
    translateTexts.mockResolvedValue({ translations: ['A cat'] });
    await translatePage('kept.png', 'en');
    showOriginal('kept.png');
    autoTranslatePage('kept.png', 'en');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pageTranslation('kept.png')).toMatchObject({ shown: false });
  });
});

describe('saved translations', () => {
  const SCOPE = 'ch:src:title:c1';
  const savedPage = {
    page: 'p2',
    target: 'en',
    model: 'local:hy-mt3-7b',
    regions: [{ text: 'Saved hello', x: 0, y: 0, w: 0.1, h: 0.1 }],
    sourceTexts: ['こんにちは'],
    shown: false,
    updatedAt: '2026-12-10T00:00:00.000Z',
  };

  it('shows a saved page as it was left, without reading or translating it again', async () => {
    api.getSaved.mockResolvedValue({ pages: [savedPage] });
    await bindPage('p2.png', { scope: SCOPE, page: 2 }, 'en');
    expect(api.getSaved).toHaveBeenCalledWith({ scope: SCOPE, target: 'en' });
    expect(pageTranslation('p2.png')).toMatchObject({
      status: 'done',
      shown: false,
      regions: [{ text: 'Saved hello' }],
    });
    expect(savedModelOf('p2.png')).toBe('local:hy-mt3-7b');
    // Asking for the translation shows the saved one and remembers that it is shown.
    await translatePage('p2.png', 'en');
    expect(readPageText).not.toHaveBeenCalled();
    expect(pageTranslation('p2.png')).toMatchObject({ shown: true });
    expect(api.visibility).toHaveBeenCalledWith({
      scope: SCOPE,
      page: 'p2',
      target: 'en',
      shown: true,
    });
    // A chapter is loaded once.
    await bindPage('p3.png', { scope: SCOPE, page: 3 }, 'en');
    expect(api.getSaved).toHaveBeenCalledTimes(1);
  });

  it("saves a new translation, with the previous page's lines as context", async () => {
    api.getSaved.mockResolvedValue({ pages: [savedPage] });
    await bindPage('p3.png', { scope: SCOPE, page: 3 }, 'en');
    readPageText.mockResolvedValue([{ text: '元気？', x: 0, y: 0, w: 0.1, h: 0.1 }]);
    translateTexts.mockResolvedValue({ translations: ['How are you?'] });
    await translatePage('p3.png', 'en');
    expect(translateTexts).toHaveBeenCalledWith({
      texts: ['元気？'],
      target: 'en',
      context: ['こんにちは'],
    });
    expect(api.save).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: SCOPE,
        page: 'p3',
        target: 'en',
        sourceTexts: ['元気？'],
        shown: true,
      }),
    );
    showOriginal('p3.png');
    expect(api.visibility).toHaveBeenLastCalledWith({
      scope: SCOPE,
      page: 'p3',
      target: 'en',
      shown: false,
    });
  });

  it('translates a saved page again when asked to, and every page of a chapter', async () => {
    api.getSaved.mockResolvedValue({ pages: [savedPage] });
    readPageText.mockResolvedValue([{ text: 'こんにちは', x: 0, y: 0, w: 0.1, h: 0.1 }]);
    translateTexts.mockResolvedValue({ translations: ['Hi'] });
    await translateAll(['p1.png', 'p2.png'], 'en', { scope: SCOPE });
    // Page 2 was saved, so only page 1 is read.
    expect(readPageText).toHaveBeenCalledTimes(1);
    await translatePage('p2.png', 'en', { force: true });
    expect(readPageText).toHaveBeenCalledTimes(2);
    expect(pageTranslation('p2.png')).toMatchObject({ shown: true, regions: [{ text: 'Hi' }] });
    await translateAll(['p1.png', 'p2.png'], 'en', { scope: SCOPE, force: true });
    expect(readPageText).toHaveBeenCalledTimes(4);
  });

  it('neither loads nor saves anything in incognito', async () => {
    api.incognito = true;
    await bindPage('p1.png', { scope: SCOPE, page: 1 }, 'en');
    readPageText.mockResolvedValue([{ text: 'こんにちは', x: 0, y: 0, w: 0.1, h: 0.1 }]);
    translateTexts.mockResolvedValue({ translations: ['Hi'] });
    await translatePage('p1.png', 'en');
    showOriginal('p1.png');
    expect(api.getSaved).not.toHaveBeenCalled();
    expect(api.save).not.toHaveBeenCalled();
    expect(api.visibility).not.toHaveBeenCalled();
  });
});
