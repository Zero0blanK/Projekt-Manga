'use client';

import { actions, useSetting } from '@/lib/app-store';
import {
  ACCENTS,
  DEFAULT_FROST_THEME,
  DEFAULT_INK_THEME,
  DEFAULT_THEME,
  DEFAULT_UI_SCALE,
  DEFAULT_UI_STYLE,
  FROST_THEMES,
  INK_THEMES,
  THEMES,
  UI_SCALES,
  UI_STYLES,
  resolveFrostTheme,
  resolveInkTheme,
  resolveTheme,
  resolveUiStyle,
  shownAccent,
  ACCENT_USES,
  BODY_FONTS,
  CORNER_STYLES,
  HEADING_FONTS,
  NAV_POSITIONS,
} from '@/lib/theme';
import {
  Panel,
  Field,
  Group,
  OptionSelect,
  Select,
  Toggle,
} from '@/components/settings/field-controls';
import {
  COVER_BADGE_POSITIONS,
  COVER_BADGE_POSITION_SETTING,
  COVER_BADGE_STYLES,
  COVER_BADGE_STYLE_SETTING,
  DEFAULT_COVER_BADGE_POSITION,
  DEFAULT_COVER_BADGE_STYLE,
  DOWNLOAD_BADGE_SETTING,
} from '@/lib/cover-badges';
import { Check } from 'lucide-react';
import { TITLE_LAYOUT_SETTING } from '@/components/manga-detail/detail-layout';
import { WATCH_LAYOUT_SETTING } from '@/components/player/watch-helpers';
import {
  LayoutPicker,
  TitleClassicPreview,
  TitlePanelsPreview,
  WatchClassicPreview,
  WatchPanelsPreview,
} from './layout-picker';

/** A miniature of the theme — page background, a raised card, and a line of text — so the
 * choice can be made by eye instead of by guessing what "Dim" means. */
function ThemeCard({
  option,
  selected,
  onSelect,
}: {
  option: Omit<(typeof THEMES)[number], 'id'> & { id: string };
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={`group overflow-hidden rounded-xl border text-left transition ${
        selected ? 'border-primary ring-1 ring-primary/40' : 'border-border/60 hover:border-border'
      }`}
    >
      <div
        className="relative flex h-16 items-end gap-1.5 p-2"
        style={{ background: option.preview.background }}
      >
        <div
          className="h-8 w-6 rounded-sm"
          style={{ background: option.preview.surface }}
          aria-hidden
        />
        <div className="flex-1 space-y-1" aria-hidden>
          <div
            className="h-1.5 w-full rounded-full opacity-90"
            style={{ background: option.preview.foreground }}
          />
          <div
            className="h-1.5 w-2/3 rounded-full opacity-40"
            style={{ background: option.preview.foreground }}
          />
        </div>
        {selected && (
          <span className="absolute right-1.5 top-1.5 grid h-4 w-4 place-items-center rounded-full bg-primary text-primary-foreground">
            <Check className="h-2.5 w-2.5" />
          </span>
        )}
      </div>
      <div className="border-t border-border/50 bg-background/60 px-2.5 py-1.5">
        <div className={`text-xs font-medium ${selected ? 'text-primary' : 'text-foreground'}`}>
          {option.label}
        </div>
        <div className="text-xs text-muted-foreground">{option.hint}</div>
      </div>
    </button>
  );
}

/** An interface style: its name and what it looks like, in words. */
function UiStyleCard({
  option,
  selected,
  onSelect,
}: {
  option: (typeof UI_STYLES)[number];
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={`relative rounded-xl border px-3 py-2.5 text-left transition ${
        selected ? 'border-primary ring-1 ring-primary/40' : 'border-border/60 hover:border-border'
      }`}
    >
      <div className={`text-sm font-medium ${selected ? 'text-primary' : 'text-foreground'}`}>
        {option.label}
      </div>
      <div className="mt-0.5 pr-5 text-xs text-muted-foreground">{option.hint}</div>
      {selected && (
        <span className="absolute right-2 top-2 grid h-4 w-4 place-items-center rounded-full bg-primary text-primary-foreground">
          <Check className="h-2.5 w-2.5" />
        </span>
      )}
    </button>
  );
}

