/**
 * Regression 2026-07: page queries keep a visible system preview LIMIT while
 * retaining the limit-free business SQL for full async/export/persistence paths.
 */
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'zh' },
  }),
}));

vi.mock('@/hooks/useDuckDBTables', () => ({
  useDuckDBTables: () => ({ tables: [] }),
}));
vi.mock('@/hooks/useSchemaTables', () => ({
  useSchemaTables: () => ({ tables: [] }),
}));
vi.mock('@/hooks/useAppConfig', () => ({
  useAppConfig: () => ({ maxQueryRows: 10_000 }),
}));
vi.mock('@/hooks/useSqlColumnAutocomplete', () => ({
  useSqlColumnAutocomplete: () => ({ columnMap: {}, flatColumnNames: [] }),
}));
vi.mock('@/hooks/useEnhancedAutocomplete', () => ({
  useEnhancedAutocomplete: () => ({ tableNames: [] }),
}));
vi.mock('@/hooks/useFederatedQueryDetection', () => ({
  useFederatedQueryDetection: () => ({
    attachDatabases: [],
    unrecognizedPrefixes: [],
    requiresFederatedQuery: false,
    tableSource: { type: 'duckdb' },
    addManualDatabase: vi.fn(),
    removeManualDatabase: vi.fn(),
    availableConnections: [{ id: 'external-demo', name: 'demo', type: 'duckdb', status: 'active', params: {} }],
  }),
}));
vi.mock('@/Query/hooks/useGlobalHistory', () => ({
  useGlobalHistory: () => ({ addToHistory: vi.fn() }),
}));
vi.mock('@/hooks/useAiStatus', () => ({
  useAiStatus: () => ({ enabled: false, configured: false }),
}));

vi.mock('../SQLToolbar', () => ({
  SQLToolbar: ({
    onExecute,
    onExecuteAll,
    onCancel,
    onAsyncExecute,
    onFormat,
    onSave,
    hasSelection,
    statementCount,
    batchProgress,
    isExecuting,
  }: {
    onExecute: () => void;
    onExecuteAll?: () => void;
    onCancel?: () => void;
    onAsyncExecute: () => void;
    onFormat: () => void;
    onSave: () => void;
    hasSelection?: boolean;
    statementCount?: number;
    batchProgress?: { current: number; total: number } | null;
    isExecuting?: boolean;
  }) => (
    <>
      <button
        type="button"
        data-has-selection={String(Boolean(hasSelection))}
        data-statement-count={String(statementCount ?? 1)}
        data-batch-progress={batchProgress ? `${batchProgress.current}/${batchProgress.total}` : ''}
        onClick={onExecute}
      >
        execute
      </button>
      {onExecuteAll && (
        <button type="button" onClick={onExecuteAll}>execute-all</button>
      )}
      {isExecuting && onCancel && (
        <button type="button" onClick={onCancel}>cancel</button>
      )}
      <button type="button" onClick={onAsyncExecute}>async</button>
      <button type="button" onClick={onFormat}>format</button>
      <button type="button" onClick={onSave}>save</button>
    </>
  ),
}));
vi.mock('../SQLEditor', () => ({
  SQLEditor: ({
    value,
    onChange,
    onExecute,
    onSelectionChange,
    diagnostic,
    apiRef,
  }: {
    value: string;
    onChange: (value: string) => void;
    onExecute?: (request?: { sql: string; isPartial: boolean; startLineNumber: number; startColumn: number }) => void;
    onSelectionChange?: (selection: {
      hasSelection: boolean;
      selectedSql: string;
      startLineNumber: number;
      startColumn: number;
      endLineNumber: number;
      endColumn: number;
    }) => void;
    diagnostic?: { line: number; column: number; message: string } | null;
    apiRef?: React.MutableRefObject<{ insertText: (t: string) => void; focus: () => void; getSelectionRequest: () => null } | null>;
  }) => {
    React.useImperativeHandle(apiRef, () => ({
      insertText: () => undefined,
      focus: () => undefined,
      getSelectionRequest: () => null,
    }));
    return (
      <>
        <div data-testid="sql-value">{value}</div>
        {diagnostic && (
          <div data-testid="sql-diagnostic" data-diagnostic-line={String(diagnostic.line)}>
            {diagnostic.message}
          </div>
        )}
        <button
          type="button"
          onClick={() =>
            onExecute?.({
              sql: 'SELECT broken_col FROM orders',
              isPartial: true,
              startLineNumber: 2,
              startColumn: 1,
            })
          }
        >
          execute-partial
        </button>
        <button
          type="button"
          onClick={() =>
            onSelectionChange?.({
              hasSelection: true,
              selectedSql: 'SELECT * FROM t2',
              startLineNumber: 2,
              startColumn: 1,
              endLineNumber: 2,
              endColumn: 17,
            })
          }
        >
          select-second-stmt
        </button>
        <button
          type="button"
          onClick={() =>
            onSelectionChange?.({
              hasSelection: false,
              selectedSql: '',
              startLineNumber: 1,
              startColumn: 1,
              endLineNumber: 1,
              endColumn: 1,
            })
          }
        >
          clear-selection
        </button>
        <textarea
          aria-label="sql-editor"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </>
    );
  },
}));
vi.mock('../ai/AiChatDrawer', () => ({
  AiChatDrawer: () => null,
  ChatToggleButton: () => null,
}));
vi.mock('@/Query/components/AttachedDatabasesIndicator', () => ({
  AttachedDatabasesIndicator: () => null,
}));
vi.mock('@/Query/components/FederatedQueryStatusBar', () => ({
  FederatedQueryStatusBar: () => null,
}));
vi.mock('@/Query/components/UnrecognizedPrefixWarning', () => ({
  UnrecognizedPrefixWarning: () => null,
}));
vi.mock('@/Query/AsyncTasks/AsyncTaskDialog', () => ({
  AsyncTaskDialog: ({ open, sql }: { open: boolean; sql: string }) =>
    open ? <div data-testid="async-sql">{sql}</div> : null,
}));
vi.mock('@/Query/Bookmarks/SaveQueryDialog', () => ({
  SaveQueryDialog: ({ open, sql }: { open: boolean; sql: string }) =>
    open ? <div data-testid="save-sql">{sql}</div> : null,
}));

