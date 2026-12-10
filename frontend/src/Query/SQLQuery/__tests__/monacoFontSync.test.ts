/**
 * Regression tests for Monaco Editor font loading synchronization.
 *
 * Reproduces the 2026-12-10 cursor rightward drift bug: when `@fontsource/jetbrains-mono`
 * finishes async woff2 decoding after `monaco.editor.create()` caches fallback system font
 * metrics (`ui-monospace` / `SFMono-Regular`), Monaco's caret/highlight coordinates drift
 * progressively rightward unless `monaco.editor.remeasureFonts()` runs after fonts settle.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureMonacoFontsSynced,
  extractPrimaryFontFamily,
  scheduleMonacoFontRemeasure,
} from '../monacoFontSync';

type FontLoadListener = () => void;

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockFontFaceSet() {
  const readyDeferred = createDeferred<void>();
  const loadDeferreds: Array<ReturnType<typeof createDeferred<unknown[]>>> = [];
  const listeners = new Map<string, FontLoadListener[]>();

  const load = vi.fn((_descriptor: string) => {
    const deferred = createDeferred<unknown[]>();
    loadDeferreds.push(deferred);
    return deferred.promise;
  });

  const addEventListener = vi.fn((type: string, cb: FontLoadListener) => {
    const list = listeners.get(type) ?? [];
    list.push(cb);
    listeners.set(type, list);
  });

  const emit = (type: string) => {
    for (const cb of listeners.get(type) ?? []) {
      cb();
    }
  };

  const fontSet = {
    ready: readyDeferred.promise,
    load,
    addEventListener,
  } as unknown as FontFaceSet;

  return {
    fontSet,
    readyDeferred,
    loadDeferreds,
    load,
    addEventListener,
    emit,
  };
}

describe('monacoFontSync', () => {
  const originalFontsDescriptor = Object.getOwnPropertyDescriptor(document, 'fonts');
  const originalRaf = globalThis.requestAnimationFrame;
  let rafQueue: FrameRequestCallback[] = [];

  const flushAnimationFrames = () => {
    const pending = [...rafQueue];
    rafQueue = [];
    for (const cb of pending) {
      cb(performance.now());
    }
  };

  beforeEach(() => {
    rafQueue = [];
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
  });

  afterEach(() => {
    if (originalFontsDescriptor) {
      Object.defineProperty(document, 'fonts', originalFontsDescriptor);
    } else {
      Reflect.deleteProperty(document, 'fonts');
    }
    globalThis.requestAnimationFrame = originalRaf;
    vi.restoreAllMocks();
  });

  it('extracts and quotes the first concrete font family while skipping generics', () => {
    expect(extractPrimaryFontFamily('"JetBrains Mono", ui-monospace, monospace')).toBe(
      '"JetBrains Mono"'
    );
    expect(extractPrimaryFontFamily("'Fira Code', monospace")).toBe('"Fira Code"');
    expect(extractPrimaryFontFamily('Fira Code, monospace')).toBe('"Fira Code"');
    expect(extractPrimaryFontFamily('ui-monospace, monospace')).toBeNull();
    expect(extractPrimaryFontFamily('')).toBeNull();
    expect(extractPrimaryFontFamily('   ')).toBeNull();
  });

  it('preloads 400 and 700 faces and calls remeasureFonts once via rAF after fonts settle', async () => {
    const mockFonts = createMockFontFaceSet();
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: mockFonts.fontSet,
    });

    const remeasureFonts = vi.fn();
    const monacoApi = { editor: { remeasureFonts } };

    ensureMonacoFontsSynced(monacoApi, {
      fontFamily: '"JetBrains Mono", ui-monospace, monospace',
      fontSize: 13,
    });

    expect(mockFonts.load).toHaveBeenCalledTimes(2);
    expect(mockFonts.load).toHaveBeenNthCalledWith(1, '400 13px "JetBrains Mono"');
    expect(mockFonts.load).toHaveBeenNthCalledWith(2, '700 13px "JetBrains Mono"');
    expect(remeasureFonts).not.toHaveBeenCalled();

    mockFonts.readyDeferred.resolve();
    for (const d of mockFonts.loadDeferreds) {
      d.resolve([]);
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(remeasureFonts).not.toHaveBeenCalled();
    flushAnimationFrames();
    expect(remeasureFonts).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent loadingdone, ready, and load triggers into one remeasureFonts per frame', async () => {
    const mockFonts = createMockFontFaceSet();
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: mockFonts.fontSet,
    });

    const remeasureFonts = vi.fn();
    const monacoApi = { editor: { remeasureFonts } };

    ensureMonacoFontsSynced(monacoApi, {
      fontFamily: '"JetBrains Mono", monospace',
      fontSize: 13,
    });

    mockFonts.emit('loadingdone');
    scheduleMonacoFontRemeasure(monacoApi);
    mockFonts.readyDeferred.resolve();
    for (const d of mockFonts.loadDeferreds) {
      d.resolve([]);
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(rafQueue).toHaveLength(1);
    flushAnimationFrames();
    expect(remeasureFonts).toHaveBeenCalledTimes(1);

    // Subsequent lazy face load (e.g., bold keyword or unicode subset) triggers another remeasure
    mockFonts.emit('loadingdone');
    expect(rafQueue).toHaveLength(1);
    flushAnimationFrames();
    expect(remeasureFonts).toHaveBeenCalledTimes(2);
  });

  it('attaches loadingdone listener at most once per (document.fonts, monacoApi) pair', () => {
    const mockFonts = createMockFontFaceSet();
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: mockFonts.fontSet,
    });

    const monacoApi = { editor: { remeasureFonts: vi.fn() } };

    ensureMonacoFontsSynced(monacoApi, { fontFamily: '"JetBrains Mono", monospace' });
    ensureMonacoFontsSynced(monacoApi, { fontFamily: '"JetBrains Mono", monospace' });
    ensureMonacoFontsSynced(monacoApi, { fontFamily: '"JetBrains Mono", monospace' });

    expect(mockFonts.addEventListener).toHaveBeenCalledTimes(1);
    expect(mockFonts.addEventListener).toHaveBeenCalledWith('loadingdone', expect.any(Function));
  });

  it('respects dispose() so an unmounted editor does not trigger a stale remeasureFonts', async () => {
    const mockFonts = createMockFontFaceSet();
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: mockFonts.fontSet,
    });

    const remeasureFonts = vi.fn();
    const monacoApi = { editor: { remeasureFonts } };

    const dispose = ensureMonacoFontsSynced(monacoApi, {
      fontFamily: '"JetBrains Mono", monospace',
    });
    dispose();

    mockFonts.readyDeferred.resolve();
    for (const d of mockFonts.loadDeferreds) {
      d.resolve([]);
    }
    await Promise.resolve();
    await Promise.resolve();
    flushAnimationFrames();

    expect(remeasureFonts).not.toHaveBeenCalled();
  });

  it('no-ops cleanly when document.fonts or remeasureFonts is missing', () => {
    Reflect.deleteProperty(document, 'fonts');
    const disposeNoFonts = ensureMonacoFontsSynced({
      editor: { remeasureFonts: vi.fn() },
    });
    expect(() => disposeNoFonts()).not.toThrow();

    const mockFonts = createMockFontFaceSet();
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: mockFonts.fontSet,
    });
    const disposeNoApi = ensureMonacoFontsSynced({ editor: {} });
    expect(() => disposeNoApi()).not.toThrow();
    expect(mockFonts.addEventListener).not.toHaveBeenCalled();
  });
});
