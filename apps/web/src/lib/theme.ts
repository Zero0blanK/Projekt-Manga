/** Must match `app-store` storage key; read by the inline `<head>` script before hydration. */
export const APP_STATE_STORAGE_KEY = 'projekt-manga:state:v1';

export type ThemeId = 'aya' | 'dark' | 'dim' | 'midnight' | 'light' | 'paper' | 'auto';

export type ThemeOption = {
  id: ThemeId;
  label: string;
  hint: string;
  preview: { background: string; surface: string; foreground: string };
};

export const THEMES: ThemeOption[] = [
  {
    id: 'aya',
    label: 'Aya',
    hint: 'Navy and cyan, from the app icon',
    preview: { background: '#131720', surface: '#1c2230', foreground: '#eef2f8' },
  },
  {
    id: 'dark',
    label: 'Dark',
    hint: 'Warm near-black',
    preview: { background: '#16130f', surface: '#221e19', foreground: '#f4f0ea' },
  },
  {
    id: 'dim',
    label: 'Dim',
    hint: 'Softer, lifted greys',
    preview: { background: '#2a2621', surface: '#35302a', foreground: '#f4f0ea' },
  },
  {
    id: 'midnight',
    label: 'Midnight',
    hint: 'True black, for OLED',
    preview: { background: '#000000', surface: '#0d0d0d', foreground: '#f2f2f2' },
  },
  {
    id: 'light',
    label: 'Light',
    hint: 'Warm off-white',
    preview: { background: '#faf8f5', surface: '#ffffff', foreground: '#2b2621' },
  },
  {
    id: 'paper',
    label: 'Paper',
    hint: 'Sepia, easy on the eyes',
    preview: { background: '#f3e9d8', surface: '#faf3e6', foreground: '#3a2f22' },
  },
  {
    id: 'auto',
    label: 'Auto',
    hint: 'Follows your system',
    preview: { background: '#131720', surface: '#faf8f5', foreground: '#8a8378' },
  },
];

export const LIGHT_THEMES: string[] = ['light', 'paper'];

// The app icon's colours: Aya's navy page and her cyan frame.
export const DEFAULT_THEME: ThemeId = 'aya';
export const DEFAULT_ACCENT = '#23a7e0';

export const ACCENTS: Array<{ value: string; label: string }> = [
  { value: '#23a7e0', label: 'Aya' },
  { value: '#e9a25a', label: 'Amber' },
  { value: '#f2795b', label: 'Coral' },
  { value: '#ff7f9f', label: 'Rose' },
  { value: '#c07fff', label: 'Violet' },
  { value: '#7fb1ff', label: 'Azure' },
  { value: '#5ad1d1', label: 'Teal' },
  { value: '#7fffb5', label: 'Mint' },
  { value: '#c9d16a', label: 'Citron' },
  { value: '#6b8f6b', label: 'Sage' },
];

export type UiStyle = 'classic' | 'frost' | 'ink';

export const UI_STYLES: Array<{ id: UiStyle; label: string; hint: string }> = [
  { id: 'classic', label: 'Classic', hint: 'Clean and roomy, with subtle corners' },
  { id: 'frost', label: 'Frost', hint: 'Frosted glass, compact and quiet' },
  { id: 'ink', label: 'Ink', hint: 'Bold outlines and hard shadows, like a comic panel' },
];

export const DEFAULT_UI_STYLE: UiStyle = 'classic';

export function resolveUiStyle(value: unknown): UiStyle {
  return value === 'frost' || value === 'ink' ? value : DEFAULT_UI_STYLE;
}

export type FrostThemeId = 'aya' | 'original' | 'dark' | 'midnight' | 'warm' | 'light' | 'auto';

export type FrostThemeOption = Omit<ThemeOption, 'id'> & { id: FrostThemeId };

export const FROST_THEMES: FrostThemeOption[] = [
  {
    id: 'aya',
    label: 'Aya',
    hint: 'Navy and cyan, from the app icon',
    preview: { background: '#131720', surface: '#1c2230', foreground: '#eef2f8' },
  },
  {
    id: 'original',
    label: 'Original',
    hint: 'Near-black, sage accent',
    preview: { background: '#0c0c0c', surface: '#151515', foreground: '#f0efec' },
  },
  {
    id: 'dark',
    label: 'Dark',
    hint: 'True black, brighter text',
    preview: { background: '#000000', surface: '#111111', foreground: '#ffffff' },
  },
  {
    id: 'midnight',
    label: 'Midnight',
    hint: 'Deep navy, indigo accent',
    preview: { background: '#080c18', surface: '#101428', foreground: '#eeeef8' },
  },
  {
    id: 'warm',
    label: 'Warm',
    hint: 'Brown and amber',
    preview: { background: '#100e08', surface: '#1c1810', foreground: '#f5f0e0' },
  },
  {
    id: 'light',
    label: 'Light',
    hint: 'Warm paper',
    preview: { background: '#e2deda', surface: '#f5f2ec', foreground: '#080806' },
  },
  {
    id: 'auto',
    label: 'Auto',
    hint: 'Aya or Light, as your system',
    preview: { background: '#131720', surface: '#f5f2ec', foreground: '#8a8880' },
  },
];

