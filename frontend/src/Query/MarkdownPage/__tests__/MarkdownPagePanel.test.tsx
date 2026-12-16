import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarkdownPagePanel } from '../MarkdownPagePanel';

const desktopMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  pickSavePath: vi.fn<() => Promise<string | null>>(async () => '/tmp/report.md'),
  writeTextToPath: vi.fn(async () => undefined),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
  }),
}));

vi.mock('@/components/SQLHighlight', () => ({
  SQLHighlight: ({ sql }: { sql: string }) => (
    <div data-testid="sql-highlight">
      <pre>{sql}</pre>
    </div>
  ),
}));

vi.mock('@/desktop/openExternal', () => ({
  isTauri: () => desktopMocks.isTauri(),
}));

vi.mock('@/desktop/saveLocal', () => ({
  pickSavePath: (...args: unknown[]) => desktopMocks.pickSavePath(...(args as [])),
  writeTextToPath: (...args: unknown[]) => desktopMocks.writeTextToPath(...(args as [])),
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

describe('MarkdownPagePanel', () => {
  beforeEach(() => {
    desktopMocks.isTauri.mockReturnValue(false);
    desktopMocks.pickSavePath.mockResolvedValue('/tmp/report.md');
    desktopMocks.writeTextToPath.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('renders GFM table and SQLHighlight block with Open-in-SQL and Run buttons in preview mode', () => {
    const onOpenSqlInNewTab = vi.fn();
    const onRunSql = vi.fn();
    const markdown = [
      '# 财务汇总分析',
      '',
      '| 科目 | 金额 |',
      '| --- | --- |',
      '| 营业收入 | 12000 |',
      '',
      '```sql',
      'SELECT account, SUM(amount) FROM ledger GROUP BY account;',
      '```',
    ].join('\n');

    render(
      <MarkdownPagePanel
        title="月度底稿"
        content={markdown}
        onTitleChange={vi.fn()}
        onContentChange={vi.fn()}
        onOpenSqlInNewTab={onOpenSqlInNewTab}
        onRunSql={onRunSql}
      />,
    );

    expect(screen.getByText('财务汇总分析')).toBeInTheDocument();
    expect(screen.getByText('营业收入')).toBeInTheDocument();
    expect(screen.getByTestId('sql-highlight')).toHaveTextContent(
      'SELECT account, SUM(amount) FROM ledger GROUP BY account;',
    );

    fireEvent.click(screen.getByRole('button', { name: '在 SQL 页打开' }));
    expect(onOpenSqlInNewTab).toHaveBeenCalledWith(
      'SELECT account, SUM(amount) FROM ledger GROUP BY account;',
    );

    fireEvent.click(screen.getByRole('button', { name: '执行' }));
    expect(onRunSql).toHaveBeenCalledWith(
      'SELECT account, SUM(amount) FROM ledger GROUP BY account;',
    );
  });

  it('supports editing title and switching between edit, split, and preview modes', () => {
    const onTitleChange = vi.fn();
    const onContentChange = vi.fn();

    render(
      <MarkdownPagePanel
        title="初始标题"
        content="## 章节一"
        onTitleChange={onTitleChange}
        onContentChange={onContentChange}
      />,
    );

    fireEvent.change(screen.getByLabelText('文档标题'), {
      target: { value: '审计报告 2026' },
    });
    expect(onTitleChange).toHaveBeenCalledWith('审计报告 2026');

    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const textarea = screen.getByLabelText('编辑');
    fireEvent.change(textarea, { target: { value: '## 更新后的章节' } });
    expect(onContentChange).toHaveBeenCalledWith('## 更新后的章节');

    fireEvent.click(screen.getByRole('button', { name: '分屏' }));
    expect(screen.getByLabelText('编辑')).toBeInTheDocument();
    expect(screen.getByText('章节一')).toBeInTheDocument();
  });

  it('copies markdown and exports via Tauri saveLocal when running in Tauri', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    desktopMocks.isTauri.mockReturnValue(true);

    render(
      <MarkdownPagePanel
        title="审计底稿"
        content={'# 结论\n\n一切正常'}
        onTitleChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '复制 Markdown' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('# 结论\n\n一切正常'));

    fireEvent.click(screen.getByRole('button', { name: '导出 .md' }));
    await waitFor(() => {
      expect(desktopMocks.pickSavePath).toHaveBeenCalled();
      expect(desktopMocks.writeTextToPath).toHaveBeenCalledWith(
        '/tmp/report.md',
        '# 结论\n\n一切正常',
      );
    });
  });
});
