/**
 * Monaco Editor 亮/暗双主题桥接。
 * 从 tailwind.css 定义的 :root / .dark HSL CSS 变量实时解析颜色并转换为 Monaco 所需的 Hex，
 * 保持与工作台其余组件完全一致的视觉风格与主题联动。
 */
import type * as Monaco from 'monaco-editor/editor/editor.api';

export const MONACO_THEME_LIGHT = 'duckquery-light';
export const MONACO_THEME_DARK = 'duckquery-dark';

const DEFAULT_FALLBACK_FONT =
  '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

type ThemeTokenDefaults = {
  background: string;
  foreground: string;
  surface: string;
  surfaceHover: string;
  surfaceElevated: string;
  primary: string;
  mutedForeground: string;
  border: string;
  error: string;
  warning: string;
  success: string;
  synKeyword: string;
  synString: string;
  synNumber: string;
  synFunction: string;
  synComment: string;
  synPunct: string;
};

// 与 frontend/src/styles/tailwind.css 中 :root 与 .dark 的 HSL token 对齐，仅在无 DOM 计算样式时兜底
const LIGHT_HSL_FALLBACKS: ThemeTokenDefaults = {
  background: '240 14.3% 98.6%',
  foreground: '222.9 13.7% 10%',
  surface: '220 14.3% 95.9%',
  surfaceHover: '214.3 14.9% 90.8%',
  surfaceElevated: '214.3 18.9% 92.7%',
  primary: '24.6 95% 53.1%',
  mutedForeground: '218.2 10.9% 39.6%',
  border: '214.3 15.9% 82.7%',
  error: '355.8 71.8% 47.3%',
  warning: '40.1 100% 30.2%',
  success: '137.2 66% 30%',
  synKeyword: '228.2 58.6% 49.2%',
  synString: '122.3 45.3% 33.7%',
  synNumber: '26 90.5% 37.1%',
  synFunction: '189.3 84.7% 28.2%',
  synComment: '220 8.9% 46.1%',
  synPunct: '220 8.9% 46.1%',
};

const DARK_HSL_FALLBACKS: ThemeTokenDefaults = {
  background: '220 16.7% 7.1%',
  foreground: '216 11.1% 91.2%',
  surface: '220 17% 10.4%',
  surfaceHover: '220 17.6% 16.7%',
  surfaceElevated: '220 16.7% 14.1%',
  primary: '24.6 95% 53.1%',
  mutedForeground: '215.5 10.4% 58.4%',
  border: '217.5 15.1% 20.8%',
  error: '2.7 92.6% 62.9%',
  warning: '40.6 72.1% 47.8%',
  success: '128.4 49.2% 48.6%',
  synKeyword: '226.6 100% 78%',
  synString: '124.2 46.4% 70%',
  synNumber: '27.9 79.2% 71.8%',
  synFunction: '202.2 100% 74.5%',
  synComment: '216.9 10.8% 47.1%',
  synPunct: '215.5 10.4% 58.4%',
};

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function toHexByte(unitValue: number): string {
  return Math.round(clamp01(unitValue) * 255)
    .toString(16)
    .padStart(2, '0');
}

function hslToRgb(hDeg: number, sPct: number, lPct: number): [number, number, number] {
  const h = ((hDeg % 360) + 360) % 360;
  const s = clamp01(sPct / 100);
  const l = clamp01(lPct / 100);

  if (s === 0) {
    return [l, l, l];
  }

  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;

  let rPrime = 0;
  let gPrime = 0;
  let bPrime = 0;

  if (h < 60) {
    rPrime = c;
    gPrime = x;
  } else if (h < 120) {
    rPrime = x;
    gPrime = c;
  } else if (h < 180) {
    gPrime = c;
    bPrime = x;
  } else if (h < 240) {
    gPrime = x;
    bPrime = c;
  } else if (h < 300) {
    rPrime = x;
    bPrime = c;
  } else {
    rPrime = c;
    bPrime = x;
  }

  return [rPrime + m, gPrime + m, bPrime + m];
}