export const DEFAULT_FROST_THEME: FrostThemeId = 'aya';

export function resolveFrostTheme(theme: unknown): Exclude<FrostThemeId, 'auto'> {
  const id = String(theme || DEFAULT_FROST_THEME).toLowerCase();
  if (id === 'auto') {
    return typeof window !== 'undefined' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'aya'
      : 'light';
  }
  return (FROST_THEMES.some((t) => t.id === id) ? id : DEFAULT_FROST_THEME) as Exclude<
    FrostThemeId,
    'auto'
  >;
}

export const FROST_ACCENTS: Record<Exclude<FrostThemeId, 'auto'>, string> = {
  aya: DEFAULT_ACCENT,
  original: '#6b8f6b',
  dark: '#7aaa7a',
  midnight: '#6a7ab8',
  warm: '#c0902a',
  light: '#3f9142',
};

export type InkThemeId = 'aya' | 'paper' | 'blueprint' | 'night' | 'auto';

export type InkThemeOption = Omit<ThemeOption, 'id'> & { id: InkThemeId };

export const INK_THEMES: InkThemeOption[] = [
  {
    id: 'aya',
    label: 'Aya',
    hint: 'Navy page, black ink, cyan accent',
    preview: { background: '#2d364c', surface: '#1a202e', foreground: '#eef2f8' },
  },
  {
    id: 'paper',
    label: 'Paper',
    hint: 'Black ink on cream, red accent',
    preview: { background: '#fbf6ea', surface: '#ffffff', foreground: '#111111' },
  },
  {
    id: 'blueprint',
    label: 'Blueprint',
    hint: 'Pale blue page, blue accent',
    preview: { background: '#dfeafe', surface: '#ffffff', foreground: '#111111' },
  },
  {
    id: 'night',
    label: 'Night',
    hint: 'Slate page, black ink, yellow accent',
    preview: { background: '#2c2b33', surface: '#1d1c22', foreground: '#f4efe4' },
  },
  {
    id: 'auto',
    label: 'Auto',
    hint: 'Aya or Paper, as your system',
    preview: { background: '#2d364c', surface: '#fbf6ea', foreground: '#6b6873' },
  },
];

export const DEFAULT_INK_THEME: InkThemeId = 'aya';

export function resolveInkTheme(theme: unknown): Exclude<InkThemeId, 'auto'> {
  const id = String(theme || DEFAULT_INK_THEME).toLowerCase();
  if (id === 'auto') {
    return typeof window !== 'undefined' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'aya'
      : 'paper';
  }
  return (INK_THEMES.some((t) => t.id === id) ? id : DEFAULT_INK_THEME) as Exclude<
    InkThemeId,
    'auto'
  >;
}

export const INK_ACCENTS: Record<Exclude<InkThemeId, 'auto'>, string> = {
  aya: DEFAULT_ACCENT,
  paper: '#ff5f4a',
  blueprint: '#5294ff',
  night: '#facc00',
};

/** Ink's palettes drawn on a dark page. */
const DARK_INK_THEMES: InkThemeId[] = ['aya', 'night'];

const FROST_TYPE_SCALE = 13 / 14;

/** Returns the active custom accent hex, or null to fall back to the style/palette default. */
export function effectiveAccent(accent: unknown, uiStyle: unknown, theme?: string): string | null {
  if (isValidAccent(accent)) return accent;
  if (resolveUiStyle(uiStyle) !== 'classic') return null;
  return theme && LIGHT_THEMES.includes(theme) ? null : DEFAULT_ACCENT;
}

export function shownAccent(
  accent: unknown,
  uiStyle: unknown,
  frostTheme: unknown,
  inkTheme?: unknown,
): string {
  const style = resolveUiStyle(uiStyle);
  return (
    effectiveAccent(accent, style) ??
    (style === 'ink'
      ? INK_ACCENTS[resolveInkTheme(inkTheme)]
      : FROST_ACCENTS[resolveFrostTheme(frostTheme)]) ??
    DEFAULT_ACCENT
  );
}

export const UI_SCALES = ['90%', '100%', '110%', '125%'] as const;

