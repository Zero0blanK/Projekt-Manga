/**
 * The year as a shareable picture, drawn entirely in the browser: nothing is uploaded, and
 * "share" is saving the PNG. Its colours are fixed, not the theme's: the picture leaves
 * the app.
 */
import type { ReaderKind, YearInManga, YearTitle } from '@/lib/reading-stats';
import type { ContentKind } from '@projekt-manga/types';
import { KIND_META } from '@/lib/content-kinds';
import { historyThumbnailUrl } from '@/lib/history-thumbnail';

const MONTHS = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];

/** The recap's words for a kind of title: "manga", "chapter", "read"; "anime", "episode",
 * "watched". */
export function yearWords(content: ContentKind = 'manga') {
  const meta = KIND_META[content];
  const unit = meta.unit.toLowerCase();
  return {
    name: meta.label.toLowerCase(),
    unit,
    units: meta.units.toLowerCase(),
    aUnit: `${/^[aeiou]/.test(unit) ? 'an' : 'a'} ${unit}`,
    done: meta.pastVerb.toLowerCase(),
    person: meta.audience,
    doing: meta.verbIng,
    intro: meta.yearIntro,
  };
}

const monthOf = (stats: Pick<YearInManga, 'year' | 'month'>) =>
  stats.month == null
    ? null
    : new Date(stats.year, stats.month).toLocaleDateString(undefined, { month: 'long' });

/** "2026", or "July 2026" for a month's recap. */
export const periodLabel = (stats: Pick<YearInManga, 'year' | 'month'>) =>
  [monthOf(stats), stats.year].filter(Boolean).join(' ');

/** "this year", or "in July". */
export const inPeriod = (stats: Pick<YearInManga, 'year' | 'month'>) => {
  const month = monthOf(stats);
  return month ? `in ${month}` : 'this year';
};

/** What each kind of reader is called, and the line that goes with it. */
export function readerKindCopy(
  stats: YearInManga,
  content: ContentKind = 'manga',
): { name: string; line: string } {
  const top = stats.topTitles[0];
  const w = yearWords(content);
  const period = stats.month == null ? 'year' : 'month';
  const kinds: Record<ReaderKind, () => { name: string; line: string }> = {
    binger: () => ({
      name: 'The Binger',
      line: `When a story grabbed you, you didn't stop: ${stats.busiestDay?.chapters ?? 0} ${w.units} in a single day.`,
    }),
    'night-owl': () => ({
      name: 'The Night Owl',
      line: `Most of your ${w.units} were ${w.done} after 10 pm. The best stories keep you up.`,
    }),
    'early-bird': () => ({
      name: 'The Early Bird',
      line: `Mornings were yours: ${w.aUnit} before the day began.`,
    }),
    devoted: () => ({
      name: 'The Devoted',
      line: `One story had your heart: ${top?.title ?? ''} was ${Math.round(((top?.chapters ?? 0) / Math.max(1, stats.chapters)) * 100)}% of your ${period}.`,
    }),
    explorer: () => ({
      name: 'The Explorer',
      line: `${stats.newTitles} of your ${stats.titles} titles were new to you ${inPeriod(stats)}.`,
    }),
    steady: () => ({
      name: `The Steady ${w.person}`,
      line: `A little, often: ${stats.readingDays} day${stats.readingDays === 1 ? '' : 's'} with ${w.aUnit}.`,
    }),
  };
  return kinds[stats.kind]();
}

/** "<1" rather than "0" when there was reading, just under an hour of it. */
export const hoursLabel = (stats: Pick<YearInManga, 'hours' | 'chapters'>) =>
  stats.hours < 1 && stats.chapters > 0 ? '<1' : String(stats.hours);

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

export interface YearCardOptions {
  /** Whether a title's cover is blurred in the app (adult covers); it is on the card too. */
  isBlurred?: (sourceId?: string, mangaId?: string) => boolean;
  /** Manga or anime: the card's wording. */
  content?: ContentKind;
}

/** A cover as a bitmap for the canvas, or null when it can't be loaded. Read through fetch
 * as the app's covers are, so the canvas stays exportable. */
async function loadCover(title: YearTitle): Promise<ImageBitmap | null> {
  const url = historyThumbnailUrl(
    title.thumbnail_url,
    title.source ?? '',
    title.manga_id,
    title.manga_slug,
  );
  if (!url || typeof createImageBitmap !== 'function') return null;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) return null;
    return await createImageBitmap(await response.blob());
  } catch {
    return null;
  }
}

