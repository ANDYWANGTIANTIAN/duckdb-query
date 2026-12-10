/**
 * Monaco Editor 字体同步工具。
 * 解决本地 @font-face（如 JetBrains Mono）异步解码完成前 Monaco 已缓存回退字体宽度的竞态，
 * 避免编辑器在字体切换后出现光标、高亮与点击命中随输入向右/向左逐渐偏移的问题。
 */

export type MonacoFontRemeasureTarget = {
  editor?: {
    remeasureFonts?: () => void;
  };
};

export interface EnsureMonacoFontsSyncedOptions {
  fontFamily?: string;
  fontSize?: number;
  weights?: readonly (string | number)[];
}

const DEFAULT_FONT_SIZE = 13;
const DEFAULT_FONT_WEIGHTS: readonly string[] = ['400', '700'];

const GENERIC_FONT_FAMILIES = new Set([
  'monospace',
  'ui-monospace',
  'sans-serif',
  'serif',
  'system-ui',
  'cursive',
  'fantasy',
  'math',
  'emoji',
  'fangsong',
]);

const pendingRemeasureRaf = new WeakMap<object, number>();
const attachedFontListeners = new WeakMap<FontFaceSet, WeakSet<object>>();

export function extractPrimaryFontFamily(fontFamily: string): string | null {
  if (!fontFamily) {
    return null;
  }

  for (const rawPart of fontFamily.split(',')) {
    const part = rawPart.trim();
    if (!part) {
      continue;
    }

    const unquoted =
      (part.startsWith('"') && part.endsWith('"')) ||
      (part.startsWith("'") && part.endsWith("'"))
        ? part.slice(1, -1).trim()
        : part;

    if (!unquoted || GENERIC_FONT_FAMILIES.has(unquoted.toLowerCase())) {
      continue;
    }

    return `"${unquoted.replace(/"/g, '\\"')}"`;
  }

  return null;
}

export function scheduleMonacoFontRemeasure(monacoApi: MonacoFontRemeasureTarget): void {
  const remeasure = monacoApi?.editor?.remeasureFonts;
  if (typeof remeasure !== 'function') {
    return;
  }

  if (typeof requestAnimationFrame !== 'function') {
    remeasure.call(monacoApi.editor);
    return;
  }

  const key = monacoApi as object;
  if (pendingRemeasureRaf.has(key)) {
    return;
  }

  const rafId = requestAnimationFrame(() => {
    pendingRemeasureRaf.delete(key);
    monacoApi.editor?.remeasureFonts?.();
  });
  pendingRemeasureRaf.set(key, rafId);
}

export function ensureMonacoFontsSynced(
  monacoApi: MonacoFontRemeasureTarget,
  options?: EnsureMonacoFontsSyncedOptions
): () => void {
  if (
    typeof document === 'undefined' ||
    !document.fonts ||
    typeof monacoApi?.editor?.remeasureFonts !== 'function'
  ) {
    return () => {};
  }

  const fontSet = document.fonts;
  let listenersForSet = attachedFontListeners.get(fontSet);
  if (!listenersForSet) {
    listenersForSet = new WeakSet<object>();
    attachedFontListeners.set(fontSet, listenersForSet);
  }

  const apiKey = monacoApi as object;
  if (!listenersForSet.has(apiKey) && typeof fontSet.addEventListener === 'function') {
    listenersForSet.add(apiKey);
    fontSet.addEventListener('loadingdone', () => {
      scheduleMonacoFontRemeasure(monacoApi);
    });
  }

  const promises: Promise<unknown>[] = [];
  if (fontSet.ready && typeof fontSet.ready.then === 'function') {
    promises.push(fontSet.ready);
  }

  const primaryFont = options?.fontFamily
    ? extractPrimaryFontFamily(options.fontFamily)
    : null;

  if (primaryFont && typeof fontSet.load === 'function') {
    const fontSize = options?.fontSize ?? DEFAULT_FONT_SIZE;
    const weights = options?.weights ?? DEFAULT_FONT_WEIGHTS;
    for (const weight of weights) {
      try {
        const loadPromise = fontSet.load(`${weight} ${fontSize}px ${primaryFont}`);
        if (loadPromise && typeof loadPromise.then === 'function') {
          promises.push(loadPromise);
        }
      } catch {
        // 忽略非法字体描述符或测试桩不完整实现
      }
    }
  }

  let disposed = false;
  void Promise.allSettled(promises).then(() => {
    if (!disposed) {
      scheduleMonacoFontRemeasure(monacoApi);
    }
  });

  return () => {
    disposed = true;
  };
}
