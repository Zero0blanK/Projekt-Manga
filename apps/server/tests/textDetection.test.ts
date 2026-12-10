import { describe, expect, it } from 'vitest';
import { placeText, type DetectedBox } from '../src/services/textDetection.service.js';

const box = (
  label: DetectedBox['label'],
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  score = 0.9,
): DetectedBox => ({ label, score, x0, y0, x1, y1 });

describe('placing the text the detector found', () => {
  it("reads the text tightly and places it over its bubble's inner area", () => {
    const [placement] = placeText(
      [box('bubble', 100, 100, 300, 400), box('text_bubble', 180, 150, 220, 350)],
      1000,
      1500,
    );
    // Read: the text, a little padded.
    expect(placement.crops[0].x0).toBeLessThan(180);
    expect(placement.crops[0].x1).toBeGreaterThan(220);
    // Placed: wider than the text, inside the bubble.
    expect(placement.place.x0).toBeGreaterThan(100);
    expect(placement.place.x0).toBeLessThan(180);
    expect(placement.place.x1).toBeGreaterThan(220);
    expect(placement.place.x1).toBeLessThan(300);
  });

  it('gives each text its own spot in a bubble that holds several', () => {
    const placements = placeText(
      [
        box('bubble', 0, 0, 600, 600),
        box('text_bubble', 50, 50, 120, 300),
        box('text_free', 400, 50, 500, 400),
      ],
      1000,
      1000,
    );
    expect(placements).toHaveLength(2);
    for (const { place } of placements) expect(place.x1 - place.x0).toBeLessThan(200);
  });

  it("reads a bubble's columns right to left as one line, placed over the bubble", () => {
    const placements = placeText(
      [
        box('bubble', 100, 100, 400, 500),
        box('text_bubble', 160, 150, 210, 420),
        box('text_bubble', 290, 150, 340, 420),
        box('text_bubble', 225, 150, 275, 400),
      ],
      1000,
      1500,
    );
    expect(placements).toHaveLength(1);
    const [{ crops, place, free }] = placements;
    expect(crops).toHaveLength(3);
    expect(crops[0].x0).toBeGreaterThan(crops[1].x0);
    expect(crops[1].x0).toBeGreaterThan(crops[2].x0);
    expect(place.x0).toBeLessThan(160);
    expect(place.x1).toBeGreaterThan(340);
    expect(free).toBe(false);
  });

  it('reads horizontal lines in one bubble top to bottom', () => {
    const [{ crops }] = placeText(
      [
        box('bubble', 100, 100, 600, 400),
        box('text_bubble', 150, 260, 550, 300),
        box('text_bubble', 150, 150, 550, 190),
      ],
      1000,
      1500,
    );
    expect(crops[0].y0).toBeLessThan(crops[1].y0);
  });

  it('reads each text once, and leaves out unsure detections', () => {
    const placements = placeText(
      [
        box('text_free', 100, 100, 300, 300),
        box('text_bubble', 120, 120, 200, 200),
        box('text_free', 600, 600, 700, 700, 0.1),
      ],
      1000,
      1000,
    );
    expect(placements).toHaveLength(1);
  });

  it('keeps everything on the page', () => {
    const [placement] = placeText([box('text_free', -20, -20, 50, 2000)], 400, 1000);
    expect(placement.crops[0].x0).toBe(0);
    expect(placement.crops[0].y0).toBe(0);
    expect(placement.crops[0].y1).toBe(1000);
  });
});
