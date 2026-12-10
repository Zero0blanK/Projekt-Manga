'use client';

/**
 * The reader's settings, in sections shared by Settings › Reader and the reader's side
 * panel. Values go through `SettingScopeContext`, so the side panel can point some of them
 * at one title.
 */

import { useContext } from 'react';
import {
  CompactFieldsContext,
  Field,
  Group,
  Select,
  Toggle,
  NumberSelect,
  Range,
  ActionButton,
  useFieldSetting,
} from '@/components/settings/field-controls';
import { PAGE_LAYOUTS, actions } from '@/lib/app-store';
import {
  READER_AUTO_TRANSLATE,
  READER_TRANSLATE_TARGET,
  TRANSLATE_LANGUAGES,
} from '@/lib/page-translation';
import {
  DEFAULT_PAGE_PREFETCH,
  DEFAULT_CHAPTER_PREFETCH,
  PAGE_PREFETCH_OPTIONS,
  CHAPTER_PREFETCH_OPTIONS,
  READER_BACKGROUNDS,
  DEFAULT_READER_BACKGROUND,
  DEFAULT_BRIGHTNESS,
  DEFAULT_STRIP_GAP,
  SCROLL_SPEED_MIN,
  SCROLL_SPEED_MAX,
  SCROLL_SPEED_STEP,
  DEFAULT_SCROLL_SPEED,
  formatScrollSpeed,
  DEFAULT_AUTO_SCROLL_SPEED,
  AUTO_SCROLL_PIXELS_PER_SECOND,
} from '@/lib/reader-settings';
import { TAP_ACTIONS } from '@/lib/reader-preferences';
import { MARK_DUPLICATES_READ, SHOW_CHAPTER_GAPS } from '@/lib/chapter-gaps';
import {
  COLOR_FILTERS,
  READER_COLOR_FILTER,
  READER_CROP_BORDERS,
  READER_TINT,
  READER_TINT_STRENGTH,
  READER_TINTS,
  READER_TINT_CUSTOM,
  READER_TINT_BLEND,
  DEFAULT_TINT_CUSTOM,
  TINT_BLENDS,
  READER_ROTATE_WIDE,
  READER_SWAP_SPREAD,
  DEFAULT_TINT_STRENGTH,
  TINT_STRENGTH_MAX,
  TINT_STRENGTH_MIN,
  READER_SPLIT_WIDE,
} from '@/lib/page-image';
import { SKIP_DUPLICATE_CHAPTERS, SKIP_READ_CHAPTERS } from '@/lib/chapter-skip';
import { SKIP_FILTERED_CHAPTERS } from '@/lib/chapter-filter';
import { READER_GUIDED_VIEW } from '@/lib/panel-detect';
import { READER_ENHANCE } from '@/lib/enhance';
import { ZoneLayoutPreview, describeZoneAction } from '@/components/reader/zone-layout-preview';
import {
  READER_ZONE_LAYOUT,
  ZONE_LAYOUTS,
  ZONE_LAYOUT_HINTS,
  type ZoneLayout,
} from '@/lib/click-zones';

const DIRECTIONS = ['Right to left', 'Left to right', 'Vertical (webtoon)'];

/** The layout in effect, as the reader picks its viewer from it. */
function useLayout() {
  const [direction] = useFieldSetting('readingDirection', 'Right to left');
  const [pageLayout] = useFieldSetting('pageLayout', 'Two-page spread');
  // Vertical reading forces the long-strip viewer, so the paged-only options don't apply.
  const longStrip = direction === 'Vertical (webtoon)' || pageLayout === 'Long strip';
  return { direction, pageLayout, longStrip };
}

export function DirectionField() {
  return (
    <Field label="Reading direction">
      <Select settingKey="readingDirection" options={DIRECTIONS} defaultValue="Right to left" />
    </Field>
  );
}