export const CORNER_STYLES = ['Style default', 'No corners', 'Sharp', 'Round'] as const;
export const HEADING_FONTS = ['Style default', 'Serif', 'Sans'] as const;
export const BODY_FONTS = ['Style default', 'Inter', 'Atkinson Hyperlegible'] as const;
export const ACCENT_USES = ['Everywhere', 'Hover only'] as const;
export const NAV_POSITIONS = ['Top', 'Sidebar', 'Bottom'] as const;

function attributeValue(options: readonly string[], value: unknown): string | null {
  const index = options.indexOf(String(value));
  return index > 0 ? options[index].toLowerCase().replace(/\s+/g, '-') : null;
}
export const DEFAULT_UI_SCALE = '100%';

// WCAG equal-contrast pivot: sqrt(0.0525) - 0.05
const ACCENT_LUMINANCE_PIVOT = 0.1791;
const ACCENT_FG_DARK = 'oklch(0.18 0.02 60)';
const ACCENT_FG_LIGHT = 'oklch(0.99 0.005 80)';

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

function relativeLuminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

export function accentForeground(hex: string): string {
  if (!HEX_COLOR.test(hex)) return ACCENT_FG_DARK;
  return relativeLuminance(hex) > ACCENT_LUMINANCE_PIVOT ? ACCENT_FG_DARK : ACCENT_FG_LIGHT;
}

export function isValidAccent(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR.test(value);
}

export function resolveTheme(theme: string): Exclude<ThemeId, 'auto'> {
  const id = String(theme || DEFAULT_THEME).toLowerCase();
  if (id === 'auto') {
    return typeof window !== 'undefined' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'aya'
      : 'light';
  }
  return (THEMES.some((t) => t.id === id) ? id : DEFAULT_THEME) as Exclude<ThemeId, 'auto'>;
}

export type AppearanceSettings = {
  theme: string;
  accent: string | undefined;
  uiScale: string;
  reduceMotion: boolean;
  uiStyle?: string;
  frostTheme?: string;
  frostGlass?: boolean;
  inkTheme?: string;
  inkTone?: boolean;
  corners?: string;
  headingFont?: string;
  bodyFont?: string;
  accentUse?: string;
  navLabels?: boolean;
  navPosition?: string;
};

/** Applies appearance attributes/CSS variables to `<html>`; must stay in sync with `THEME_INIT_SCRIPT`. */
export function applyAppearance(settings: AppearanceSettings) {
  const root = document.documentElement;
  const style = resolveUiStyle(settings.uiStyle);
  const frost = style === 'frost' ? resolveFrostTheme(settings.frostTheme) : null;
  const ink = style === 'ink' ? resolveInkTheme(settings.inkTheme) : null;
  // Keep data-theme aligned with dark/light so theme-agnostic selectors still work.
  const resolved = frost
    ? frost === 'light'
      ? 'light'
      : 'dark'
    : ink
      ? DARK_INK_THEMES.includes(ink)
        ? 'dark'
        : 'light'
      : resolveTheme(settings.theme);

  root.setAttribute('data-theme', resolved);
  root.setAttribute('data-ui', style);
  if (frost) root.setAttribute('data-frost', frost);
  else root.removeAttribute('data-frost');
  if (ink) root.setAttribute('data-ink', ink);
  else root.removeAttribute('data-ink');
  root.classList.toggle('frost-off', frost !== null && settings.frostGlass === false);
  root.classList.toggle('ink-tone-off', ink !== null && settings.inkTone === false);
  root.classList.toggle('dark', !LIGHT_THEMES.includes(resolved));

  const accent = effectiveAccent(settings.accent, settings.uiStyle, resolved);
  if (isValidAccent(accent)) {
    const fg = accentForeground(accent);
    root.style.setProperty('--primary', accent);
    root.style.setProperty('--primary-foreground', fg);
    root.style.setProperty('--ring', accent);
    root.style.setProperty('--sidebar-primary', accent);
    root.style.setProperty('--sidebar-primary-foreground', fg);
  } else {
    for (const prop of [
      '--primary',
      '--primary-foreground',
      '--ring',
      '--sidebar-primary',
      '--sidebar-primary-foreground',
    ]) {
      root.style.removeProperty(prop);
    }
  }

  const scale = /^\d{2,3}%$/.test(settings.uiScale) ? parseInt(settings.uiScale, 10) : 100;
  const size = frost ? scale * FROST_TYPE_SCALE : scale;
  root.style.fontSize = size === 100 ? '' : `${Number(size.toFixed(3))}%`;
  root.classList.toggle('reduce-motion', settings.reduceMotion === true);
  const attributes: Array<[string, string | null]> = [
    ['data-corners', attributeValue(CORNER_STYLES, settings.corners)],
    ['data-heading-font', attributeValue(HEADING_FONTS, settings.headingFont)],
    ['data-body-font', attributeValue(BODY_FONTS, settings.bodyFont)],
    ['data-accent-use', attributeValue(ACCENT_USES, settings.accentUse)],
    ['data-nav-position', attributeValue(NAV_POSITIONS, settings.navPosition)],
    ['data-nav-labels', settings.navLabels === true ? 'on' : null],
  ];
  for (const [name, value] of attributes) {
    if (value) root.setAttribute(name, value);
    else root.removeAttribute(name);
  }
}

