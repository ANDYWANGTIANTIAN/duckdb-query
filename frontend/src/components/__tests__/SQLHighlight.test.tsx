import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';

const monacoMock = vi.hoisted(() => ({
  editor: {
    colorize: vi.fn(
      async (text: string) => `<span class="mtk1">${text}</span>`
    ),
    defineTheme: vi.fn(),
    setTheme: vi.fn(),
  },
}));

vi.mock('@/Query/SQLQuery/monacoSetup', () => ({
  getMonaco: () => monacoMock,
}));

import { SQLHighlight } from '../SQLHighlight';

// 锁定 scrollable ↔ pointer-events 契约：
// 大段预览（JOIN/集合/透视）传 scrollable 才能用滚轮滚动看全 SQL；
// 列表卡片不传，pointer-events-none 让点击穿透到行。
describe('SQLHighlight scrollable and Monaco colorize contract', () => {
  beforeEach(() => {
    monacoMock.editor.colorize.mockClear();
    monacoMock.editor.defineTheme.mockClear();
    monacoMock.editor.setTheme.mockClear();
  });

  it('scrollable enables pointer events and overflow-auto so the preview can be scrolled', () => {
    const { container } = render(
      <SQLHighlight sql="SELECT 1" scrollable data-testid="sql" />
    );
    const root = container.querySelector('[data-testid="sql"]')!;
    expect(root.className).toContain('pointer-events-auto');
    expect(root.className).toContain('overflow-auto');
    expect(root.className).not.toContain('pointer-events-none');
  });

  it('defaults to pointer-events-none (clicks pass through list cards)', () => {
    const { container } = render(
      <SQLHighlight sql="SELECT 1" data-testid="sql" />
    );
    const root = container.querySelector('[data-testid="sql"]')!;
    expect(root.className).toContain('pointer-events-none');
    expect(root.className).toContain('overflow-hidden');
  });

  it('renders static highlighted markup via monaco.editor.colorize without creating editor instances', async () => {
    const { container } = render(
      <SQLHighlight sql="SELECT 42" data-testid="sql" />
    );
    await waitFor(() => {
      expect(monacoMock.editor.colorize).toHaveBeenCalledWith(
        'SELECT 42',
        'duckdb-sql',
        { tabSize: 2 }
      );
      expect(container.querySelector('.mtk1')?.textContent).toBe('SELECT 42');
    });
  });
});
