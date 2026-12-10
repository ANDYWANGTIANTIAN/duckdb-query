import '@testing-library/jest-dom';
import { vi } from 'vitest';

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// JSDOM 不支持 Monaco 真实的浏览器全局服务（StandaloneThemeService / BrowserClipboardService），
// 默认提供轻量 stub；需要细粒度断言的编辑器单测在各自文件内通过 vi.mock 覆盖。
vi.mock('@/Query/SQLQuery/monacoSetup', () => ({
  getMonaco: () => ({
    editor: {
      colorize: async (text: string) =>
        `<span class="mtk1">${escapeHtml(text)}</span>`,
      defineTheme: () => {},
      setTheme: () => {},
      remeasureFonts: () => {},
    },
  }),
}));

/** localStorage.getItem 在测试中常返回 null */
export const NULL_STORAGE_VALUE = null as string | null;
