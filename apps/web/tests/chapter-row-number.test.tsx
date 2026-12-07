import { describe, expect, it } from 'vitest';
import { titleShowsNumber } from '@/components/manga-detail/chapter-row';

/**
 * A chapter row used to show its number twice: "254" in a badge, then "Chapter 254". The
 * number now appears only when the title doesn't already say it.
 */
describe('chapter number in a row', () => {
  it('counts the title as naming the number only for that exact number', () => {
    expect(titleShowsNumber('Chapter 254', 254)).toBe(true);
    expect(titleShowsNumber('chapter 7', 7)).toBe(true);
    expect(titleShowsNumber('Ch. 12 - The Finale', 12)).toBe(true);
    expect(titleShowsNumber('Vol. 3 Ch.012', 12)).toBe(true);
    expect(titleShowsNumber('Chapter 2.5', 2.5)).toBe(true);

    expect(titleShowsNumber('The Final Battle', 254)).toBe(false);
    expect(titleShowsNumber('Chapter 25', 2)).toBe(false);
    expect(titleShowsNumber('Chapter 2.5', 2)).toBe(false);
    expect(titleShowsNumber('Chapter 2', 2.5)).toBe(false);
    expect(titleShowsNumber('Epoch 4', 4)).toBe(false);
  });
});
