/** 2026-12: hover Copy SELECT/DDL actions and bottom TableDetailDrawer overview metadata without inline expansion. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TableItem } from '../TableItem';
import { TableDetailDrawer } from '../TableDetailDrawer';
import { DatabaseConnectionNode } from '../DatabaseConnectionNode';
import { __resetWorkbenchCommands, registerWorkbenchCommand } from '@/Query/workbenchCommands';
import { APP_CONFIG_QUERY_KEY } from '@/hooks/useAppConfig';
import { invalidateAfterDatabaseChange } from '@/utils/cacheInvalidation';
import { buildFormattedTableSelectSQL, formatTableDDL } from '@/utils/sqlFormatter';
import type { SelectedTableObject } from '@/types/SelectedTable';
import type { TableOverview } from '@/api';

const api = vi.hoisted(() => ({
  getDuckDBTableOverview: vi.fn(),
  getExternalTableOverview: vi.fn(),
  getDuckDBTableStructure: vi.fn(),
  getExternalTableStructure: vi.fn(),
  getDuckDBTableDetail: vi.fn(),
  getExternalTableDetail: vi.fn(),
  executeDuckDBSQL: vi.fn(),
  executeFederatedQuery: vi.fn(),
  listConnectionSchemas: vi.fn(),
  listConnectionTablesFlat: vi.fn(),
}));

vi.mock('@/api', async (original) => ({
  ...(await original<typeof import('@/api')>()),
  ...api,
}));
vi.mock('@/components/SQLHighlight', () => ({
  SQLHighlight: ({ sql }: { sql: string }) => <pre data-testid="sql-highlight">{sql}</pre>,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: unknown) => {
      if (options && typeof options === 'object') {
        const obj = options as Record<string, unknown>;
        if ('name' in obj) return `${key} ${obj.name}`;
        if ('count' in obj) return `${key} ${obj.count}`;
      }
      return key;
    },
  }),
}));
vi.mock('@/utils/toastHelpers', () => ({
  showSuccessToast: vi.fn(),
  showErrorToast: vi.fn(),
  showDownloadStartedToast: vi.fn(),
}));

const local: SelectedTableObject = { name: 'orders', source: 'duckdb' };

function makeOverview(overrides: Partial<TableOverview> = {}): TableOverview {
  return {
    table_name: 'orders',
    source_type: 'duckdb',
    table_type: 'BASE TABLE',
    engine: 'DuckDB',
    database: 'memory',
    schema: 'main',
    column_count: 2,
    row_count: 120,
    row_count_estimated: false,
    storage_size_bytes: 2048,
    data_size_bytes: 2048,
    index_size_bytes: null,
    row_group_count: 2,
    created_at: null,
    updated_at: null,
    table_comment: 'Financial ledger entries',
    ddl: 'CREATE TABLE orders (amount DECIMAL(38,19), account_no VARCHAR);',
    columns: [
      { name: 'amount', type: 'DECIMAL(38,19)', nullable: true, default: null, comment: 'Amount' },
      { name: 'account_no', type: 'VARCHAR', nullable: false, default: null, comment: 'Account' },
    ],
    partitions: [],
    ...overrides,
  };
}

function mountTableItem(
  table: SelectedTableObject = local,
  extra: Partial<React.ComponentProps<typeof TableItem>> = {}
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onSelect = vi.fn();
  const onInspect = vi.fn();
  const onPreview = vi.fn();
  const view = (value: SelectedTableObject) => (
    <QueryClientProvider client={client}>
      <TableItem
        table={value}
        isSelected={false}
        onSelect={onSelect}
        onInspect={onInspect}
        onPreview={onPreview}
        {...extra}
      />
    </QueryClientProvider>
  );
  const result = render(view(table));
  return {
    ...result,
    client,
    onSelect,
    onInspect,
    onPreview,
    replace: (value: SelectedTableObject) => result.rerender(view(value)),
  };
}

function mountDrawer(table: SelectedTableObject = local, onClose = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (
    <QueryClientProvider client={client}>
      <TableDetailDrawer
        table={table}
        height={260}
        onClose={onClose}
        onStartResize={vi.fn()}
      />
    </QueryClientProvider>
  );
  const result = render(view);
  return { ...result, client, onClose };
}

function noDataWork() {
  expect(api.executeDuckDBSQL).not.toHaveBeenCalled();
  expect(api.executeFederatedQuery).not.toHaveBeenCalled();
  expect(api.getDuckDBTableDetail).not.toHaveBeenCalled();
  expect(api.getExternalTableDetail).not.toHaveBeenCalled();
}

let clipboardWriteText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  __resetWorkbenchCommands();
  clipboardWriteText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: clipboardWriteText },
    configurable: true,
  });
  api.getDuckDBTableOverview.mockResolvedValue(makeOverview());
  api.getExternalTableOverview.mockResolvedValue(
    makeOverview({ engine: 'MySQL', database: 'erp' })
  );
});

afterEach(() => {
  cleanup();
  __resetWorkbenchCommands();
});

describe('TableItem hover actions and inspection', () => {
  it('inspects on row click without inline field expansion or SQL overwrite', async () => {
    const state = mountTableItem();
    const preview = vi.fn();
    registerWorkbenchCommand('openTableQuery', preview);

    expect(screen.queryByRole('button', { name: /expandFields/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByText('orders'));

    expect(state.onSelect).toHaveBeenCalledWith(local);
    expect(state.onInspect).toHaveBeenCalledWith(local);
    expect(preview).not.toHaveBeenCalled();
    expect(api.getDuckDBTableOverview).not.toHaveBeenCalled();
    noDataWork();
  });

  it('copies formatted SELECT SQL with configured maxQueryRows on hover button click', async () => {
    const state = mountTableItem();
    state.client.setQueryData(APP_CONFIG_QUERY_KEY, { maxQueryRows: 500 });

    await userEvent.click(screen.getByRole('button', { name: 'dataSource.copySelectSql' }));

    const expectedSql = buildFormattedTableSelectSQL('orders', 500);
    expect(expectedSql).toContain('\n');
    expect(clipboardWriteText).toHaveBeenCalledWith(expectedSql);
    expect(state.onSelect).not.toHaveBeenCalled();
    expect(state.onInspect).not.toHaveBeenCalled();
    noDataWork();
  });

  it.each(['mysql', 'postgresql', 'sqlite', 'duckdb'] as const)(
    'copies formatted %s table DDL using overview endpoint with schema identity and caches result',
    async (type) => {
      const table: SelectedTableObject = {
        name: 'orders',
        source: 'external',
        schema: type === 'postgresql' ? 'odd"schema' : undefined,
        connection: { id: `conn-${type}`, name: type, type },
      };
      mountTableItem(table);

      const copyDdlBtn = screen.getByRole('button', { name: 'dataSource.copyDdl' });
      await userEvent.click(copyDdlBtn);

      await waitFor(() => {
        expect(api.getExternalTableOverview).toHaveBeenCalledExactlyOnceWith(
          `conn-${type}`,
          'orders',
          table.schema
        );
      });
      const expectedDdl = formatTableDDL(
        'CREATE TABLE orders (amount DECIMAL(38,19), account_no VARCHAR);'
      );
      expect(expectedDdl).toContain('\n');
      expect(clipboardWriteText).toHaveBeenCalledWith(expectedDdl);

      // Second click hits React Query cache without duplicate request
      await userEvent.click(copyDdlBtn);
      expect(api.getExternalTableOverview).toHaveBeenCalledTimes(1);
      expect(api.getDuckDBTableOverview).not.toHaveBeenCalled();
      noDataWork();
    }
  );

  it('never starts DDL fetch when row is disabled or in batchMode', async () => {
    mountTableItem(local, { disabled: true });
    const copyDdl = screen.getByRole('button', { name: 'dataSource.copyDdl' });
    expect(copyDdl).toBeDisabled();
    await userEvent.click(copyDdl);
    expect(api.getDuckDBTableOverview).not.toHaveBeenCalled();
    cleanup();

    mountTableItem(local, { batchMode: true });
    expect(screen.queryByRole('button', { name: 'dataSource.copyDdl' })).not.toBeInTheDocument();
    expect(api.getDuckDBTableOverview).not.toHaveBeenCalled();
  });

  it('never writes SQL preview when double-clicking table row or hover copy actions', async () => {
    const state = mountTableItem(local, { selectionMode: 'multiple' });
    const preview = vi.fn();
    registerWorkbenchCommand('openTableQuery', preview);

    await userEvent.dblClick(screen.getByRole('button', { name: 'dataSource.copySelectSql' }));
    expect(preview).not.toHaveBeenCalled();

    await userEvent.dblClick(screen.getByText('orders'));
    expect(preview).not.toHaveBeenCalled();
    expect(state.onSelect).toHaveBeenCalledTimes(1);
    noDataWork();
  });
});

describe('TableDetailDrawer', () => {
  it('renders columns tab with search, sort, and copy column name', async () => {
    mountDrawer();
    expect(await screen.findByText('DECIMAL(38,19)')).toHaveAttribute(
      'title',
      'DECIMAL(38,19)'
    );

    // Search filters columns
    const searchInput = screen.getByPlaceholderText('dataSource.detail.searchColumns');
    await userEvent.type(searchInput, 'account');
    expect(screen.getByText('account_no')).toBeInTheDocument();
    expect(screen.queryByText('amount')).not.toBeInTheDocument();

    // Clear search and test sort
    await userEvent.clear(searchInput);
    expect(screen.getByText('amount')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'dataSource.detail.sortColumns' }));
    await userEvent.click(
      screen.getByRole('button', { name: 'dataSource.detail.copyColumnName account_no' })
    );
    expect(clipboardWriteText).toHaveBeenCalledWith('account_no');
    noDataWork();
  });

  it('hides partitions tab for local and external DuckDB tables while keeping details and Row Groups', async () => {
    mountDrawer();
    await screen.findByText('amount');

    expect(screen.getByRole('tab', { name: /dataSource\.detail\.columns/ })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /dataSource\.detail\.partitions/ })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /dataSource\.detail\.details/ })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: /dataSource\.detail\.details/ }));
    expect(await screen.findByText('dataSource.detail.rowGroups')).toBeInTheDocument();
    cleanup();

    const externalDuckDbTable: SelectedTableObject = {
      name: 'ledger_duck',
      source: 'external',
      connection: { id: 'duck-1', name: 'AttachedDuck', type: 'duckdb' },
    };
    api.getExternalTableOverview.mockResolvedValueOnce(
      makeOverview({ table_name: 'ledger_duck', source_type: 'duckdb', engine: 'DuckDB' })
    );
    mountDrawer(externalDuckDbTable);
    await screen.findByText('amount');
    expect(screen.queryByRole('tab', { name: /dataSource\.detail\.partitions/ })).not.toBeInTheDocument();
  });

  it('renders partitions tab for remote tables and falls back to columns when switching to DuckDB', async () => {
    const remoteTable: SelectedTableObject = {
      name: 'ledger',
      source: 'external',
      connection: { id: 'mysql-1', name: 'ERP', type: 'mysql' },
    };
    api.getExternalTableOverview.mockResolvedValueOnce(
      makeOverview({
        table_name: 'ledger',
        source_type: 'mysql',
        engine: 'InnoDB',
        partitions: [
          {
            name: 'p2025',
            expression: 'VALUES LESS THAN (2026)',
            row_count: 5000,
            data_size_bytes: 1024 * 1024,
          },
        ],
      })
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <TableDetailDrawer
          table={remoteTable}
          height={260}
          onClose={vi.fn()}
          onStartResize={vi.fn()}
        />
      </QueryClientProvider>
    );
    await screen.findByText('amount');
    await userEvent.click(screen.getByRole('tab', { name: /dataSource\.detail\.partitions/ }));
    expect(await screen.findByText('p2025')).toBeInTheDocument();
    expect(screen.getByText('VALUES LESS THAN (2026)')).toBeInTheDocument();
    expect(screen.getByText('1.00 MB')).toBeInTheDocument();

    // Switch back to a local DuckDB table while on the partitions tab -> resets to columns cleanly
    rerender(
      <QueryClientProvider client={client}>
        <TableDetailDrawer
          table={local}
          height={260}
          onClose={vi.fn()}
          onStartResize={vi.fn()}
        />
      </QueryClientProvider>
    );
    expect(await screen.findByText('DECIMAL(38,19)')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /dataSource\.detail\.partitions/ })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /dataSource\.detail\.columns/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
  });

  it('renders details tab with metadata, formatted storage size, formatted DDL highlight, and formatted copies', async () => {
    const drawer = mountDrawer();
    drawer.client.setQueryData(APP_CONFIG_QUERY_KEY, { maxQueryRows: 200 });
    await screen.findByText('amount');

    const expectedDdl = formatTableDDL(
      'CREATE TABLE orders (amount DECIMAL(38,19), account_no VARCHAR);'
    );
    await userEvent.click(screen.getByRole('tab', { name: /dataSource\.detail\.details/ }));
    expect(await screen.findByText('BASE TABLE')).toBeInTheDocument();
    expect(screen.getByText('2.00 KB')).toBeInTheDocument();
    expect(screen.getByText('Financial ledger entries')).toBeInTheDocument();
    expect(screen.getByTestId('sql-highlight').textContent).toBe(expectedDdl);

    await userEvent.click(screen.getByRole('button', { name: 'dataSource.copySelectSql' }));
    expect(clipboardWriteText).toHaveBeenLastCalledWith(
      buildFormattedTableSelectSQL('orders', 200)
    );

    await userEvent.click(screen.getAllByRole('button', { name: 'dataSource.copyDdl' })[0]);
    expect(clipboardWriteText).toHaveBeenLastCalledWith(expectedDdl);
    noDataWork();
  });

  it('shows recoverable error and retries overview fetch cleanly', async () => {
    api.getDuckDBTableOverview
      .mockRejectedValueOnce(new Error('Overview temporarily unavailable'))
      .mockResolvedValueOnce(makeOverview());
    mountDrawer();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Overview temporarily unavailable'
    );
    await userEvent.click(screen.getByRole('button', { name: 'dataSource.retryFields' }));
    expect(await screen.findByText('amount')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(api.getDuckDBTableOverview).toHaveBeenCalledTimes(2);
    noDataWork();
  });

  it('invalidates cached overview after saved connection settings change and connection refresh', async () => {
    api.listConnectionSchemas.mockResolvedValue([]);
    api.listConnectionTablesFlat.mockResolvedValue([{ name: 'orders' }]);
    api.getExternalTableOverview
      .mockResolvedValueOnce(
        makeOverview({
          columns: [{ name: 'old_col', type: 'VARCHAR', nullable: true, default: null, comment: null }],
          column_count: 1,
        })
      )
      .mockResolvedValueOnce(
        makeOverview({
          columns: [{ name: 'new_col', type: 'VARCHAR', nullable: true, default: null, comment: null }],
          column_count: 1,
        })
      );

    const table: SelectedTableObject = {
      name: 'orders',
      source: 'external',
      connection: { id: 'conn-1', name: 'Current', type: 'mysql' },
    };
    const drawer = mountDrawer(table);
    expect(await screen.findByText('old_col')).toBeInTheDocument();

    await act(async () => {
      await invalidateAfterDatabaseChange(drawer.client);
    });
    expect(await screen.findByText('new_col')).toBeInTheDocument();
    expect(screen.queryByText('old_col')).not.toBeInTheDocument();
    cleanup();

    const nodeClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={nodeClient}>
        <DatabaseConnectionNode
          connection={{ id: 'conn-1', name: 'Current', type: 'mysql', status: 'active', params: {} }}
          selectedTables={[]}
          onTableSelect={vi.fn()}
        />
      </QueryClientProvider>
    );
    await userEvent.click(screen.getByRole('button', { name: 'Current' }));
    expect(await screen.findByText('orders')).toBeInTheDocument();
    fireEvent.contextMenu(screen.getByText('Current'));
    await userEvent.click(screen.getByRole('menuitem', { name: 'dataSource.refreshConnection' }));
    expect(api.listConnectionTablesFlat).toHaveBeenCalled();
  });
});
