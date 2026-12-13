import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildMonacoThemeData,
  MONACO_THEME_DARK,
  MONACO_THEME_LIGHT,
  parseHslTripletToHex,
  resolveCssTokenHex,
  resolveEditorFontFamily,
  syncMonacoTheme,
} from '../monacoDuckDBTheme';

const HEX_COLOR_RE = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i;

describe('monacoDuckDBTheme', () => {
  beforeEach(() => {
    const style = document.documentElement.style;
    style.setProperty('--background', '0 0% 100%');
    style.setProperty('--foreground', '222 47% 11%');
    style.setProperty('--surface', '210 40% 98%');
    style.setProperty('--surface-hover', '210 40% 94%');
    style.setProperty('--surface-elevated', '0 0% 99%');
    style.setProperty('--primary', '217 91% 60%');
    style.setProperty('--muted-foreground', '215 16% 47%');
    style.setProperty('--border', '214 32% 91%');
    style.setProperty('--error', '0 84% 60%');
    style.setProperty('--syn-keyword', '221 83% 53%');
    style.setProperty('--syn-string', '142 76% 36%');
    style.setProperty('--syn-number', '25 95% 53%');
    style.setProperty('--syn-function', '262 83% 58%');
    style.setProperty('--syn-comment', '215 16% 57%');
    style.setProperty('--syn-punct', '215 20% 40%');
    style.setProperty('--font-mono', '"JetBrains Mono", monospace');
  });

  afterEach(() => {
    document.documentElement.removeAttribute('style');
  });

  it('parses CSS HSL triplets, alpha values, and hex colors to Monaco hex strings', () => {
    expect(parseHslTripletToHex('0 0% 100%')).toBe('#ffffff');
    expect(parseHslTripletToHex('0 0% 0%')).toBe('#000000');
    expect(parseHslTripletToHex('0 100% 50%')).toBe('#ff0000');
    expect(parseHslTripletToHex('0 100% 50%', 0.5)).toBe('#ff000080');
    expect(parseHslTripletToHex('120 100% 50% / 0.5')).toBe('#00ff0080');
    expect(parseHslTripletToHex('#1a2b3c')).toBe('#1a2b3c');
    expect(parseHslTripletToHex('')).toBeNull();
    expect(parseHslTripletToHex('not-a-color')).toBeNull();
  });

  it('resolves CSS custom properties with fallback when unset', () => {
    expect(resolveCssTokenHex('--primary', '0 0% 0%')).toMatch(HEX_COLOR_RE);
    expect(resolveCssTokenHex('--non-existent-token', '0 100% 50%')).toBe('#ff0000');
  });

  it('builds light and dark Monaco theme data strictly from CSS tokens', () => {
    const light = buildMonacoThemeData(false);
    const dark = buildMonacoThemeData(true);

    expect(light.base).toBe('vs');
    expect(light.inherit).toBe(true);
    expect(dark.base).toBe('vs-dark');
    expect(dark.inherit).toBe(true);

    expect(light.colors['editor.background']).toBe('#ffffff');
    expect(light.colors['editor.foreground']).toMatch(HEX_COLOR_RE);
    expect(dark.colors['editor.background']).toMatch(HEX_COLOR_RE);

    for (const theme of [light, dark]) {
      for (const key of [
        'menu.background',
        'menu.foreground',
        'menu.selectionBackground',
        'menu.selectionForeground',
        'menu.border',
        'menu.separatorBackground',
        'quickInput.background',
        'quickInput.foreground',
        'quickInputList.focusBackground',
        'widget.shadow',
        'widget.border',
        'input.background',
        'input.foreground',
        'input.border',
        'focusBorder',
        'editorUnicodeHighlight.border',
        'editorUnicodeHighlight.background',
      ]) {
        expect(theme.colors[key]).toMatch(HEX_COLOR_RE);
      }
    }

    for (const value of Object.values(light.colors)) {
      expect(value).toMatch(HEX_COLOR_RE);
    }
    for (const value of Object.values(dark.colors)) {
      expect(value).toMatch(HEX_COLOR_RE);
    }

    const tokens = light.rules.map((rule) => rule.token);
    expect(tokens).toEqual(
      expect.arrayContaining(['keyword', 'type', 'predefined', 'string', 'number', 'comment'])
    );
  });

  it('defines and sets light or dark theme on the Monaco editor namespace', () => {
    const defineTheme = vi.fn();
    const setTheme = vi.fn();
    const mockMonaco = {
      editor: {
        defineTheme,
        setTheme,
      },
    };

    const lightId = syncMonacoTheme(mockMonaco as never, false);
    expect(lightId).toBe(MONACO_THEME_LIGHT);
    expect(defineTheme).toHaveBeenCalledWith(
      MONACO_THEME_LIGHT,
      expect.objectContaining({ base: 'vs', inherit: true })
    );
    expect(setTheme).toHaveBeenCalledWith(MONACO_THEME_LIGHT);

    const darkId = syncMonacoTheme(mockMonaco as never, true);
    expect(darkId).toBe(MONACO_THEME_DARK);
    expect(defineTheme).toHaveBeenCalledWith(
      MONACO_THEME_DARK,
      expect.objectContaining({ base: 'vs-dark', inherit: true })
    );
    expect(setTheme).toHaveBeenCalledWith(MONACO_THEME_DARK);
  });

  it('normalizes multiline whitespace in --font-mono for Monaco fontFamily', () => {
    document.documentElement.style.setProperty(
      '--font-mono',
      '  "JetBrains Mono",\n    ui-monospace,   monospace  '
    );
    expect(resolveEditorFontFamily()).toBe('"JetBrains Mono", ui-monospace, monospace');
  });
});
