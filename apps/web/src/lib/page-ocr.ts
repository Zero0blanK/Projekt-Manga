import type { ViewRect } from '@/lib/page-image';

export interface TextRegion extends ViewRect {
  text: string;
}

type Box = { x0: number; y0: number; x1: number; y1: number };

export interface TextArea {
  box: Box;
  kind: 'bubble' | 'loose';
  keep: (x: number, y: number) => boolean;
}

const JAPANESE = /[぀-ヿ㐀-䶿一-鿿ｦ-ﾟ]/g;
const MIN_CHARACTERS = 2;
export const SCAN_SIZE = 600;
const OCR_MAX_SIDE = 2200;
const PAPER = 200;
const TARGET_GLYPH = 48;
const CROP_PADDING = 24;
const MIN_CONFIDENCE = { bubble: 40, loose: 70 } as const;
const ROW_TOLERANCE = 0.05;

/** Detects speech bubbles and loose vertical text areas in RGBA scan pixels. */
export function findTextAreas(data: Uint8ClampedArray, width: number, height: number): TextArea[] {
  const w = width;
  const h = height;
  const size = w * h;
  if (w < 16 || h < 16 || data.length < size * 4) return [];
  const bright = new Uint8Array(size);
  for (let i = 0; i < size; i++)
    bright[i] = (data[i * 4] + data[i * 4 + 1] + data[i * 4 + 2]) / 3 > PAPER ? 1 : 0;

  // Paper areas (4-connected), with their size, extent and whether they reach the edge.
  const label = new Int32Array(size).fill(-1);
  const areas: Array<Box & { area: number; touches: boolean }> = [];
  const stack: number[] = [];
  const flood = (
    start: number,
    same: (q: number) => boolean,
    labels: Int32Array,
    id: number,
    visit: (p: number, x: number, y: number) => void,
  ) => {
    const add = (q: number) => {
      if (labels[q] !== -1 || !same(q)) return;
      labels[q] = id;
      stack.push(q);
    };
    labels[start] = id;
    stack.push(start);
    while (stack.length) {
      const p = stack.pop()!;
      const x = p % w;
      const y = (p - x) / w;
      visit(p, x, y);
      if (x > 0) add(p - 1);
      if (x < w - 1) add(p + 1);
      if (y > 0) add(p - w);
      if (y < h - 1) add(p + w);
    }
  };
  for (let start = 0; start < size; start++) {
    if (!bright[start] || label[start] !== -1) continue;
    const a = { x0: w, y0: h, x1: 0, y1: 0, area: 0, touches: false };
    flood(
      start,
      (q) => bright[q] === 1,
      label,
      areas.length,
      (_, x, y) => {
        a.area++;
        if (x < a.x0) a.x0 = x;
        if (x >= a.x1) a.x1 = x + 1;
        if (y < a.y0) a.y0 = y;
        if (y >= a.y1) a.y1 = y + 1;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) a.touches = true;
      },
    );
    areas.push(a);
  }

  const found: TextArea[] = [];
  const pageArea = size;
  const bubbleIds = new Set<number>();
  // Bubbles: closed, roughly solid paper areas of a plausible size, with some ink inside.
  areas.forEach((a, id) => {
    const bw = a.x1 - a.x0;
    const bh = a.y1 - a.y0;
    if (a.touches || a.area < pageArea * 0.004 || a.area > pageArea * 0.25) return;
    if (a.area / (bw * bh) < 0.45 || bw < 12 || bh < 12) return;
    // Each row's span of the bubble; anything in a span that isn't the bubble is ink.
    const spans: Array<[number, number]> = [];
    let ink = 0;
    let inside = 0;
    for (let y = a.y0; y < a.y1; y++) {
      let left = -1;
      let right = -1;
      for (let x = a.x0; x < a.x1; x++)
        if (label[y * w + x] === id) {
          if (left < 0) left = x;
          right = x;
        }
      spans.push([left, right]);
      if (left < 0) continue;
      for (let x = left; x <= right; x++) {
        inside++;
        if (label[y * w + x] !== id) ink++;
      }
    }
    const share = ink / Math.max(1, inside);
    if (share < 0.02 || share > 0.5) return;
    bubbleIds.add(id);
    found.push({
      box: { x0: a.x0, y0: a.y0, x1: a.x1, y1: a.y1 },
      kind: 'bubble',
      keep: (x, y) => {
        if (y < a.y0 || y >= a.y1) return false;
        const [left, right] = spans[y - a.y0];
        return left >= 0 && x >= left && x <= right;
      },
    });
  });

  // Loose text: dark marks of glyph size set in one large paper area that isn't a bubble.
  const dark = new Int32Array(size).fill(-1);
  const marks: Array<Box & { id: number; size: number; touches: boolean; paper: Set<number> }> = [];
  for (let start = 0; start < size; start++) {
    if (bright[start] || dark[start] !== -1) continue;
    const m = { id: marks.length, x0: w, y0: h, x1: 0, y1: 0, size: 0, touches: false };
    const paper = new Set<number>();
    flood(
      start,
      (q) => bright[q] === 0,
      dark,
      m.id,
      (p, x, y) => {
        m.size++;
        if (x < m.x0) m.x0 = x;
        if (x >= m.x1) m.x1 = x + 1;
        if (y < m.y0) m.y0 = y;
        if (y >= m.y1) m.y1 = y + 1;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) m.touches = true;
        if (x > 0 && bright[p - 1]) paper.add(label[p - 1]);
        if (x < w - 1 && bright[p + 1]) paper.add(label[p + 1]);
        if (y > 0 && bright[p - w]) paper.add(label[p - w]);
        if (y < h - 1 && bright[p + w]) paper.add(label[p + w]);
      },
    );
    marks.push({ ...m, paper });
  }
  const maxGlyph = Math.max(w, h) * 0.05;
  const gap = Math.max(w, h) * 0.02;
  // A glyph's other paper areas are its own counters (inside 口, the gaps in 待).
  const counter = (id: number) => areas[id].area <= maxGlyph * maxGlyph && !areas[id].touches;
  const glyphs: Array<(typeof marks)[number] & { home: number }> = [];
  for (const m of marks) {
    // Specks (screentone dots, noise) are too small to be part of a glyph.
    if (m.touches || m.size < 4 || m.x1 - m.x0 > maxGlyph || m.y1 - m.y0 > maxGlyph) continue;
    const homes = [...m.paper].filter((id) => !counter(id));
    if (homes.length !== 1 || bubbleIds.has(homes[0])) continue;
    glyphs.push({ ...m, home: homes[0] });
  }
  // Group glyphs of the same paper area within `gap` of each other; only marks in
  // neighbouring grid cells can be that close.
  const parent = glyphs.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const cell = maxGlyph + gap;
  const grid = new Map<string, number[]>();
  glyphs.forEach((g, i) => {
    const key = `${Math.floor(g.x0 / cell)},${Math.floor(g.y0 / cell)}`;
    grid.set(key, [...(grid.get(key) ?? []), i]);
  });
  glyphs.forEach((a, i) => {
    const cx = Math.floor(a.x0 / cell);
    const cy = Math.floor(a.y0 / cell);
    for (let gx = cx - 1; gx <= cx + 1; gx++)
      for (let gy = cy - 1; gy <= cy + 1; gy++)
        for (const j of grid.get(`${gx},${gy}`) ?? []) {
          const b = glyphs[j];
          if (j <= i || a.home !== b.home) continue;
          const dx = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1);
          const dy = Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1);
          if (dx <= gap && dy <= gap) parent[find(i)] = find(j);
        }
  });
  const groups = new Map<number, typeof glyphs>();
  glyphs.forEach((g, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), g]));

  // Dark pixels in any rectangle in constant time, to throw out hatching cheaply.
  const sat = new Int32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++)
    for (let x = 0, row = 0; x < w; x++) {
      row += bright[y * w + x] ? 0 : 1;
      sat[(y + 1) * (w + 1) + x + 1] = sat[y * (w + 1) + x + 1] + row;
    }
  const darkIn = (b: Box) =>
    sat[b.y1 * (w + 1) + b.x1] -
    sat[b.y0 * (w + 1) + b.x1] -
    sat[b.y1 * (w + 1) + b.x0] +
    sat[b.y0 * (w + 1) + b.x0];
  for (const group of groups.values()) {
    if (group.length < 4) continue;
    const home = group[0].home;
    const ids = new Set(group.map((g) => g.id));
    const pad = Math.round(gap);
    const box = {
      x0: Math.max(0, Math.min(...group.map((g) => g.x0)) - pad),
      y0: Math.max(0, Math.min(...group.map((g) => g.y0)) - pad),
      x1: Math.min(w, Math.max(...group.map((g) => g.x1)) + pad),
      y1: Math.min(h, Math.max(...group.map((g) => g.y1)) + pad),
    };
    const boxArea = (box.x1 - box.x0) * (box.y1 - box.y0);
    // Smaller is a page number or a logo; larger is no single piece of dialogue.
    if (boxArea < (Math.max(w, h) * 0.04) ** 2 || boxArea > pageArea * 0.12) continue;
    // Text sits in solid paper: around it is only its own paper and its own glyphs.
    const others = darkIn(box) - group.reduce((sum, g) => sum + g.size, 0);
    if (others / boxArea > 0.1) continue;
    const keep = (x: number, y: number) => {
      const q = y * w + x;
      if (bright[q]) return label[q] === home || counter(label[q]);
      // A speck in the same paper stays: the dakuten of が, the circle of ぱ.
      const mark = marks[dark[q]];
      return ids.has(mark.id) || (mark.size < 4 && mark.paper.has(home));
    };
    let own = 0;
    for (let y = box.y0; y < box.y1; y++)
      for (let x = box.x0; x < box.x1; x++) if (keep(x, y)) own++;
    if (own / boxArea < 0.9) continue;
    found.push({ box, kind: 'loose', keep });
  }
  return found;
}