import { SQLQueryPanel } from '../SQLQueryPanel';

type ExecuteArgs = Parameters<NonNullable<React.ComponentProps<typeof SQLQueryPanel>['onExecute']>>;

function createExecuteMock() {
  return vi.fn(async (..._args: ExecuteArgs): Promise<void> => undefined);
}

function renderPanel(props: React.ComponentProps<typeof SQLQueryPanel>) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const renderTree = (nextProps: React.ComponentProps<typeof SQLQueryPanel>) => (
    <QueryClientProvider client={client}>
      <SQLQueryPanel {...nextProps} />
    </QueryClientProvider>
  );
  const view = render(renderTree(props));
  return {
    ...view,
    rerenderPanel: (nextProps: React.ComponentProps<typeof SQLQueryPanel>) =>
      view.rerender(renderTree(nextProps)),
  };
}

describe('SQLQueryPanel page limit semantics', () => {
  beforeEach(() => vi.clearAllMocks());

  it('exposes the workspace cancel action while a query is running', async () => {
    let finishExecute: (() => void) | undefined;
    const onExecute = vi.fn(
      () => new Promise<void>((resolve) => { finishExecute = resolve; })
    );
    const onCancel = vi.fn();
    renderPanel({ initialSQL: 'SELECT * FROM orders', onExecute, onCancel });

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));
    fireEvent.click(await screen.findByRole('button', { name: 'cancel' }));

    expect(onCancel).toHaveBeenCalledOnce();
    finishExecute?.();
  });

  it.each([5_000, 12_000])('preserves a user LIMIT %i', async (limit) => {
    const onExecute = createExecuteMock();
    renderPanel({ initialSQL: `SELECT * FROM orders LIMIT ${limit}`, onExecute });

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));

    await waitFor(() => expect(onExecute).toHaveBeenCalled());
    expect(onExecute.mock.calls[0][0]).toBe(`SELECT * FROM orders LIMIT ${limit}`);
    expect(onExecute.mock.calls[0][2]).toEqual({
      baseSql: `SELECT * FROM orders LIMIT ${limit}`,
    });
  });

  it.each([
    'SELECT * FROM orders FETCH FIRST 5 ROWS ONLY',
    'SELECT * FROM orders OFFSET 2 ROWS FETCH NEXT 5 ROWS ONLY',
  ])('preserves an explicit FETCH row limit: %s', async (sql) => {
    const onExecute = createExecuteMock();
    renderPanel({ initialSQL: sql, onExecute });

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));

    await waitFor(() => expect(onExecute).toHaveBeenCalled());
    expect(onExecute.mock.calls[0][0]).toBe(sql);
    expect(onExecute.mock.calls[0][2]).toEqual({ baseSql: sql });
  });

  it('applies the visible total limit to APPROX NEAREST SQL', async () => {
    const onExecute = createExecuteMock();
    const sql = 'SELECT q.id FROM queries q INNER JOIN products p APPROX NEAREST 2 BY SIMILARITY array_cosine_similarity(q.embedding, p.embedding)';
    renderPanel({ initialSQL: sql, onExecute });

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));

    await waitFor(() => expect(onExecute).toHaveBeenCalled());
    expect(onExecute.mock.calls[0][0]).toBe(`${sql} LIMIT 10000`);
    expect(onExecute.mock.calls[0][2]).toEqual({ baseSql: sql });
  });

  it('passes structured DuckDB error locations to the editor', async () => {
    const error = Object.assign(new Error('syntax error at FRM'), {
      details: { sql_location: { line: 1, column: 10, end_column: 11 } },
    });
    const onExecute = vi.fn().mockRejectedValue(error);
    renderPanel({ initialSQL: 'SELECT * FRM orders', onExecute });

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));

    expect(await screen.findByTestId('sql-diagnostic')).toHaveTextContent(
      'syntax error at FRM'
    );
  });

  it('does not attach a late diagnostic after the SQL has changed', async () => {
    let rejectExecute: ((error: Error) => void) | undefined;
    const onExecute = vi.fn(
      () => new Promise<void>((_resolve, reject) => { rejectExecute = reject; })
    );
    renderPanel({ initialSQL: 'SELECT * FRM orders', onExecute });

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'sql-editor' }), {
      target: { value: 'SELECT * FROM orders' },
    });
    rejectExecute?.(
      Object.assign(new Error('old syntax error'), {
        details: { sql_location: { line: 1, column: 10, end_column: 13 } },
      })
    );

    await waitFor(() => expect(onExecute).toHaveBeenCalledOnce());
    expect(screen.queryByTestId('sql-diagnostic')).not.toBeInTheDocument();
  });

  it('invalidates a pending diagnostic when preview SQL replaces the editor', async () => {
    let rejectExecute: ((error: Error) => void) | undefined;
    const onExecute = vi.fn(
      () => new Promise<void>((_resolve, reject) => { rejectExecute = reject; })
    );
    const view = renderPanel({ initialSQL: 'SELECT missing', onExecute });
    fireEvent.click(screen.getByRole('button', { name: 'execute' }));

    view.rerenderPanel({
      initialSQL: 'SELECT missing',
      previewSQL: 'SELECT 42 AS answer',
      previewNonce: 1,
      onExecute,
    });
    rejectExecute?.(
      Object.assign(new Error('old query error'), {
        details: { sql_location: { line: 1, column: 8, end_column: 15 } },
      })
    );

    await waitFor(() => {
      expect(screen.getByTestId('sql-value')).toHaveTextContent('SELECT 42 AS answer');
    });
    expect(screen.queryByTestId('sql-diagnostic')).not.toBeInTheDocument();
  });

  it('adds a visible preview LIMIT but retains limit-free baseSql', async () => {
    const onExecute = createExecuteMock();
    renderPanel({ initialSQL: 'SELECT * FROM orders', onExecute });

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));

    await waitFor(() => expect(onExecute).toHaveBeenCalled());
    expect(onExecute.mock.calls[0][0]).toBe('SELECT * FROM orders LIMIT 10000');
    expect(onExecute.mock.calls[0][2]).toEqual({ baseSql: 'SELECT * FROM orders' });
    expect(screen.getByTestId('sql-value')).toHaveTextContent(
      'SELECT * FROM orders LIMIT 10000'
    );

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));
    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(2));
    expect(onExecute.mock.calls[1][2]).toEqual({ baseSql: 'SELECT * FROM orders' });
  });

  /** Regression 2026-07-28: editing filters after a preview made the system LIMIT permanent. */
  it('retains system LIMIT provenance while editing the business SQL', async () => {
    const onExecute = createExecuteMock();
    renderPanel({ initialSQL: 'SELECT * FROM orders', onExecute });

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));
    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByRole('textbox', { name: 'sql-editor' }), {
      target: {
        value: "SELECT * FROM orders WHERE status = 'paid' LIMIT 10000",
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'execute' }));

    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(2));
    expect(onExecute.mock.calls[1][0]).toBe(
      "SELECT * FROM orders WHERE status = 'paid' LIMIT 10000"
    );
    expect(onExecute.mock.calls[1][2]).toEqual({
      baseSql: "SELECT * FROM orders WHERE status = 'paid'",
    });
  });

  it('does not overwrite existing editor SQL when selectedTables changes', () => {
    const onExecute = createExecuteMock();
    const view = renderPanel({
      initialSQL: 'SELECT 123 AS existing_draft',
      selectedTables: [{ name: 'orders', source: 'duckdb' } as never],
      onExecute,
    });

    expect(screen.getByTestId('sql-value')).toHaveTextContent('SELECT 123 AS existing_draft');
    expect(screen.getByTestId('sql-value')).not.toHaveTextContent('SELECT * FROM orders');

    view.rerenderPanel({
      initialSQL: 'SELECT 123 AS existing_draft',
      selectedTables: [{ name: 'invoices', source: 'duckdb' } as never],
      onExecute,
    });
    expect(screen.getByTestId('sql-value')).toHaveTextContent('SELECT 123 AS existing_draft');
  });

  it('treats an edited system LIMIT as a user LIMIT', async () => {
    const onExecute = createExecuteMock();
    renderPanel({ initialSQL: 'SELECT * FROM orders', onExecute });

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));
    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByRole('textbox', { name: 'sql-editor' }), {
      target: { value: 'SELECT * FROM orders LIMIT 12000' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'execute' }));

    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(2));
    expect(onExecute.mock.calls[1][0]).toBe('SELECT * FROM orders LIMIT 12000');
    expect(onExecute.mock.calls[1][2]).toEqual({
      baseSql: 'SELECT * FROM orders LIMIT 12000',
    });
  });

  it('adds the system LIMIT outside a subquery and before trailing comments', async () => {
    const onExecute = createExecuteMock();
    const baseSql = 'SELECT * FROM (SELECT * FROM orders LIMIT 5); -- note';
    renderPanel({ initialSQL: baseSql, onExecute });

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));

    await waitFor(() => expect(onExecute).toHaveBeenCalled());
    expect(onExecute.mock.calls[0][0]).toBe(
      'SELECT * FROM (SELECT * FROM orders LIMIT 5) LIMIT 10000; -- note'
    );
    expect(onExecute.mock.calls[0][2]).toEqual({ baseSql });
  });

  it('does not append a LIMIT to a data-changing WITH statement', async () => {
    const onExecute = createExecuteMock();
    const sql = 'WITH doomed AS (SELECT id FROM orders) DELETE FROM orders USING doomed WHERE orders.id = doomed.id';
    renderPanel({ initialSQL: sql, onExecute });

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));

    await waitFor(() => expect(onExecute).toHaveBeenCalled());
    expect(onExecute.mock.calls[0][0]).toBe(sql);
    expect(onExecute.mock.calls[0][2]).toEqual({ baseSql: sql });
  });

  it('uses limit-free SQL for async execution and bookmarks', async () => {
    renderPanel({
      initialSQL: 'SELECT * FROM orders',
      onExecute: createExecuteMock(),
    });
    fireEvent.click(screen.getByRole('button', { name: 'execute' }));
    await waitFor(() => expect(screen.getByTestId('sql-value')).toHaveTextContent('LIMIT 10000'));

    fireEvent.click(screen.getByRole('button', { name: 'async' }));
    expect(screen.getByTestId('async-sql')).toHaveTextContent('SELECT * FROM orders');
    expect(screen.getByTestId('async-sql')).not.toHaveTextContent('LIMIT 10000');

    fireEvent.click(screen.getByRole('button', { name: 'save' }));
    expect(screen.getByTestId('save-sql')).toHaveTextContent('SELECT * FROM orders');
    expect(screen.getByTestId('save-sql')).not.toHaveTextContent('LIMIT 10000');
  });

  it('keeps the system LIMIT out of business SQL after formatting', async () => {
    renderPanel({
      initialSQL: 'SELECT * FROM orders',
      onExecute: createExecuteMock(),
    });
    fireEvent.click(screen.getByRole('button', { name: 'execute' }));
    await waitFor(() => expect(screen.getByTestId('sql-value')).toHaveTextContent('LIMIT 10000'));

    fireEvent.click(screen.getByRole('button', { name: 'format' }));
    fireEvent.click(screen.getByRole('button', { name: 'async' }));

    expect(screen.getByTestId('async-sql')).not.toHaveTextContent('LIMIT');
    expect(screen.getByTestId('async-sql')).toHaveTextContent('orders');
  });

  it('executes only highlighted selection when in selection state while toolbar reflects partial run', async () => {
    const onExecute = createExecuteMock();
    renderPanel({
      initialSQL: 'SELECT * FROM t1;\nSELECT * FROM t2;',
      onExecute,
    });

    const executeBtn = screen.getByRole('button', { name: 'execute' });
    expect(executeBtn).toHaveAttribute('data-has-selection', 'false');
    expect(executeBtn).toHaveAttribute('data-statement-count', '2');

    fireEvent.click(screen.getByRole('button', { name: 'select-second-stmt' }));
    expect(executeBtn).toHaveAttribute('data-has-selection', 'true');

    fireEvent.click(executeBtn);
    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
    expect(onExecute.mock.calls[0][0]).toBe('SELECT * FROM t2 LIMIT 10000');
    expect(onExecute.mock.calls[0][2]).toEqual({ baseSql: 'SELECT * FROM t2' });
    expect(screen.getByTestId('sql-value')).toHaveTextContent('SELECT * FROM t1;');
  });

  it('executes multiple semicolon-separated statements serially in strict order with batch metadata', async () => {
    const order: string[] = [];
    const resolvers: Array<() => void> = [];
    const onExecute = vi.fn(async (...args: ExecuteArgs): Promise<void> => {
      const [sql] = args;
      order.push(`start:${sql}`);
      await new Promise<void>((resolve) => {
        resolvers.push(() => {
          order.push(`end:${sql}`);
          resolve();
        });
      });
    });

    renderPanel({
      initialSQL: 'SELECT 1;\nSELECT 2;\nSELECT 3;',
      onExecute,
    });

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));
    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
    expect(onExecute.mock.calls[0][2]).toMatchObject({
      baseSql: 'SELECT 1',
      propagateError: true,
      batch: { statementIndex: 1, statementTotal: 3 },
    });

    // Finish statement 1 -> starts statement 2
    resolvers[0]();
    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(2));
    expect(onExecute.mock.calls[1][2]).toMatchObject({
      baseSql: 'SELECT 2',
      propagateError: true,
      batch: { statementIndex: 2, statementTotal: 3 },
    });

    // Finish statement 2 -> starts statement 3
    resolvers[1]();
    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(3));
    expect(onExecute.mock.calls[2][2]).toMatchObject({
      baseSql: 'SELECT 3',
      propagateError: true,
      batch: { statementIndex: 3, statementTotal: 3 },
    });
    expect(onExecute.mock.calls[0][2]?.batch?.batchId).toBe(
      onExecute.mock.calls[2][2]?.batch?.batchId
    );

    resolvers[2]();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'execute' })).toHaveAttribute('data-batch-progress', '');
    });

    expect(order).toEqual([
      'start:SELECT 1 LIMIT 10000',
      'end:SELECT 1 LIMIT 10000',
      'start:SELECT 2 LIMIT 10000',
      'end:SELECT 2 LIMIT 10000',
      'start:SELECT 3 LIMIT 10000',
      'end:SELECT 3 LIMIT 10000',
    ]);
  });

  it('stops serial execution immediately on statement error with shifted diagnostic or cancellation', async () => {
    const error = Object.assign(new Error('bad column in stmt 2'), {
      details: { sql_location: { line: 1, column: 8, end_column: 11 } },
    });
    const onExecute = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(error);

    renderPanel({
      initialSQL: 'SELECT 1;\nSELECT broken FROM orders;\nSELECT 3;',
      onExecute,
    });

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));
    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(2));

    const diag = await screen.findByTestId('sql-diagnostic');
    expect(diag).toHaveTextContent('bad column in stmt 2');
    expect(diag).toHaveAttribute('data-diagnostic-line', '2');
    // Third statement was not executed after statement 2 failed
    expect(onExecute).toHaveBeenCalledTimes(2);
  });

  it('halts remaining serial statements when user clicks cancel', async () => {
    let finishFirst: (() => void) | undefined;
    const onExecute = vi.fn(
      () => new Promise<void>((resolve) => { finishFirst = resolve; })
    );
    const onCancel = vi.fn();

    renderPanel({
      initialSQL: 'SELECT 1;\nSELECT 2;',
      onExecute,
      onCancel,
    });

    fireEvent.click(screen.getByRole('button', { name: 'execute' }));
    const cancelBtn = await screen.findByRole('button', { name: 'cancel' });
    fireEvent.click(cancelBtn);
    expect(onCancel).toHaveBeenCalledTimes(1);

    finishFirst?.();
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'cancel' })).not.toBeInTheDocument();
    });
    expect(onExecute).toHaveBeenCalledTimes(1);
  });
});


