'use client';

import type { ReactNode } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, Sun, SunDim } from 'lucide-react';
import { useFieldSetting } from '@/components/settings/field-controls';
import {
  DEFAULT_BRIGHTNESS,
  DEFAULT_READER_BACKGROUND,
  READER_BACKGROUNDS,
} from '@/lib/reader-settings';

/**
 * The side panel's own controls for the choices made while reading: what a page looks like
 * (layout, direction), how dark it is and what is behind it. They go through the same
 * setting scope as the panel's other fields, so "This title" applies to them too.
 */

const VERTICAL = 'Vertical (webtoon)';

/** A row of choices built on native radios: arrow keys, focus and screen readers for free. */
function Choices<T extends string>({
  name,
  label,
  value,
  options,
  onChange,
  className,
}: {
  name: string;
  label: string;
  value: string;
  options: readonly { value: T; label: string; content: ReactNode; disabled?: boolean }[];
  onChange: (next: T) => void;
  className: string;
}) {
  return (
    <fieldset className={className}>
      <legend className="sr-only">{label}</legend>
      {options.map((option) => (
        <label
          key={option.value}
          className={option.disabled ? 'cursor-not-allowed opacity-35' : 'cursor-pointer'}
        >
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            disabled={option.disabled}
            onChange={() => onChange(option.value)}
            // Choosing what is shown still saves it: a webtoon's strip, picked automatically,
            // becomes the chosen layout.
            onClick={() => value === option.value && onChange(option.value)}
            aria-label={option.label}
            className="peer sr-only"
          />
          {option.content}
        </label>
      ))}
    </fieldset>
  );
}

const choiceFrame =
  'block rounded-lg border border-border/60 text-muted-foreground transition-colors hover:border-border hover:text-foreground peer-checked:border-primary peer-checked:bg-primary/10 peer-checked:text-primary peer-focus-visible:ring-2 peer-focus-visible:ring-ring';

/** One page, two facing pages in reading order, or the top of a continuous strip. */
function PageGlyph({ layout, rightToLeft }: { layout: string; rightToLeft: boolean }) {
  const page = 'fill-current stroke-current [fill-opacity:0.2]';
  const number = 'fill-current text-[8px] font-semibold';
  return (
    <svg viewBox="0 0 48 36" aria-hidden className="mx-auto h-9 w-12">
      {layout === 'Single page' && (
        <rect x="16" y="3" width="16" height="30" rx="1.5" className={page} />
      )}
      {layout === 'Two-page spread' && (
        <>
          <rect x="7" y="3" width="16" height="30" rx="1.5" className={page} />
          <rect x="25" y="3" width="16" height="30" rx="1.5" className={page} />
          <text x="15" y="21" textAnchor="middle" className={number}>
            {rightToLeft ? 2 : 1}
          </text>
          <text x="33" y="21" textAnchor="middle" className={number}>
            {rightToLeft ? 1 : 2}
          </text>
        </>
      )}
      {layout === 'Long strip' && (
        <>
          <rect x="16" y="-6" width="16" height="20" rx="1.5" className={page} />
          <rect x="16" y="16" width="16" height="26" rx="1.5" className={page} />
        </>
      )}
    </svg>
  );
}

const LAYOUTS = [
  ['Single page', 'Single'],
  ['Two-page spread', 'Spread'],
  ['Long strip', 'Strip'],
] as const;

/** Page layout as pictures of the page, with the spread drawn in reading order. */
export function LayoutTiles() {
  const [layout, setLayout] = useFieldSetting<string>('pageLayout', 'Two-page spread');
  const [direction] = useFieldSetting<string>('readingDirection', 'Right to left');
  const vertical = direction === VERTICAL;
  return (
    <div>
      <Choices
        name="reader-page-layout"
        label="Page layout"
        value={vertical ? 'Long strip' : layout}
        onChange={setLayout}
        className="grid grid-cols-3 gap-2"
        options={LAYOUTS.map(([value, short]) => ({
          value,
          label: value,
          disabled: vertical && value !== 'Long strip',
          content: (
            <span className={`${choiceFrame} px-1 pb-2 pt-3 text-center`}>
              <PageGlyph layout={value} rightToLeft={direction === 'Right to left'} />
              <span className="mt-1.5 block text-xs font-medium">{short}</span>
            </span>
          ),
        }))}
      />
      {vertical && (
        <p className="mt-2 text-xs text-muted-foreground">Vertical reading uses the strip.</p>
      )}
    </div>
  );
}

const DIRECTIONS = [
  ['Right to left', 'Right to left', ArrowLeft],
  ['Left to right', 'Left to right', ArrowRight],
  [VERTICAL, 'Vertical', ArrowDown],
] as const;

/** Which way pages turn. */
export function DirectionSwitch() {
  const [direction, setDirection] = useFieldSetting<string>('readingDirection', 'Right to left');
  return (
    <Choices
      name="reader-direction"
      label="Reading direction"
      value={direction}
      onChange={setDirection}
      className="grid grid-cols-3 gap-2"
      options={DIRECTIONS.map(([value, short, Icon]) => ({
        value,
        label: value,
        content: (
          <span
            className={`${choiceFrame} flex items-center justify-center gap-1.5 px-1 py-2 text-xs font-medium`}
          >
            <Icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
            {short}
          </span>
        ),
      }))}
    />
  );
}

/** Brightness across the panel's width, from dim to full. */
export function BrightnessSlider() {
  const [stored, setBrightness] = useFieldSetting<number | string>(
    'readerBrightness',
    DEFAULT_BRIGHTNESS,
  );
  const brightness = Number(stored) || DEFAULT_BRIGHTNESS;
  return (
    <div className="flex items-center gap-3">
      <SunDim aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
      <input
        type="range"
        min={30}
        max={100}
        step={5}
        value={brightness}
        onChange={(event) => setBrightness(Number(event.target.value))}
        aria-label="Brightness"
        aria-valuetext={`${brightness}%`}
        className="h-1.5 min-w-0 flex-1 cursor-pointer accent-primary"
      />
      <Sun aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
      <span className="w-9 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
        {brightness}%
      </span>
    </div>
  );
}

/** What shows around and between pages. */
export function BackgroundSwatches() {
  const [background, setBackground] = useFieldSetting<string>(
    'readerBackground',
    DEFAULT_READER_BACKGROUND,
  );
  return (
    <Choices
      name="reader-background"
      label="Background"
      value={background}
      onChange={setBackground}
      className="flex gap-3"
      options={READER_BACKGROUNDS.map(({ label, value }) => ({
        value: label,
        label,
        content: (
          <span
            title={label}
            style={{ background: value }}
            className="block h-7 w-7 rounded-full border border-white/25 ring-offset-2 ring-offset-background peer-checked:ring-2 peer-checked:ring-primary peer-focus-visible:ring-2 peer-focus-visible:ring-ring"
          />
        ),
      }))}
    />
  );
}