export async function drawYearCard(
  stats: YearInManga,
  options: YearCardOptions = {},
): Promise<Blob | null> {
  const covers = await Promise.all(stats.topTitles.slice(0, 5).map(loadCover));
  const canvas = document.createElement('canvas');
  canvas.width = 1080;
  canvas.height = 1350;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.resolve(null);
  const gradient = ctx.createLinearGradient(0, 0, 1080, 1350);
  gradient.addColorStop(0, '#0f1526');
  gradient.addColorStop(1, '#123a57');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 1080, 1350);

  ctx.fillStyle = '#3db5ea';
  ctx.font = '600 44px system-ui, sans-serif';
  const w = yearWords(options.content);
  ctx.fillText(`My ${periodLabel(stats)} in ${w.name}`, 80, 130);
  const kind = readerKindCopy(stats, options.content);
  ctx.fillStyle = '#f1f6fd';
  ctx.font = 'italic 400 64px Georgia, serif';
  ctx.fillText(kind.name, 80, 215);

  const big = (label: string, value: string, x: number, y: number) => {
    ctx.fillStyle = '#f1f6fd';
    ctx.font = '700 88px system-ui, sans-serif';
    ctx.fillText(value, x, y);
    ctx.fillStyle = '#a3b6cc';
    ctx.font = '400 30px system-ui, sans-serif';
    ctx.fillText(label, x, y + 44);
  };
  big(w.units, stats.chapters.toLocaleString(), 80, 360);
  big('titles', stats.titles.toLocaleString(), 560, 360);
  big(`hours ${w.done}`, hoursLabel(stats), 80, 540);
  big('longest streak (days)', String(stats.longestStreak), 560, 540);

  // The most read as a row of covers, each with its rank and name under it.
  ctx.fillStyle = '#f1f6fd';
  ctx.font = '600 34px system-ui, sans-serif';
  ctx.fillText(`Most ${w.done}`, 80, 660);
  const coverWidth = 160;
  const coverHeight = 240;
  const coverTop = 690;
  stats.topTitles.slice(0, 5).forEach((entry, index) => {
    const x = 80 + index * (coverWidth + 28);
    const image = covers[index];
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, coverTop, coverWidth, coverHeight, 14);
    ctx.clip();
    ctx.fillStyle = '#1a2740';
    ctx.fillRect(x, coverTop, coverWidth, coverHeight);
    if (image) {
      // Fill the box like CSS object-fit: cover.
      const scale = Math.max(coverWidth / image.width, coverHeight / image.height);
      const w = image.width * scale;
      const h = image.height * scale;
      if (options.isBlurred?.(entry.source, entry.manga_id)) ctx.filter = 'blur(18px)';
      ctx.drawImage(image, x + (coverWidth - w) / 2, coverTop + (coverHeight - h) / 2, w, h);
      ctx.filter = 'none';
    } else {
      ctx.fillStyle = '#a3b6cc';
      ctx.font = 'italic 400 96px Georgia, serif';
      ctx.textAlign = 'center';
      ctx.fillText(entry.title.charAt(0), x + coverWidth / 2, coverTop + coverHeight / 2 + 32);
      ctx.textAlign = 'start';
    }
    ctx.restore();
    ctx.fillStyle = '#3db5ea';
    ctx.beginPath();
    ctx.arc(x + 24, coverTop + 24, 18, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#0f1526';
    ctx.font = '700 22px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(String(index + 1), x + 24, coverTop + 32);
    ctx.textAlign = 'start';
    ctx.fillStyle = '#f1f6fd';
    ctx.font = '400 24px system-ui, sans-serif';
    ctx.fillText(clip(entry.title, 12), x, coverTop + coverHeight + 36);
  });
  if (stats.topGenres.length) {
    ctx.fillStyle = '#a3b6cc';
    ctx.font = '400 30px system-ui, sans-serif';
    ctx.fillText(
      clip(
        `Top genres: ${stats.topGenres
          .slice(0, 4)
          .map((entry) => entry.genre)
          .join(' · ')}`,
        58,
      ),
      80,
      1030,
    );
  }

  // A year's months, or a month's days, as bars across the same width.
  const bars = stats.month == null ? stats.months : stats.days;
  const step = 936 / bars.length;
  const barWidth = Math.round(step * 0.67);
  const max = Math.max(1, ...bars);
  bars.forEach((count, index) => {
    const height = Math.round((count / max) * 170);
    ctx.fillStyle = '#3db5ea';
    ctx.fillRect(80 + index * step, 1245 - height, barWidth, height);
    ctx.fillStyle = '#a3b6cc';
    ctx.font = '400 26px system-ui, sans-serif';
    // Every fifth day is enough to read a month by.
    const label = stats.month == null ? MONTHS[index] : (index + 1) % 5 ? '' : String(index + 1);
    ctx.textAlign = 'center';
    ctx.fillText(label, 80 + index * step + barWidth / 2, 1290);
    ctx.textAlign = 'start';
  });
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

/** Saves the card as `projekt-manga-<year>.png`, or `-<year>-<month>.png` for a month. */
export async function saveYearCard(
  stats: YearInManga,
  options: YearCardOptions = {},
): Promise<void> {
  const blob = await drawYearCard(stats, options);
  if (!blob) return;
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = href;
  const month = stats.month == null ? '' : `-${String(stats.month + 1).padStart(2, '0')}`;
  anchor.download = `projekt-manga-${stats.year}${month}.png`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}
