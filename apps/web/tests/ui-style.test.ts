import { afterEach, describe, expect, it } from 'vitest';
import {
  APP_STATE_STORAGE_KEY,
  DEFAULT_ACCENT,
  FROST_ACCENTS,
  INK_ACCENTS,
  THEME_INIT_SCRIPT,
  applyAppearance,
  effectiveAccent,
  resolveFrostTheme,
  resolveInkTheme,
  resolveUiStyle,
  shownAccent,
} from '@/lib/theme';

const root = document.documentElement;

afterEach(() => {
  root.className = '';
  for (const name of ['data-theme', 'data-ui', 'data-frost', 'data-ink', 'style'])
    root.removeAttribute(name);
  localStorage.clear();
});

const runInitScript = (settings: Record<string, unknown>) => {
  root.className = '';
  root.removeAttribute('style');
  localStorage.setItem(APP_STATE_STORAGE_KEY, JSON.stringify({ settings }));
  new Function(THEME_INIT_SCRIPT)();
};

const frost = (settings: Partial<Parameters<typeof applyAppearance>[0]> = {}) =>
  applyAppearance({
    theme: 'dark',
    accent: undefined,
    uiScale: '100%',
    reduceMotion: false,
    uiStyle: 'frost',
    ...settings,
  });

describe('interface style', () => {
  it('is Classic unless Frost was chosen', () => {
    expect(resolveUiStyle(undefined)).toBe('classic');
    expect(resolveUiStyle('something else')).toBe('classic');
    expect(resolveUiStyle('frost')).toBe('frost');
  });

  it("uses Frost's own palettes, Aya by default", () => {
    expect(resolveFrostTheme(undefined)).toBe('aya');
    expect(resolveFrostTheme('warm')).toBe('warm');
    expect(resolveFrostTheme('original')).toBe('original');
    expect(resolveFrostTheme('paper')).toBe('aya');
  });

  it("leaves the accent to Frost's palette until one is picked", () => {
    expect(effectiveAccent(undefined, 'classic')).toBe(DEFAULT_ACCENT);
    // Classic's light palettes keep their own, darker accent until one is picked.
    expect(effectiveAccent(undefined, 'classic', 'dim')).toBe(DEFAULT_ACCENT);
    expect(effectiveAccent(undefined, 'classic', 'light')).toBeNull();
    expect(effectiveAccent(undefined, 'classic', 'paper')).toBeNull();
    expect(effectiveAccent('#e9a25a', 'classic', 'paper')).toBe('#e9a25a');
    expect(effectiveAccent('', 'frost')).toBeNull();
    expect(effectiveAccent('#e9a25a', 'frost')).toBe('#e9a25a');
    expect(shownAccent('', 'frost', 'midnight')).toBe(FROST_ACCENTS.midnight);
  });

  it('marks <html> with the style and palette at runtime', () => {
    frost({ frostTheme: 'light' });
    expect(root.dataset.ui).toBe('frost');
    expect(root.dataset.frost).toBe('light');
    expect(root.dataset.theme).toBe('light');
    expect(root.classList.contains('dark')).toBe(false);
    // The palette's own accent comes from the stylesheet, not an inline override.
    expect(root.style.getPropertyValue('--primary')).toBe('');
    // A size denser than Classic.
    expect(parseFloat(root.style.fontSize)).toBeCloseTo((100 * 13) / 14, 1);
  });

  it('turns the glass off on request, and leaves Classic untouched', () => {
    frost({ frostTheme: 'warm', frostGlass: false });
    expect(root.classList.contains('frost-off')).toBe(true);
    expect(root.dataset.theme).toBe('dark');

    applyAppearance({ theme: 'paper', accent: undefined, uiScale: '100%', reduceMotion: false });
    expect(root.dataset.ui).toBe('classic');
    expect(root.hasAttribute('data-frost')).toBe(false);
    expect(root.classList.contains('frost-off')).toBe(false);
    expect(root.style.fontSize).toBe('');
  });

  it("uses Ink's own palettes, Aya by default, with each palette's accent", () => {
    expect(resolveUiStyle('ink')).toBe('ink');
    expect(resolveInkTheme(undefined)).toBe('aya');
    expect(resolveInkTheme('night')).toBe('night');
    expect(resolveInkTheme('midnight')).toBe('aya');
    expect(effectiveAccent('', 'ink')).toBeNull();
    expect(shownAccent('', 'ink', 'midnight', 'blueprint')).toBe(INK_ACCENTS.blueprint);
  });

  it('marks <html> for Ink, light or dark by palette, and drops it again', () => {
    applyAppearance({
      theme: 'dark',
      accent: undefined,
      uiScale: '100%',
      reduceMotion: false,
      uiStyle: 'ink',
      inkTheme: 'paper',
      inkTone: false,
    });
    expect(root.dataset.ui).toBe('ink');
    expect(root.dataset.ink).toBe('paper');
    expect(root.dataset.theme).toBe('light');
    expect(root.classList.contains('dark')).toBe(false);
    expect(root.classList.contains('ink-tone-off')).toBe(true);
    expect(root.style.getPropertyValue('--primary')).toBe('');
    expect(root.style.fontSize).toBe('');

    frost({ frostTheme: 'original' });
    expect(root.hasAttribute('data-ink')).toBe(false);
    expect(root.classList.contains('ink-tone-off')).toBe(false);
  });

  it('applies Ink before the first paint too', () => {
    runInitScript({ uiStyle: 'ink', inkTheme: 'night' });
    expect(root.dataset.ui).toBe('ink');
    expect(root.dataset.ink).toBe('night');
    expect(root.dataset.theme).toBe('dark');
    expect(root.classList.contains('dark')).toBe(true);
    expect(root.classList.contains('ink-tone-off')).toBe(false);
    expect(root.style.getPropertyValue('--primary')).toBe('');
  });

  it('is applied before the first paint, the same way', () => {
    runInitScript({ uiStyle: 'frost', frostTheme: 'midnight', frostGlass: false });
    expect(root.dataset.ui).toBe('frost');
    expect(root.dataset.frost).toBe('midnight');
    expect(root.classList.contains('frost-off')).toBe(true);
    expect(root.style.getPropertyValue('--primary')).toBe('');

    runInitScript({ theme: 'dark', accent: '#c07fff' });
    expect(root.dataset.ui).toBe('classic');
    expect(root.style.getPropertyValue('--primary')).toBe('#c07fff');
  });

  it("opens in the app icon's colours until a theme or accent is picked", () => {
    runInitScript({});
    expect(root.dataset.theme).toBe('aya');
    expect(root.classList.contains('dark')).toBe(true);
    expect(root.style.getPropertyValue('--primary')).toBe(DEFAULT_ACCENT);
    expect(DEFAULT_ACCENT).toBe('#23a7e0');
    // In the other styles too, the same before the first paint and after.
    for (const [uiStyle, palette] of [
      ['frost', 'data-frost'],
      ['ink', 'data-ink'],
    ]) {
      const read = () => [root.getAttribute(palette), root.dataset.theme, root.className];
      runInitScript({ uiStyle });
      expect(read()).toEqual(['aya', 'dark', 'dark']);
      frost({ uiStyle });
      expect(read()).toEqual(['aya', 'dark', 'dark']);
      expect(shownAccent('', uiStyle, undefined)).toBe(DEFAULT_ACCENT);
    }
    // A theme picked before stays, and so does its accent.
    runInitScript({ theme: 'dark', accent: '#7fb1ff' });
    expect(root.dataset.theme).toBe('dark');
    expect(root.style.getPropertyValue('--primary')).toBe('#7fb1ff');
  });
});