/** Page layout, zoom and scrolling. */
export function LayoutFields({
  /** Left out where the page layout has its own control (the reader's side panel). */
  withPageLayout = true,
}: {
  withPageLayout?: boolean;
}) {
  const { pageLayout, longStrip } = useLayout();
  return (
    <>
      {withPageLayout && (
        <Field
          label="Page layout"
          hint={longStrip ? 'Vertical reading always uses the long strip' : undefined}
        >
          <Select
            settingKey="pageLayout"
            options={[...PAGE_LAYOUTS]}
            defaultValue="Two-page spread"
          />
        </Field>
      )}
      <Field label="Zoom behavior" disabled={longStrip}>
        <Select
          settingKey="zoomBehavior"
          options={['Fit width', 'Fit height', 'Original', 'Smart']}
          defaultValue="Smart"
        />
      </Field>
      <Field
        label="Offset first page"
        hint="Show page 1 alone so spreads pair correctly"
        disabled={longStrip || pageLayout !== 'Two-page spread'}
      >
        <Toggle settingKey="offsetFirstPage" />
      </Field>
      <Field label="Page gap" hint="Space between pages in the long strip" disabled={!longStrip}>
        <NumberSelect
          settingKey="stripGap"
          options={[0, 4, 8, 16, 24]}
          defaultValue={DEFAULT_STRIP_GAP}
          format={(n) => (n === 0 ? 'Seamless' : `${n} px`)}
        />
      </Field>
      <Field
        label="Scroll speed"
        hint="Distance per mouse-wheel step in the long strip"
        disabled={!longStrip}
      >
        <Range
          settingKey="readerScrollSpeed"
          min={SCROLL_SPEED_MIN}
          max={SCROLL_SPEED_MAX}
          step={SCROLL_SPEED_STEP}
          defaultValue={DEFAULT_SCROLL_SPEED}
          format={formatScrollSpeed}
        />
      </Field>
      <Field label="Auto-scroll" hint="Start scrolling when a chapter opens" disabled={!longStrip}>
        <Toggle settingKey="readerAutoScroll" />
      </Field>
      <Field label="Auto-scroll speed" nested disabled={!longStrip}>
        <Range
          settingKey="readerAutoScrollSpeed"
          min={1}
          max={AUTO_SCROLL_PIXELS_PER_SECOND.length}
          step={1}
          defaultValue={DEFAULT_AUTO_SCROLL_SPEED}
          format={(n) => `${n}×`}
        />
      </Field>
    </>
  );
}

/** Crop, split, rotate and swap: how each page is cut and turned. */
export function PageShapeFields() {
  const { pageLayout, longStrip } = useLayout();
  const [splitWide] = useFieldSetting(READER_SPLIT_WIDE, false);
  return (
    <>
      <Field label="Crop borders" hint="Trim white or black margins around each page">
        <Toggle settingKey={READER_CROP_BORDERS} />
      </Field>
      <Field
        label="Split wide pages"
        hint="Show double-page spreads as two pages in single-page mode"
        disabled={longStrip || pageLayout !== 'Single page'}
      >
        <Toggle settingKey={READER_SPLIT_WIDE} />
      </Field>
      <Field
        label="Guided view"
        hint="Read panel by panel: next and previous move between a page's panels first"
        disabled={longStrip || pageLayout !== 'Single page'}
      >
        <Toggle settingKey={READER_GUIDED_VIEW} />
      </Field>
      <Field
        label="Rotate wide pages"
        hint="Turn double-page spreads on their side in single-page mode, to use the screen's height"
        disabled={longStrip || pageLayout !== 'Single page' || splitWide}
      >
        <Toggle settingKey={READER_ROTATE_WIDE} />
      </Field>
      <Field
        label="Swap spread order"
        hint="For releases whose two-page spreads come out the wrong way round"
        disabled={longStrip || pageLayout !== 'Two-page spread'}
      >
        <Toggle settingKey={READER_SWAP_SPREAD} />
      </Field>
    </>
  );
}

const ZONE_ACTIONS_HINT =
  'Direction advances on the left for right-to-left reading; Opposite advances on the right for left-to-right reading.';