it('2026-10-10: paste and immediate Execute bind the new external source before debounce catches up', async () => {
  const onExecute = createExecuteMock();
  renderPanel({ initialSQL: 'SELECT 1', onExecute });
  fireEvent.change(screen.getByLabelText('sql-editor'), { target: { value: 'SELECT * FROM demo.customers' } });
  fireEvent.click(screen.getByRole('button', { name: 'execute' }));
  await waitFor(() => expect(onExecute).toHaveBeenCalled());
  expect(onExecute.mock.calls[0][1]).toMatchObject({
    type: 'federated', attachDatabases: [{ alias: 'demo', connectionId: 'external-demo' }],
  });
});

/** Regression 2026-11-03: remote catalog names must bypass local federation inference. */
it('binds remote catalog SQL to its service and preserves base SQL', async () => {
  const onExecute = createExecuteMock();
  const source = { type: 'quack' as const, connectionId: 'remote-a', connectionName: 'Analytics' };
  renderPanel({ initialSQL: 'SELECT * FROM analytics.main.orders', executionSource: source, onExecute });
  fireEvent.click(screen.getByRole('button', { name: 'execute' }));
  await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
  expect(onExecute.mock.calls[0][1]).toEqual(source);
  expect(onExecute.mock.calls[0][2]?.baseSql).toBe('SELECT * FROM analytics.main.orders');
});