export function AppearancePanel() {
  // Stored values are lowercase ids; lowercasing also normalizes legacy capitalised values ("Dark").
  const storedTheme = String(useSetting('theme', DEFAULT_THEME)).toLowerCase();
  const uiStyle = resolveUiStyle(useSetting('uiStyle', DEFAULT_UI_STYLE));
  const frost = uiStyle === 'frost';
  const ink = uiStyle === 'ink';
  const storedFrostTheme = String(useSetting('frostTheme', DEFAULT_FROST_THEME)).toLowerCase();
  const storedInkTheme = String(useSetting('inkTheme', DEFAULT_INK_THEME)).toLowerCase();
  const accent = shownAccent(useSetting('accent', ''), uiStyle, storedFrostTheme, storedInkTheme);
  const customAccent = !ACCENTS.some((a) => a.value.toLowerCase() === accent.toLowerCase());
  const storedPalette = frost ? storedFrostTheme : ink ? storedInkTheme : storedTheme;
  const autoPalette = frost
    ? resolveFrostTheme('auto')
    : ink
      ? resolveInkTheme('auto')
      : resolveTheme('auto');

  return (
    <div className="space-y-6">
      <Panel title="Appearance" subtitle="Interface style, theme, accent, and interface scale">
        <div>
          <div className="text-sm font-medium text-foreground">Interface style</div>
          <div className="mt-1 text-xs text-muted-foreground">
            Each style has its own themes below; your accent works with all of them.
          </div>
          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
            {UI_STYLES.map((style) => (
              <UiStyleCard
                key={style.id}
                option={style}
                selected={uiStyle === style.id}
                onSelect={() => actions.setSetting('uiStyle', style.id)}
              />
            ))}
          </div>
        </div>

        <div>
          <div className="text-sm font-medium text-foreground">Theme</div>
          <div className="mt-1 text-xs text-muted-foreground">
            {storedPalette === 'auto'
              ? `Following your system — currently ${autoPalette}.`
              : 'Applied instantly, and before the page paints on your next visit.'}
          </div>
          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
            {frost
              ? FROST_THEMES.map((t) => (
                  <ThemeCard
                    key={t.id}
                    option={t}
                    selected={storedFrostTheme === t.id}
                    onSelect={() => actions.setSetting('frostTheme', t.id)}
                  />
                ))
              : ink
                ? INK_THEMES.map((t) => (
                    <ThemeCard
                      key={t.id}
                      option={t}
                      selected={storedInkTheme === t.id}
                      onSelect={() => actions.setSetting('inkTheme', t.id)}
                    />
                  ))
                : THEMES.map((t) => (
                    <ThemeCard
                      key={t.id}
                      option={t}
                      selected={storedTheme === t.id}
                      onSelect={() => actions.setSetting('theme', t.id)}
                    />
                  ))}
          </div>
        </div>

        {frost && (
          <Field
            label="Glass effects"
            hint="Frosted, see-through cards, menus and navigation. Off gives solid surfaces"
          >
            <Toggle settingKey="frostGlass" defaultOn />
          </Field>
        )}

        {ink && (
          <Field
            label="Screentone"
            hint="A faint dot pattern on the page, like manga screentone. Off gives a plain page"
          >
            <Toggle settingKey="inkTone" defaultOn />
          </Field>
        )}

        <Field label="Accent color" hint="Buttons, links, focus rings, and progress bars">
          <div className="flex flex-col items-end gap-2.5">
            <div className="flex flex-wrap justify-end gap-2">
              {ACCENTS.map((c) => (
                <button
                  type="button"
                  key={c.value}
                  onClick={() => actions.setSetting('accent', c.value)}
                  title={c.label}
                  aria-label={c.label}
                  aria-pressed={accent.toLowerCase() === c.value.toLowerCase()}
                  className={`h-7 w-7 rounded-full ring-offset-2 ring-offset-background transition ${
                    accent.toLowerCase() === c.value.toLowerCase()
                      ? 'ring-2 ring-foreground'
                      : 'hover:scale-110'
                  }`}
                  style={{ background: c.value }}
                />
              ))}
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <span className={customAccent ? 'text-primary' : ''}>Custom</span>
              <input
                type="color"
                value={accent}
                onChange={(e) => actions.setSetting('accent', e.target.value)}
                aria-label="Custom accent color"
                className={`h-6 w-10 cursor-pointer rounded border bg-transparent ${
                  customAccent ? 'border-primary' : 'border-border/60'
                }`}
              />
              <button
                type="button"
                onClick={() => actions.setSetting('accent', '')}
                className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              >
                Reset
              </button>
            </label>
          </div>
        </Field>
      </Panel>

      <Panel title="Look" subtitle="Corners, type and how much colour">
        <Field label="Corners" hint="Cards, buttons and covers. Pills stay round">
          <Select
            settingKey="corners"
            options={[...CORNER_STYLES]}
            defaultValue={CORNER_STYLES[0]}
          />
        </Field>
        <Field label="Heading font" hint="Page titles and the big numbers">
          <Select
            settingKey="headingFont"
            options={[...HEADING_FONTS]}
            defaultValue={HEADING_FONTS[0]}
          />
        </Field>
        <Field
          label="Body font"
          hint="Everything else. Atkinson Hyperlegible keeps similar letters apart"
        >
          <Select settingKey="bodyFont" options={[...BODY_FONTS]} defaultValue={BODY_FONTS[0]} />
        </Field>
        <Field
          label="Accent colour on"
          hint="Hover only keeps links and icons neutral until pointed at; buttons and progress keep it"
        >
          <Select settingKey="accentUse" options={[...ACCENT_USES]} defaultValue={ACCENT_USES[0]} />
        </Field>
      </Panel>

      <Panel title="Navigation bar" subtitle="The bar at the top of every page">
        <Field label="Labels" hint="Names under the icons">
          <Toggle settingKey="navLabels" />
        </Field>
        <Field label="Position on phones" hint="Bottom is easier to reach with a thumb">
          <Select
            settingKey="navPosition"
            options={[...NAV_POSITIONS]}
            defaultValue={NAV_POSITIONS[0]}
          />
        </Field>
      </Panel>

      <Panel title="Library page" subtitle="What sits above your titles">
        <Field
          label="Continue reading & watching"
          hint="The card for the title you were last reading or watching"
        >
          <Toggle settingKey="showContinueReading" defaultOn />
        </Field>
        <Field label="Library counts" hint="Titles, in progress and bookmarked, under the heading">
          <Toggle settingKey="showLibraryStats" defaultOn />
        </Field>
      </Panel>

      <Panel title="Page layouts" subtitle="How title pages and the player are arranged">
        <LayoutPicker
          settingKey={TITLE_LAYOUT_SETTING}
          label="Title page"
          hint="Manga and anime pages, in the library and in sources"
          defaultValue="Classic"
          options={[
            {
              value: 'Classic',
              label: 'Classic',
              hint: 'Cover and details over the backdrop, chapters below',
              preview: <TitleClassicPreview />,
            },
            {
              value: 'Panels',
              label: 'Panels',
              hint: 'Cover and stats in a side card, details and chapters in panels beside it',
              preview: <TitlePanelsPreview />,
            },
          ]}
        />
        <LayoutPicker
          settingKey={WATCH_LAYOUT_SETTING}
          label="Watch page"
          hint="Where the player, episodes and show details sit while watching"
          defaultValue="Panels"
          options={[
            {
              value: 'Panels',
              label: 'Panels',
              hint: 'Player with a control strip, episode and show cards under it, episodes beside',
              preview: <WatchPanelsPreview />,
            },
            {
              value: 'Classic',
              label: 'Classic',
              hint: 'Title above the player, a toolbar of buttons, a short show card',
              preview: <WatchClassicPreview />,
            },
          ]}
        />
      </Panel>

      <Panel title="Layout" subtitle="How much fits on screen">
        <Field label="Interface scale" hint="Scales text, spacing and controls">
          <Select settingKey="uiScale" options={[...UI_SCALES]} defaultValue={DEFAULT_UI_SCALE} />
        </Field>
        <Field label="Interface density" hint="Padding inside cards and settings rows">
          <Select
            settingKey="density"
            options={['Comfortable', 'Compact', 'Cozy']}
            defaultValue="Comfortable"
          />
        </Field>
        <Field label="Library grid size" hint="Cover size in the library and Discover grids">
          <Select
            settingKey="gridSize"
            options={['Small', 'Medium', 'Large']}
            defaultValue="Medium"
          />
        </Field>
      </Panel>

      <Panel title="Cover badges" subtitle="The counts on library covers">
        <Field label="Cover badge position" hint="A corner of the cover, or a line under the title">
          <OptionSelect
            settingKey={COVER_BADGE_POSITION_SETTING}
            options={[...COVER_BADGE_POSITIONS]}
            defaultValue={DEFAULT_COVER_BADGE_POSITION}
          />
        </Field>
        <Field
          label="Cover badge style"
          hint="Joined: one block with a coloured number per count. Pills: a labelled chip each"
        >
          <OptionSelect
            settingKey={COVER_BADGE_STYLE_SETTING}
            options={[...COVER_BADGE_STYLES]}
            defaultValue={DEFAULT_COVER_BADGE_STYLE}
          />
        </Field>
        <Field
          label="Unread count on covers"
          hint="Chapters or episodes not finished yet, in the accent colour"
        >
          <Toggle settingKey="showUnreadBadge" defaultOn />
        </Field>
        <Field label="Download count on covers" hint="Chapters downloaded for offline reading">
          <Toggle settingKey={DOWNLOAD_BADGE_SETTING} />
        </Field>
        <Field
          label="Chapter & episode count on covers"
          hint="How many chapters or episodes the title has"
        >
          <Toggle settingKey="showChapterBadge" defaultOn />
        </Field>
      </Panel>

      <Panel title="Motion" subtitle="Animation and transitions">
        <Group label="Accessibility" />
        <Field label="Opening animation" hint="The splash shown when the app starts">
          <Toggle settingKey="showSplash" defaultOn />
        </Field>
        <Field label="Reduce motion" hint="Near-instant transitions everywhere">
          <Toggle settingKey="reduceMotion" />
        </Field>
        <Field
          label="Smooth scrolling"
          hint="Glide pages and the long-strip reader with the wheel, and animate jumps to a page or chapter"
        >
          <Toggle settingKey="smoothScroll" defaultOn />
        </Field>
      </Panel>
    </div>
  );
}