/** Blocking `<head>` script that applies saved appearance before first paint to prevent FOUC. */
export const THEME_INIT_SCRIPT = `(function(){try{
var s=(JSON.parse(localStorage.getItem(${JSON.stringify(APP_STATE_STORAGE_KEY)})||"{}")||{}).settings||{};
var L=${JSON.stringify(LIGHT_THEMES)},r=document.documentElement;
var t=String(s.theme||${JSON.stringify(DEFAULT_THEME)}).toLowerCase();
if(t==="auto"){t=window.matchMedia("(prefers-color-scheme: dark)").matches?"aya":"light";}
var u=s.uiStyle==="frost"||s.uiStyle==="ink"?s.uiStyle:"classic";
if(u==="frost"){
var M=${JSON.stringify(FROST_THEMES.map((theme) => theme.id))};
var m=String(s.frostTheme||${JSON.stringify(DEFAULT_FROST_THEME)}).toLowerCase();
if(m==="auto"){m=window.matchMedia("(prefers-color-scheme: dark)").matches?"aya":"light";}
if(M.indexOf(m)===-1){m=${JSON.stringify(DEFAULT_FROST_THEME)};}
r.setAttribute("data-frost",m);t=m==="light"?"light":"dark";
if(s.frostGlass===false){r.classList.add("frost-off");}
}
if(u==="ink"){
var K=${JSON.stringify(INK_THEMES.map((theme) => theme.id))};
var k=String(s.inkTheme||${JSON.stringify(DEFAULT_INK_THEME)}).toLowerCase();
if(k==="auto"){k=window.matchMedia("(prefers-color-scheme: dark)").matches?"aya":"paper";}
if(K.indexOf(k)===-1){k=${JSON.stringify(DEFAULT_INK_THEME)};}
r.setAttribute("data-ink",k);t=${JSON.stringify(DARK_INK_THEMES)}.indexOf(k)===-1?"light":"dark";
if(s.inkTone===false){r.classList.add("ink-tone-off");}
}
r.setAttribute("data-theme",t);
r.setAttribute("data-ui",u);
r.classList.toggle("dark",L.indexOf(t)===-1);
var a=s.accent;
if(!(typeof a==="string"&&/^#[0-9a-f]{6}$/i.test(a))&&u==="classic"&&L.indexOf(t)===-1){a=${JSON.stringify(DEFAULT_ACCENT)};}
if(typeof a==="string"&&/^#[0-9a-f]{6}$/i.test(a)){
var n=parseInt(a.slice(1),16);
var c=[(n>>16)&255,(n>>8)&255,n&255].map(function(v){v=v/255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4);});
var f=(0.2126*c[0]+0.7152*c[1]+0.0722*c[2])>${ACCENT_LUMINANCE_PIVOT}?${JSON.stringify(ACCENT_FG_DARK)}:${JSON.stringify(ACCENT_FG_LIGHT)};
r.style.setProperty("--primary",a);r.style.setProperty("--primary-foreground",f);
r.style.setProperty("--ring",a);r.style.setProperty("--sidebar-primary",a);r.style.setProperty("--sidebar-primary-foreground",f);
}
var z=typeof s.uiScale==="string"&&/^[0-9]{2,3}%$/.test(s.uiScale)?parseInt(s.uiScale,10):100;
if(u==="frost"){z=z*${FROST_TYPE_SCALE};}
if(z!==100){r.style.fontSize=Number(z.toFixed(3))+"%";}
if(s.reduceMotion===true){r.classList.add("reduce-motion");}
var A=[["data-corners",s.corners,${JSON.stringify(CORNER_STYLES)}],["data-heading-font",s.headingFont,${JSON.stringify(HEADING_FONTS)}],["data-body-font",s.bodyFont,${JSON.stringify(BODY_FONTS)}],["data-accent-use",s.accentUse,${JSON.stringify(ACCENT_USES)}],["data-nav-position",s.navPosition,${JSON.stringify(NAV_POSITIONS)}]];
for(var i=0;i<A.length;i++){var o=A[i][2],x=o.indexOf(String(A[i][1]));if(x>0){r.setAttribute(A[i][0],o[x].toLowerCase().replace(/\\s+/g,"-"));}}
if(s.navLabels===true){r.setAttribute("data-nav-labels","on");}
}catch(e){}})();`;