export function parseHslTripletToHex(raw: string, alpha?: number): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    if (alpha === undefined) {
      return trimmed.toLowerCase();
    }
    return `${trimmed.toLowerCase()}${toHexByte(alpha)}`;
  }

  if (/^#[0-9a-fA-F]{8}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }

  const rgbMatch = trimmed.match(
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i
  );
  if (rgbMatch) {
    const r = clamp01(Number(rgbMatch[1]) / 255);
    const g = clamp01(Number(rgbMatch[2]) / 255);
    const b = clamp01(Number(rgbMatch[3]) / 255);
    const baseHex = `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
    return alpha !== undefined ? `${baseHex}${toHexByte(alpha)}` : baseHex;
  }

  const unwrapped = trimmed
    .replace(/^hsla?\(/i, '')
    .replace(/\)$/, '')
    .trim();

  const match = unwrapped.match(
    /^([+-]?[\d.]+)(?:deg)?\s*[,\s]\s*([\d.]+)%\s*[,\s]\s*([\d.]+)%(?:\s*[,/]\s*([\d.]+%?))?$/i
  );
  if (!match) {
    return null;
  }

  const h = Number(match[1]);
  const s = Number(match[2]);
  const l = Number(match[3]);
  if (!Number.isFinite(h) || !Number.isFinite(s) || !Number.isFinite(l)) {
    return null;
  }

  const [r, g, b] = hslToRgb(h, s, l);
  const baseHex = `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;

  if (alpha !== undefined) {
    return `${baseHex}${toHexByte(alpha)}`;
  }

  if (match[4]) {
    const rawAlpha = match[4].trim();
    const parsedAlpha = rawAlpha.endsWith('%')
      ? Number(rawAlpha.slice(0, -1)) / 100
      : Number(rawAlpha);
    if (Number.isFinite(parsedAlpha)) {
      return `${baseHex}${toHexByte(parsedAlpha)}`;
    }
  }

  return baseHex;
}

export function resolveCssTokenHex(
  varName: string,
  fallbackHsl: string,
  alpha?: number
): string {
  if (typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue(varName)
      .trim();
    const parsed = parseHslTripletToHex(raw, alpha);
    if (parsed) {
      return parsed;
    }
  }

  return parseHslTripletToHex(fallbackHsl, alpha) ?? '000000';
}

export function resolveEditorFontFamily(): string {
  if (typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
    const value = getComputedStyle(document.documentElement)
      .getPropertyValue('--font-mono')
      .replace(/\s+/g, ' ')
      .trim();
    if (value) {
      return value;
    }
  }
  return DEFAULT_FALLBACK_FONT;
}

function stripLeadingHash(hexColor: string): string {
  return hexColor.startsWith('#') ? hexColor.slice(1) : hexColor;
}

export function buildMonacoThemeData(
  isDarkMode: boolean
): Monaco.editor.IStandaloneThemeData {
  const defaults = isDarkMode ? DARK_HSL_FALLBACKS : LIGHT_HSL_FALLBACKS;

  const background = resolveCssTokenHex('--background', defaults.background);
  const foreground = resolveCssTokenHex('--foreground', defaults.foreground);
  const surface = resolveCssTokenHex('--surface', defaults.surface);
  const surfaceHover = resolveCssTokenHex('--surface-hover', defaults.surfaceHover);
  const surfaceElevated = resolveCssTokenHex('--surface-elevated', defaults.surfaceElevated);
  const primary = resolveCssTokenHex('--primary', defaults.primary);
  const selectionBg = resolveCssTokenHex('--primary', defaults.primary, 0.22);
  const inactiveSelectionBg = resolveCssTokenHex('--primary', defaults.primary, 0.14);
  const mutedForeground = resolveCssTokenHex('--muted-foreground', defaults.mutedForeground);
  const border = resolveCssTokenHex('--border', defaults.border);
  const errorColor = resolveCssTokenHex('--error', defaults.error);
  const warningColor = resolveCssTokenHex('--warning', defaults.warning);
  const warningBg = resolveCssTokenHex('--warning', defaults.warning, 0.14);
  const diffRemovedLineBg = resolveCssTokenHex('--error', defaults.error, 0.08);
  const diffRemovedTextBg = resolveCssTokenHex('--error', defaults.error, 0.18);
  const diffInsertedLineBg = resolveCssTokenHex('--success', defaults.success, 0.08);
  const diffInsertedTextBg = resolveCssTokenHex('--success', defaults.success, 0.18);
  const widgetShadow =
    parseHslTripletToHex('0 0% 0%', isDarkMode ? 0.5 : 0.16) ?? border;
  const transparent = parseHslTripletToHex('0 0% 0%', 0) ?? background;

  const synKeyword = stripLeadingHash(
    resolveCssTokenHex('--syn-keyword', defaults.synKeyword)
  );
  const synFunction = stripLeadingHash(
    resolveCssTokenHex('--syn-function', defaults.synFunction)
  );
  const synString = stripLeadingHash(
    resolveCssTokenHex('--syn-string', defaults.synString)
  );
  const synNumber = stripLeadingHash(
    resolveCssTokenHex('--syn-number', defaults.synNumber)
  );
  const synComment = stripLeadingHash(
    resolveCssTokenHex('--syn-comment', defaults.synComment)
  );
  const synPunct = stripLeadingHash(resolveCssTokenHex('--syn-punct', defaults.synPunct));
  const synIdentifier = stripLeadingHash(foreground);

  return {
    base: isDarkMode ? 'vs-dark' : 'vs',
    inherit: true,
    rules: [
      { token: 'keyword', foreground: synKeyword, fontStyle: 'bold' },
      { token: 'keyword.sql', foreground: synKeyword, fontStyle: 'bold' },
      { token: 'predefined', foreground: synFunction },
      { token: 'predefined.sql', foreground: synFunction },
      { token: 'type', foreground: synFunction },
      { token: 'type.sql', foreground: synFunction },
      { token: 'string', foreground: synString },
      { token: 'string.sql', foreground: synString },
      { token: 'string.quote', foreground: synString },
      { token: 'number', foreground: synNumber },
      { token: 'number.sql', foreground: synNumber },
      { token: 'comment', foreground: synComment, fontStyle: 'italic' },
      { token: 'comment.sql', foreground: synComment, fontStyle: 'italic' },
      { token: 'comment.quote', foreground: synComment, fontStyle: 'italic' },
      { token: 'operator', foreground: synPunct },
      { token: 'operator.sql', foreground: synPunct },
      { token: 'delimiter', foreground: synPunct },
      { token: 'delimiter.sql', foreground: synPunct },
      { token: 'delimiter.parenthesis', foreground: synPunct },
      { token: 'delimiter.square', foreground: synPunct },
      { token: 'delimiter.curly', foreground: synPunct },
      { token: 'identifier', foreground: synIdentifier },
      { token: 'identifier.sql', foreground: synIdentifier },
      { token: 'identifier.quote', foreground: synIdentifier },
    ],
    colors: {
      'editor.background': background,
      'editor.foreground': foreground,
      'editorCursor.foreground': primary,
      'editor.lineHighlightBackground': surface,
      'editor.lineHighlightBorder': transparent,
      'editor.selectionBackground': selectionBg,
      'editor.inactiveSelectionBackground': inactiveSelectionBg,
      'editorLineNumber.foreground': mutedForeground,
      'editorLineNumber.activeForeground': foreground,
      'editorGutter.background': background,
      'editorError.foreground': errorColor,
      'editorUnicodeHighlight.border': warningColor,
      'editorUnicodeHighlight.background': warningBg,
      'editorWidget.background': surfaceElevated,
      'editorWidget.foreground': foreground,
      'editorWidget.border': border,
      'editorHoverWidget.background': surfaceElevated,
      'editorHoverWidget.foreground': foreground,
      'editorHoverWidget.border': border,
      'editorSuggestWidget.background': surfaceElevated,
      'editorSuggestWidget.border': border,
      'editorSuggestWidget.selectedBackground': surfaceHover,
      'editorSuggestWidget.foreground': foreground,
      'editorSuggestWidget.highlightForeground': primary,
      'widget.border': border,
      'widget.shadow': widgetShadow,
      'menu.background': surfaceElevated,
      'menu.foreground': foreground,
      'menu.selectionBackground': surfaceHover,
      'menu.selectionForeground': foreground,
      'menu.border': border,
      'menu.separatorBackground': border,
      'quickInput.background': surfaceElevated,
      'quickInput.foreground': foreground,
      'quickInputTitle.background': surface,
      'quickInputList.focusBackground': surfaceHover,
      'quickInputList.focusForeground': foreground,
      'list.hoverBackground': surfaceHover,
      'list.hoverForeground': foreground,
      'list.activeSelectionBackground': surfaceHover,
      'list.activeSelectionForeground': foreground,
      'list.highlightForeground': primary,
      'input.background': background,
      'input.foreground': foreground,
      'input.border': border,
      'focusBorder': primary,
      'diffEditor.removedLineBackground': diffRemovedLineBg,
      'diffEditor.removedTextBackground': diffRemovedTextBg,
      'diffEditor.insertedLineBackground': diffInsertedLineBg,
      'diffEditor.insertedTextBackground': diffInsertedTextBg,
      'diffEditor.border': border,
    },
  };
}

export type MonacoThemeRegistrar = {
  editor: Pick<typeof Monaco.editor, 'defineTheme' | 'setTheme'>;
};

export function syncMonacoTheme(
  monacoApi: MonacoThemeRegistrar,
  isDarkMode: boolean
): string {
  const themeName = isDarkMode ? MONACO_THEME_DARK : MONACO_THEME_LIGHT;
  monacoApi.editor.defineTheme(themeName, buildMonacoThemeData(isDarkMode));
  monacoApi.editor.setTheme(themeName);
  return themeName;
}