it('executes selected/current sub-statement without overwriting multi-statement editor text and shifts error line', async () => {
  const fullScript = 'SELECT 1;\nSELECT broken_col FROM orders;';
  const error = Object.assign(new Error('Column broken_col not found'), {
    details: { sql_location: { line: 1, column: 8, end_column: 18 } },
  });
  const onExecute = vi.fn().mockRejectedValue(error);

  renderPanel({ initialSQL: fullScript, onExecute });

  fireEvent.click(screen.getByRole('button', { name: 'execute-partial' }));

  await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
  expect(onExecute.mock.calls[0][0]).toBe('SELECT broken_col FROM orders LIMIT 10000');
  expect(onExecute.mock.calls[0][2]?.baseSql).toBe('SELECT broken_col FROM orders');
  // Full multi-statement editor script remains preserved untouched
  expect(screen.getByTestId('sql-value')).toHaveTextContent('SELECT 1;');
  expect(screen.getByTestId('sql-value')).toHaveTextContent('SELECT broken_col FROM orders;');
  // Line 1 of the sub-statement executed from line 2 maps back to line 2
  const diag = await screen.findByTestId('sql-diagnostic');
  expect(diag).toHaveTextContent('Column broken_col not found');
  expect(diag).toHaveAttribute('data-diagnostic-line', '2');
});