export function ClickZoneFields() {
  const { direction } = useLayout();
  const [leftTap] = useFieldSetting('readerTapLeft', 'Direction');
  const [centerTap] = useFieldSetting('readerTapCenter', 'Controls');
  const [rightTap] = useFieldSetting('readerTapRight', 'Opposite');
  const [zoneLayout] = useFieldSetting(READER_ZONE_LAYOUT, 'Thirds');
  const rtl = direction === 'Right to left';
  const compact = useContext(CompactFieldsContext);
  const reset = () => {
    actions.setSetting(READER_ZONE_LAYOUT, 'Thirds');
    actions.setSetting('readerTapLeft', 'Direction');
    actions.setSetting('readerTapCenter', 'Controls');
    actions.setSetting('readerTapRight', 'Opposite');
  };
  const labels = {
    left: `Left zone: ${describeZoneAction(String(leftTap), rtl)}`,
    center: `Center zone: ${describeZoneAction(String(centerTap), rtl)}`,
    right: `Right zone: ${describeZoneAction(String(rightTap), rtl)}`,
  };
  if (compact)
    return (
      <>
        <Field
          label="Layout"
          hint={ZONE_LAYOUT_HINTS[zoneLayout as ZoneLayout] ?? ZONE_LAYOUT_HINTS.Thirds}
        >
          <Select
            settingKey={READER_ZONE_LAYOUT}
            options={[...ZONE_LAYOUTS]}
            defaultValue="Thirds"
          />
        </Field>
        <Field label="Left zone" hint={ZONE_ACTIONS_HINT} disabled={zoneLayout === 'Off'}>
          <Select settingKey="readerTapLeft" options={[...TAP_ACTIONS]} defaultValue="Direction" />
        </Field>
        <Field label="Center zone" disabled={zoneLayout === 'Off'}>
          <Select settingKey="readerTapCenter" options={[...TAP_ACTIONS]} defaultValue="Controls" />
        </Field>
        <Field label="Right zone" hint={ZONE_ACTIONS_HINT} disabled={zoneLayout === 'Off'}>
          <Select settingKey="readerTapRight" options={[...TAP_ACTIONS]} defaultValue="Opposite" />
        </Field>
        <div className="flex items-end justify-between gap-3 pt-3 text-muted-foreground">
          {zoneLayout !== 'Off' && (
            <ZoneLayoutPreview compact layout={zoneLayout} labels={labels} />
          )}
          <button
            type="button"
            onClick={reset}
            className="shrink-0 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          >
            Reset
          </button>
        </div>
      </>
    );
  return (
    <>
      <Field
        label="Layout"
        hint={ZONE_LAYOUT_HINTS[zoneLayout as ZoneLayout] ?? ZONE_LAYOUT_HINTS.Thirds}
      >
        <Select settingKey={READER_ZONE_LAYOUT} options={[...ZONE_LAYOUTS]} defaultValue="Thirds" />
      </Field>
      <Field label="Left zone" disabled={zoneLayout === 'Off'}>
        <Select settingKey="readerTapLeft" options={[...TAP_ACTIONS]} defaultValue="Direction" />
      </Field>
      <Field label="Center zone" disabled={zoneLayout === 'Off'}>
        <Select settingKey="readerTapCenter" options={[...TAP_ACTIONS]} defaultValue="Controls" />
      </Field>
      <Field label="Right zone" disabled={zoneLayout === 'Off'}>
        <Select settingKey="readerTapRight" options={[...TAP_ACTIONS]} defaultValue="Opposite" />
      </Field>
      {zoneLayout !== 'Off' && (
        <div
          aria-label="Click zone preview"
          className="border-t border-border/50 pt-4 text-muted-foreground"
        >
          <ZoneLayoutPreview layout={zoneLayout} className="mx-auto w-40" labels={labels} />
        </div>
      )}
      <p className="text-xs text-muted-foreground">{ZONE_ACTIONS_HINT}</p>
      <div>
        <ActionButton onClick={reset}>Reset click zones</ActionButton>
      </div>
    </>
  );
}

export function ChapterFields() {
  return (
    <>
      <Field label="Show missing chapters" hint="Flag gaps in chapter numbers in the list">
        <Toggle settingKey={SHOW_CHAPTER_GAPS} defaultOn />
      </Field>
      <Field
        label="Mark duplicates read"
        hint="Reading a chapter marks its other groups' releases read too"
      >
        <Toggle settingKey={MARK_DUPLICATES_READ} />
      </Field>
      <Field
        label="Skip read chapters"
        hint="Next and previous chapter pass over ones you have already read"
      >
        <Toggle settingKey={SKIP_READ_CHAPTERS} />
      </Field>
      <Field
        label="Skip filtered chapters"
        hint="Next and previous chapter pass over ones the title's chapter-list filter hides"
      >
        <Toggle settingKey={SKIP_FILTERED_CHAPTERS} />
      </Field>
      <Field
        label="Skip duplicate chapters"
        hint="Off: each scanlation group's release is read in turn. On: one release per chapter. A group's own repeats always count once"
      >
        <Toggle settingKey={SKIP_DUPLICATE_CHAPTERS} />
      </Field>
      <Field
        label="Automatically advance to next chapter"
        hint="Continue into the next chapter when you reach the end of one"
      >
        <Toggle settingKey="readerAutoAdvance" defaultOn />
      </Field>
    </>
  );
}

