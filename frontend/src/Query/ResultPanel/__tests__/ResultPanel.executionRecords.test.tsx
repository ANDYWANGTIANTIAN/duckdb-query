/** Tests for list-style ExecutionRecordsList + 结果/日志/概览 tabs in ResultPanel. */
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResultTabEntry } from '@/types/queryWorkspace';
import { ResultPanel, type ResultPanelProps } from '../ResultPanel';

const api = vi.hoisted(() => ({ runAgent: vi.fn() }));
vi.mock('@/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api')>()),
  runAgent: api.runAgent,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: string | Record<string, unknown>) => {
      if (typeof options === 'string') return options;
      if (options && typeof options === 'object') {
        if (typeof options.defaultValue === 'string') {
          return options.defaultValue.replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
            String(options[k] ?? '')
          );
        }
      }
      return key;
    },
    i18n: { language: 'zh' },
  }),
}));
vi.mock('@/hooks/useAiEnabled', () => ({ useAiEnabled: () => true }));
vi.mock('@/demo/isDemo', () => ({ IS_DEMO: false }));
vi.mock('@/components/SQLHighlight', () => ({
  SQLHighlight: ({ sql }: { sql: string }) => <pre data-testid="sql-highlight">{sql}</pre>,
}));
vi.mock('@/Query/components/EngineCompatSelfHealBanner', () => ({
  EngineCompatSelfHealBanner: () => <button>repair local engine</button>,
}));
vi.mock('../DataGridWrapper', () => ({
  DataGridWrapper: React.forwardRef(() => <div data-testid="data-grid-mock" />),
}));
vi.mock('../hooks/useDataGridColumns', () => ({
  useDataGridColumns: () => ({ columns: [] }),
}));
vi.mock('../ResultToolbar', () => ({
  ResultToolbar: ({ disabled }: { disabled?: boolean }) => (
    <button type="button" data-testid="result-toolbar" disabled={disabled}>
      Toolbar
    </button>
  ),
}));
vi.mock('@/Query/AsyncTasks/AsyncTaskDialog', () => ({
  AsyncTaskDialog: () => null,
}));
vi.mock('@/utils/toastHelpers', () => ({
  showSuccessToast: vi.fn(),
  showErrorToast: vi.fn(),
  showSavedToToast: vi.fn(),
  showDownloadStartedToast: vi.fn(),
  cleanErrorMessage: (msg: string) => msg,
}));

function makeRecord(overrides: Partial<ResultTabEntry> & { id: string }): ResultTabEntry {
  return {
    label: `结果_${overrides.labelSeq ?? 1}`,
    labelSeq: 1,
    query: {
      sql: 'SELECT 1 AS a',
      source: { type: 'duckdb' },
    },
    result: {
      data: [{ a: 1 }],
      columns: ['a'],
      loading: false,
      error: null,
      execTime: 25,
    },
    status: 'success',
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_000_025,
    remark: 'SELECT 1 AS a',
    logs: ['[08:00:00] 开始执行 [duckdb]', 'SQL: SELECT 1 AS a', '[08:00:00] 执行成功：返回 1 行'],
    ...overrides,
  };
}

function mountPanel(props: Partial<ResultPanelProps>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <ResultPanel data={null} retainQueryResults={true} {...props} />
    </QueryClientProvider>
  );
  return view;
}

let clipboardWriteText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  clipboardWriteText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: clipboardWriteText },
    configurable: true,
  });
});

afterEach(() => {
  cleanup();
});