describe('appearance options on <html>', () => {
  const options = {
    corners: 'Round',
    headingFont: 'Sans',
    bodyFont: 'Atkinson Hyperlegible',
    accentUse: 'Hover only',
    navLabels: true,
    navPosition: 'Bottom',
  };
  const expected = {
    'data-corners': 'round',
    'data-heading-font': 'sans',
    'data-body-font': 'atkinson-hyperlegible',
    'data-accent-use': 'hover-only',
    'data-nav-labels': 'on',
    'data-nav-position': 'bottom',
  };
  const read = () =>
    Object.fromEntries(Object.keys(expected).map((name) => [name, root.getAttribute(name)]));

  afterEach(() => {
    for (const name of Object.keys(expected)) root.removeAttribute(name);
  });

  it('marks the choices at runtime, and leaves the defaults unmarked', () => {
    frost({ uiStyle: 'classic', ...options });
    expect(read()).toEqual(expected);
    frost({ uiStyle: 'classic', corners: 'Style default', navLabels: false, bodyFont: 'nonsense' });
    expect(root.hasAttribute('data-corners')).toBe(false);
    expect(root.hasAttribute('data-nav-labels')).toBe(false);
    expect(root.hasAttribute('data-body-font')).toBe(false);
  });

  it('marks them before the first paint the same way', () => {
    runInitScript(options);
    expect(read()).toEqual(expected);
  });

  it('supports Sidebar as a navigation position both at runtime and before first paint', () => {
    frost({ uiStyle: 'classic', navPosition: 'Sidebar', navLabels: true });
    expect(root.getAttribute('data-nav-position')).toBe('sidebar');
    expect(root.getAttribute('data-nav-labels')).toBe('on');

    frost({ uiStyle: 'classic', navPosition: 'Top', navLabels: false });
    expect(root.hasAttribute('data-nav-position')).toBe(false);

    runInitScript({ navPosition: 'Sidebar', navLabels: true });
    expect(root.getAttribute('data-nav-position')).toBe('sidebar');
    expect(root.getAttribute('data-nav-labels')).toBe('on');
  });
});