/** Background, brightness, colour filter, tint and enhancing. */
export function ColourFields({
  /** Left out where background and brightness have their own controls (the side panel). */
  withBasics = true,
}: {
  withBasics?: boolean;
}) {
  const [tint] = useFieldSetting(READER_TINT, 'None');
  const [customTint, setCustomTint] = useFieldSetting(READER_TINT_CUSTOM, DEFAULT_TINT_CUSTOM);
  return (
    <>
      {withBasics && (
        <>
          <Field label="Reader background">
            <Select
              settingKey="readerBackground"
              options={READER_BACKGROUNDS.map((b) => b.label)}
              defaultValue={DEFAULT_READER_BACKGROUND}
            />
          </Field>
          <Field label="Brightness" hint="Dims the page without touching your screen settings">
            <Range
              settingKey="readerBrightness"
              min={30}
              max={100}
              step={5}
              defaultValue={DEFAULT_BRIGHTNESS}
              format={(n) => `${n}%`}
            />
          </Field>
        </>
      )}
      <Field label="Colour filter" hint="Recolour pages for comfort or night reading">
        <Select settingKey={READER_COLOR_FILTER} options={[...COLOR_FILTERS]} defaultValue="None" />
      </Field>
      <Field label="Tint" hint="Lay a colour over pages, like a night-light">
        <Select
          settingKey={READER_TINT}
          options={READER_TINTS.map((t) => t.label)}
          defaultValue="None"
        />
      </Field>
      <Field label="Tint strength" nested disabled={tint === 'None'}>
        <Range
          settingKey={READER_TINT_STRENGTH}
          min={TINT_STRENGTH_MIN}
          max={TINT_STRENGTH_MAX}
          step={5}
          defaultValue={DEFAULT_TINT_STRENGTH}
          format={(n) => `${n}%`}
        />
      </Field>
      {tint === 'Custom' && (
        <Field label="Custom tint colour" nested>
          <input
            type="color"
            aria-label="Custom tint colour"
            value={/^#[0-9a-f]{6}$/i.test(customTint) ? customTint : DEFAULT_TINT_CUSTOM}
            onChange={(event) => setCustomTint(event.target.value)}
            className="h-8 w-14 cursor-pointer rounded border border-border/60 bg-transparent"
          />
        </Field>
      )}
      <Field
        label="Tint blend"
        hint="Multiply tints the paper, Screen lightens, Overlay deepens contrast"
        nested
        disabled={tint === 'None'}
      >
        <Select settingKey={READER_TINT_BLEND} options={[...TINT_BLENDS]} defaultValue="Multiply" />
      </Field>
      <Field
        label="Enhance low-resolution pages"
        hint="Upscale and sharpen pages smaller than the screen, on your graphics card"
      >
        <Toggle settingKey={READER_ENHANCE} />
      </Field>
    </>
  );
}

export function TranslateFields() {
  return (
    <>
      <Field
        label="Translate pages into"
        hint="Right-click a Japanese page and choose Translate page, or Translate all pages for the chapter"
      >
        <Select
          settingKey={READER_TRANSLATE_TARGET}
          options={TRANSLATE_LANGUAGES.map(([name]) => name)}
          defaultValue="English"
        />
      </Field>
      <Field
        label="Translate pages automatically"
        hint="Each Japanese page is translated as soon as it loads, one at a time. Show original on a page keeps it as it is"
      >
        <Toggle settingKey={READER_AUTO_TRANSLATE} />
      </Field>
    </>
  );
}

/** The page counter, the reader's controls and the screen. */
export function ChromeFields() {
  return (
    <>
      <Field label="Show page number" hint="A small counter in the corner while reading">
        <Toggle settingKey="showPageNumber" defaultOn />
      </Field>
      <Field label="Immersive mode" hint="Hide the header and progress bar while reading">
        <Toggle settingKey="immersiveMode" defaultOn />
      </Field>
      <Field
        label="Hide controls when scrolling down"
        hint="Hide them as soon as you scroll down. In long strip they come back when you point at the top or bottom edge"
        nested
      >
        <Toggle settingKey="readerHideChromeOnScroll" defaultOn />
      </Field>
      <Field label="Keep screen awake" hint="Keep the screen on while reading">
        <Toggle settingKey="keepScreenAwake" />
      </Field>
    </>
  );
}

export function PreloadFields() {
  const [preloadNextChapter] = useFieldSetting('preloadNextChapter', true);
  return (
    <>
      <Group label="Within a chapter" />
      <Field label="Pages to preload ahead" hint="Pages loaded ahead of the one you're on">
        <NumberSelect
          settingKey="pagePrefetchAhead"
          options={[...PAGE_PREFETCH_OPTIONS]}
          defaultValue={DEFAULT_PAGE_PREFETCH}
          format={(n) => `${n} page${n === 1 ? '' : 's'}`}
        />
      </Field>

      <Group label="Across chapters" />
      <Field
        label="Preload next chapter"
        hint="Warm the following chapter as you near the end of this one"
      >
        <Toggle settingKey="preloadNextChapter" defaultOn />
      </Field>
      <Field
        label="Chapters to preload"
        hint="How far ahead to preload"
        nested
        disabled={!preloadNextChapter}
      >
        <NumberSelect
          settingKey="chapterPrefetchCount"
          options={[...CHAPTER_PREFETCH_OPTIONS]}
          defaultValue={DEFAULT_CHAPTER_PREFETCH}
          format={(n) => `${n} chapter${n === 1 ? '' : 's'}`}
        />
      </Field>
    </>
  );
}