/** Strips Tesseract spacing/ASCII noise and normalizes vertical Japanese punctuation. */
export function cleanText(raw: string): string {
  return raw
    .replace(/\s+/g, '')
    .replace(/[A-Za-z_|\\/()[\]{}<>=+*^`'"]+/g, '')
    .replace(/[:：.・]{2,}/g, '…')
    .replace(/(?<=[぀-ヿ㐀-鿿])[27](?=$|[…！？!?」』])/g, '？');
}

/** Sorts regions in manga reading order: top-to-bottom rows, right-to-left within a row. */
export function inReadingOrder<T extends ViewRect>(regions: readonly T[]): T[] {
  if (regions.length < 2) return [...regions];
  // A clear horizontal gap splits the page into bands, read top to bottom.
  const byY = [...regions].sort((a, b) => a.y - b.y);
  let bottom = byY[0].y + byY[0].h;
  for (let i = 1; i < byY.length; i++) {
    if (byY[i].y >= bottom)
      return [...inReadingOrder(byY.slice(0, i)), ...inReadingOrder(byY.slice(i))];
    bottom = Math.max(bottom, byY[i].y + byY[i].h);
  }
  // Else a clear vertical gap splits it into columns (panels side by side), read right to left.
  const byRight = [...regions].sort((a, b) => b.x + b.w - (a.x + a.w));
  let left = byRight[0].x;
  for (let i = 1; i < byRight.length; i++) {
    if (byRight[i].x + byRight[i].w <= left)
      return [...inReadingOrder(byRight.slice(0, i)), ...inReadingOrder(byRight.slice(i))];
    left = Math.min(left, byRight[i].x);
  }
  // Overlapping every way: rows top to bottom, right to left within a row.
  return [...regions].sort((a, b) => (Math.abs(a.y - b.y) < ROW_TOLERANCE ? b.x - a.x : a.y - b.y));
}

type Grey = { pixels: Uint8ClampedArray; width: number; height: number };

function otsu(pixels: Uint8ClampedArray): number {
  const histogram = new Array<number>(256).fill(0);
  for (const value of pixels) histogram[value]++;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * histogram[i];
  let sumBelow = 0;
  let below = 0;
  let best = 0;
  let threshold = 128;
  for (let i = 0; i < 256; i++) {
    below += histogram[i];
    if (!below) continue;
    const above = pixels.length - below;
    if (!above) break;
    sumBelow += i * histogram[i];
    const between = below * above * (sumBelow / below - (sum - sumBelow) / above) ** 2;
    if (between > best) {
      best = between;
      threshold = i;
    }
  }
  return threshold;
}

function measureInk({ pixels, width, height }: Grey) {
  const threshold = otsu(pixels);
  const columns = new Array<number>(width).fill(0);
  const ink = { x0: width, y0: height, x1: 0, y1: 0 };
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (pixels[y * width + x] <= threshold) {
        columns[x]++;
        if (x < ink.x0) ink.x0 = x;
        if (x >= ink.x1) ink.x1 = x + 1;
        if (y < ink.y0) ink.y0 = y;
        if (y >= ink.y1) ink.y1 = y + 1;
      }
  const runs: number[] = [];
  let run = 0;
  for (const count of [...columns, 0]) {
    if (count > 0) run++;
    else if (run) {
      if (run > 3) runs.push(run);
      run = 0;
    }
  }
  runs.sort((a, b) => a - b);
  return { glyph: runs.length ? runs[Math.floor(runs.length / 2)] : 30, ink };
}

function cropCanvas({ pixels, width, height }: Grey, glyph: number): HTMLCanvasElement {
  const source = document.createElement('canvas');
  source.width = width;
  source.height = height;
  const sourceContext = source.getContext('2d')!;
  const image = sourceContext.createImageData(width, height);
  for (let i = 0; i < pixels.length; i++) {
    image.data[i * 4] = image.data[i * 4 + 1] = image.data[i * 4 + 2] = pixels[i];
    image.data[i * 4 + 3] = 255;
  }
  sourceContext.putImageData(image, 0, 0);
  const scale = Math.max(1, Math.min(4, TARGET_GLYPH / Math.max(8, glyph)));
  const out = document.createElement('canvas');
  out.width = Math.round(width * scale) + CROP_PADDING * 2;
  out.height = Math.round(height * scale) + CROP_PADDING * 2;
  const context = out.getContext('2d')!;
  context.fillStyle = '#fff';
  context.fillRect(0, 0, out.width, out.height);
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, CROP_PADDING, CROP_PADDING, width * scale, height * scale);
  return out;
}

type TesseractWorker = Awaited<ReturnType<(typeof import('tesseract.js'))['createWorker']>>;
let worker: Promise<TesseractWorker> | null = null;
let activeOcrJobs = 0;
let workerIdleTimer: ReturnType<typeof setTimeout> | null = null;
const WORKER_IDLE_MS = 3 * 60_000;

function clearWorkerIdleTimer(): void {
  if (workerIdleTimer) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = null;
  }
}

function scheduleWorkerIdleTerminate(): void {
  clearWorkerIdleTimer();
  if (!worker || activeOcrJobs > 0) return;
  workerIdleTimer = setTimeout(() => {
    workerIdleTimer = null;
    if (activeOcrJobs > 0 || !worker) return;
    const current = worker;
    worker = null;
    void current.then((instance) => instance.terminate()).catch(() => undefined);
  }, WORKER_IDLE_MS);
}

function ocrWorker(): Promise<TesseractWorker> {
  clearWorkerIdleTimer();
  worker ??= import('tesseract.js')
    .then(async ({ createWorker, OEM, PSM }) => {
      const at = (path: string) => new URL(path, window.location.origin).href;
      const created = await createWorker('jpn_vert', OEM.LSTM_ONLY, {
        workerPath: at('/ocr/worker.min.js'),
        corePath: at('/ocr/core'),
        langPath: at('/ocr/lang'),
        // Avoid blob: workers so desktop CSP doesn't need blob: script-src.
        workerBlobURL: false,
        gzip: true,
      });
      try {
        await created.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK_VERT_TEXT });
      } catch (error) {
        await created.terminate().catch(() => undefined);
        throw error;
      }
      return created;
    })
    .catch((error) => {
      worker = null;
      throw error;
    });
  return worker;
}

function loadPixels(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'use-credentials';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("The page's image couldn't be read"));
    img.src = url;
  });
}

function pixelsOf(img: HTMLImageElement, longest: number) {
  const scale = Math.min(1, longest / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error("The page's image couldn't be read");
  context.drawImage(img, 0, 0, canvas.width, canvas.height);
  // Throws on a cross-origin image the server didn't allow.
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  return { data, width: canvas.width, height: canvas.height };
}

export interface PageCrop {
  kind: TextArea['kind'];
  grey: Grey;
  glyph: number;
  region: ViewRect;
}

export async function cropPageText(url: string): Promise<PageCrop[]> {
  const img = await loadPixels(url);
  const scan = pixelsOf(img, SCAN_SIZE);
  const areas = findTextAreas(scan.data, scan.width, scan.height);
  if (areas.length === 0) return [];
  const page = pixelsOf(img, OCR_MAX_SIDE);
  // Page pixels per scan pixel.
  const ratio = page.width / scan.width;
  const crops: PageCrop[] = [];
  for (const area of areas) {
    const x0 = Math.floor(area.box.x0 * ratio);
    const y0 = Math.floor(area.box.y0 * ratio);
    const width = Math.min(page.width, Math.ceil(area.box.x1 * ratio)) - x0;
    const height = Math.min(page.height, Math.ceil(area.box.y1 * ratio)) - y0;
    const pixels = new Uint8ClampedArray(width * height);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const sx = Math.min(scan.width - 1, Math.floor((x0 + x) / ratio));
        const sy = Math.min(scan.height - 1, Math.floor((y0 + y) / ratio));
        const i = ((y0 + y) * page.width + x0 + x) * 4;
        pixels[y * width + x] = area.keep(sx, sy)
          ? 0.299 * page.data[i] + 0.587 * page.data[i + 1] + 0.114 * page.data[i + 2]
          : 255;
      }
    const grey = { pixels, width, height };
    const { glyph, ink } = measureInk(grey);
    if (ink.x1 <= ink.x0) continue;
    // The translation goes over the bubble's inside (an ellipse's inner rectangle), and
    // always over all of the ink.
    const inset = area.kind === 'bubble' ? 0.15 : 0;
    const box = {
      x0: Math.min(x0 + width * inset, x0 + ink.x0),
      y0: Math.min(y0 + height * inset, y0 + ink.y0),
      x1: Math.max(x0 + width * (1 - inset), x0 + ink.x1),
      y1: Math.max(y0 + height * (1 - inset), y0 + ink.y1),
    };
    crops.push({
      kind: area.kind,
      grey,
      glyph,
      region: {
        x: box.x0 / page.width,
        y: box.y0 / page.height,
        w: (box.x1 - box.x0) / page.width,
        h: (box.y1 - box.y0) / page.height,
      },
    });
  }
  return crops;
}

export function isDialogue(text: string): boolean {
  return (text.match(JAPANESE)?.length ?? 0) >= MIN_CHARACTERS;
}

const SERVER_CROP_SIDE = 448;

/** Encodes a grayscale crop as a base64 PNG (without data-URL prefix) for server OCR. */
export async function cropAsPng({ grey }: PageCrop): Promise<string> {
  const scale = Math.min(1, SERVER_CROP_SIDE / Math.max(grey.width, grey.height));
  const source = document.createElement('canvas');
  source.width = grey.width;
  source.height = grey.height;
  const sourceContext = source.getContext('2d')!;
  const image = sourceContext.createImageData(grey.width, grey.height);
  for (let i = 0; i < grey.pixels.length; i++) {
    image.data[i * 4] = image.data[i * 4 + 1] = image.data[i * 4 + 2] = grey.pixels[i];
    image.data[i * 4 + 3] = 255;
  }
  sourceContext.putImageData(image, 0, 0);
  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(grey.width * scale));
  out.height = Math.max(1, Math.round(grey.height * scale));
  const context = out.getContext('2d')!;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, out.width, out.height);
  return out.toDataURL('image/png').slice('data:image/png;base64,'.length);
}

/** Runs client-side Tesseract OCR on `url` and returns dialogue regions in reading order. */
export async function readPageText(url: string): Promise<TextRegion[]> {
  const crops = (await cropPageText(url)).slice(0, 60);
  if (crops.length === 0) return [];
  activeOcrJobs += 1;
  clearWorkerIdleTimer();
  try {
    const ocr = await ocrWorker();
    const regions: TextRegion[] = [];
    for (const crop of crops) {
      const { data } = await ocr.recognize(cropCanvas(crop.grey, crop.glyph), {}, { blocks: true });
      const paragraphs = (data.blocks ?? []).flatMap((block) => block.paragraphs);
      const characters = paragraphs.reduce((sum, p) => sum + p.text.length, 0);
      const confidence = characters
        ? paragraphs.reduce((sum, p) => sum + p.confidence * p.text.length, 0) / characters
        : 0;
      const text = cleanText(paragraphs.map((p) => p.text).join(''));
      if (confidence < MIN_CONFIDENCE[crop.kind]) continue;
      if (!isDialogue(text)) continue;
      regions.push({ text, ...crop.region });
    }
    return inReadingOrder(withoutOverlaps(regions));
  } finally {
    activeOcrJobs = Math.max(0, activeOcrJobs - 1);
    if (activeOcrJobs === 0) scheduleWorkerIdleTerminate();
  }
}

/** Runs client-side bubble cropping with a caller-provided OCR callback. */
export async function readPageTextWith(
  url: string,
  read: (images: string[]) => Promise<string[]>,
): Promise<TextRegion[]> {
  const crops = (await cropPageText(url)).slice(0, 60);
  if (crops.length === 0) return [];
  const texts = await read(await Promise.all(crops.map(cropAsPng)));
  const regions: TextRegion[] = [];
  crops.forEach((crop, index) => {
    const text = (texts[index] ?? '').trim();
    if (isDialogue(text)) regions.push({ text, ...crop.region });
  });
  return inReadingOrder(withoutOverlaps(regions));
}

/** Drops regions that are >50% covered by a larger region. */
export function withoutOverlaps<T extends ViewRect>(regions: readonly T[]): T[] {
  const area = (r: ViewRect) => r.w * r.h;
  const bySize = [...regions].sort((a, b) => area(b) - area(a));
  const kept: T[] = [];
  for (const region of bySize) {
    const covered = kept.some((other) => {
      const w = Math.min(region.x + region.w, other.x + other.w) - Math.max(region.x, other.x);
      const h = Math.min(region.y + region.h, other.y + other.h) - Math.max(region.y, other.y);
      return w > 0 && h > 0 && (w * h) / area(region) > 0.5;
    });
    if (!covered) kept.push(region);
  }
  return kept;
}

const SERVER_PAGE_SIDE = 1600;

async function pageAsJpeg(url: string): Promise<string> {
  const img = await loadPixels(url);
  const scale = Math.min(1, SERVER_PAGE_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error("The page's image couldn't be read");
  context.imageSmoothingQuality = 'high';
  context.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.9).slice('data:image/jpeg;base64,'.length);
}

/** Sends the page JPEG to a server-side detector+OCR callback and returns sorted dialogue regions. */
export async function readPageTextOnServer(
  url: string,
  read: (image: string) => Promise<TextRegion[]>,
): Promise<TextRegion[]> {
  const regions = (await read(await pageAsJpeg(url)))
    .map((region) => ({ ...region, text: region.text.trim() }))
    .filter((region) => isDialogue(region.text));
  return inReadingOrder(withoutOverlaps(regions));
}