describe('ResultPanel execution records list layout', () => {
  it('renders collapsible records list, live running item, pinned-first newest-first order, and search', () => {
    const olderUnpinned = makeRecord({
      id: 'rec-old',
      labelSeq: 1,
      startedAt: 1_700_000_001_000,
      remark: 'SELECT * FROM invoices',
      query: { sql: 'SELECT * FROM invoices', source: { type: 'duckdb' } },
    });
    const pinnedOldest = makeRecord({
      id: 'rec-pin',
      labelSeq: 2,
      pinned: true,
      startedAt: 1_700_000_000_500,
      remark: 'SELECT * FROM accounts_pinned',
      query: { sql: 'SELECT * FROM accounts_pinned', source: { type: 'duckdb' } },
    });
    const newestUnpinned = makeRecord({
      id: 'rec-new',
      labelSeq: 3,
      startedAt: 1_700_000_005_000,
      remark: 'SELECT * FROM ledger',
      query: { sql: 'SELECT * FROM ledger', source: { type: 'duckdb' } },
      statementIndex: 2,
      statementTotal: 3,
    });

    const onSelectResultTab = vi.fn();
    const onClearUnpinnedResultTabs = vi.fn();

    mountPanel({
      resultTabs: [olderUnpinned, pinnedOldest, newestUnpinned],
      activeResultTabId: 'rec-new',
      activeExecution: {
        requestId: 'req-live',
        startedAt: 1_700_000_010_000,
        sql: 'SELECT * FROM running_sql',
        batch: { batchId: 'b-1', statementIndex: 2, statementTotal: 3 },
      },
      onSelectResultTab,
      onClearUnpinnedResultTabs,
    });

    expect(screen.getByTestId('execution-records-list')).toHaveAttribute('data-collapsed', 'false');
    expect(screen.getByTestId('execution-record-running')).toHaveTextContent('运行中');
    expect(screen.getByTestId('execution-record-running')).toHaveTextContent('2/3');

    const items = screen.getAllByTestId('execution-record-item');
    expect(items.map((el) => el.getAttribute('data-record-id'))).toEqual([
      'rec-pin',
      'rec-new',
      'rec-old',
    ]);

    // Search filters records
    const search = screen.getByPlaceholderText('请输入SQL详情/备注');
    fireEvent.change(search, { target: { value: 'invoices' } });
    expect(screen.getAllByTestId('execution-record-item').map((el) => el.getAttribute('data-record-id'))).toEqual([
      'rec-old',
    ]);

    fireEvent.change(search, { target: { value: '' } });
    fireEvent.click(screen.getAllByTestId('execution-record-item')[2]);
    expect(onSelectResultTab).toHaveBeenCalledWith('rec-old');

    // Clear unpinned records
    fireEvent.click(screen.getByRole('button', { name: '清空未固定记录' }));
    expect(onClearUnpinnedResultTabs).toHaveBeenCalledTimes(1);

    // Collapse & expand sidebar
    fireEvent.click(screen.getByRole('button', { name: '收起运行记录' }));
    expect(screen.getByTestId('execution-records-list')).toHaveAttribute('data-collapsed', 'true');
    fireEvent.click(screen.getByRole('button', { name: '展开运行记录' }));
    expect(screen.getByTestId('execution-records-list')).toHaveAttribute('data-collapsed', 'false');
  });

  it('switches between 结果, 日志, and 概览 sub-tabs and copies logs/SQL', async () => {
    const record = makeRecord({
      id: 'rec-1',
      query: { sql: 'SELECT amount FROM ledger', source: { type: 'duckdb' } },
      logs: ['[10:00:00] 开始执行 [duckdb]', 'SQL: SELECT amount FROM ledger', '[10:00:00] 完成'],
    });
    mountPanel({
      resultTabs: [record],
      activeResultTabId: 'rec-1',
    });

    // Default sub-tab is 结果
    expect(screen.getByRole('tab', { name: '结果' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('data-grid-mock')).toBeInTheDocument();

    // Switch to 日志
    fireEvent.click(screen.getByRole('tab', { name: '日志' }));
    expect(screen.getByTestId('execution-log-view')).toHaveTextContent('SQL: SELECT amount FROM ledger');
    fireEvent.click(screen.getByRole('button', { name: '复制日志' }));
    await waitFor(() =>
      expect(clipboardWriteText).toHaveBeenCalledWith(
        '[10:00:00] 开始执行 [duckdb]\nSQL: SELECT amount FROM ledger\n[10:00:00] 完成'
      )
    );

    // Switch to 概览
    fireEvent.click(screen.getByRole('tab', { name: '概览' }));
    expect(screen.getByTestId('execution-overview-view')).toHaveTextContent('DuckDB');
    expect(screen.getByTestId('sql-highlight')).toHaveTextContent('SELECT amount FROM ledger');
    fireEvent.click(screen.getByRole('button', { name: '复制 SQL' }));
    await waitFor(() => expect(clipboardWriteText).toHaveBeenCalledWith('SELECT amount FROM ledger'));
  });

  it('shows error panel in list mode while keeping Quack isolation for AI repair', () => {
    const errorRecord = makeRecord({
      id: 'rec-err',
      status: 'error',
      query: {
        sql: 'SELECT bad FROM remote_tbl',
        source: { type: 'quack', connectionId: 'q1', connectionName: 'Remote Q1' },
      },
      result: {
        data: null,
        columns: null,
        loading: false,
        error: new Error('Remote column missing'),
        execTime: 12,
      },
      logs: ['[10:00:00] ERROR: Remote column missing'],
    });

    mountPanel({
      resultTabs: [errorRecord],
      activeResultTabId: 'rec-err',
      selfHealErrorMessage: 'Remote column missing',
      onSelfHealRerun: vi.fn(),
    });

    expect(screen.getByText('Remote column missing')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'AI 解释并修复' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'repair local engine' })).not.toBeInTheDocument();
    expect(screen.getByTestId('result-toolbar')).toBeDisabled();
  });
});
