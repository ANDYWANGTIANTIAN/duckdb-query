/**
 * 回归:联邦查询结果导出必须携带 attach_databases。
 *
 * bug:导出 handler 曾用父级从不传递的 `attachDatabases` prop(恒 undefined),
 * 而非查询实际来源(effectiveSource)的 attach 列表 → 联邦导出报
 * "Catalog Error: schema xxx does not exist"。修复后改取 effectiveAttachDatabases。
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, defaultValue?: string | Record<string, unknown>) =>
      typeof defaultValue === 'string' ? defaultValue : key,
    i18n: { language: 'zh', changeLanguage: vi.fn() },
  }),
  I18nextProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('../DataGridWrapper', () => ({
  DataGridWrapper: () => <div data-testid="data-grid-mock" />,
}));

vi.mock('../ImportToDuckDBDialog', () => ({ ImportToDuckDBDialog: () => null }));

vi.mock('../hooks/useDataGridColumns', () => ({
  useDataGridColumns: () => ({ columns: [] }),
}));

// ResultToolbar 暴露导出按钮,便于触发 Parquet / 财务 Excel / 多 Sheet 导出
vi.mock('../ResultToolbar', () => ({
  ResultToolbar: ({
    onExportParquet,
    onExportExcelServer,
    onExportMultiSheetExcel,
  }: {
    onExportParquet?: (applyRowLimit: boolean) => void;
    onExportExcelServer?: (applyRowLimit: boolean) => void;
    onExportMultiSheetExcel?: () => void;
  }) => (
    <div>
      <button data-testid="export-parquet" onClick={() => onExportParquet?.(false)}>
        export
      </button>
      <button data-testid="export-excel-server" onClick={() => onExportExcelServer?.(false)}>
        export-xlsx
      </button>
      {onExportMultiSheetExcel && (
        <button data-testid="export-excel-multisheet" onClick={() => onExportMultiSheetExcel()}>
          export-multisheet
        </button>
      )}
    </div>
  ),
}));

// 非桌面环境:跳过原生存盘对话框,走浏览器下载分支
vi.mock('@/desktop/openExternal', () => ({ isTauri: () => false, openExternal: vi.fn() }));
vi.mock('@/desktop/saveLocal', () => ({ pickSavePath: vi.fn() }));
vi.mock('@/demo/isDemo', () => ({ IS_DEMO: false }));

// vi.hoisted:mock 工厂被提升到文件顶部,普通顶层变量会 "before initialization"
const exportMock = vi.hoisted(() => vi.fn());

vi.mock('@/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api')>();
  return { ...actual, exportQueryResults: exportMock };
});

import { toast } from 'sonner';
import { ResultPanel } from '../ResultPanel';

function Wrap({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

describe('ResultPanel 联邦导出', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    exportMock.mockResolvedValue({
      file_id: 'f1',
      download_url: '/api/query-results/export/f1/download',
      format: 'parquet',
    });
  });

  it('导出携带来自 effectiveSource 的 attach_databases(而非未传递的 prop)', async () => {
    const sql = 'SELECT id FROM "mysql_demo"."orders"';
    const source = {
      type: 'federated',
      sql,
      attachDatabases: [{ alias: 'mysql_demo', connectionId: 'DEMO_CONNECTION' }],
    };

    render(
      <Wrap>
        {/* 注意:故意不传 attachDatabases prop —— 正是父级的真实行为 */}
        <ResultPanel data={[{ id: 1 }]} currentSQL={sql} source={source as never} />
      </Wrap>
    );

    fireEvent.click(screen.getByTestId('export-parquet'));

    await waitFor(() => expect(exportMock).toHaveBeenCalledTimes(1));
    expect(exportMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sql,
        format: 'parquet',
        attach_databases: [{ alias: 'mysql_demo', connection_id: 'DEMO_CONNECTION' }],
      })
    );
  });

  it('本地(无 attach)导出时 attach_databases 为 undefined', async () => {
    const sql = 'SELECT * FROM local_tbl';
    const source = { type: 'duckdb', sql, attachDatabases: [] };

    render(
      <Wrap>
        <ResultPanel data={[{ id: 1 }]} currentSQL={sql} source={source as never} />
      </Wrap>
    );

    fireEvent.click(screen.getByTestId('export-parquet'));

    await waitFor(() => expect(exportMock).toHaveBeenCalledTimes(1));
    expect(exportMock).toHaveBeenCalledWith(
      expect.objectContaining({ sql, format: 'parquet', attach_databases: undefined })
    );
  });

  it('服务端导出财务 Excel 携带 format=xlsx 与 sheet_name', async () => {
    exportMock.mockResolvedValue({
      file_id: 'f-xlsx',
      download_url: '/api/query-results/export/f-xlsx/download',
      format: 'xlsx',
      sheet_count: 1,
    });
    const sql = 'SELECT 科目编码, 借方金额 FROM trial_balance';
    render(
      <Wrap>
        <ResultPanel
          data={[{ 科目编码: '001001', 借方金额: '1234.50' }]}
          currentSQL={`${sql} LIMIT 100`}
          currentBaseSQL={sql}
          singleResultSlotLabel="试算平衡表"
          source={{ type: 'duckdb', sql, attachDatabases: [] } as never}
        />
      </Wrap>
    );

    fireEvent.click(screen.getByTestId('export-excel-server'));

    await waitFor(() => expect(exportMock).toHaveBeenCalledTimes(1));
    expect(exportMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sql,
        format: 'xlsx',
        sheet_name: '试算平衡表',
        apply_row_limit: false,
      })
    );
  });

  it('多结果页支持一键导出多 Sheet 财务 Excel 工作簿', async () => {
    exportMock.mockResolvedValue({
      file_id: 'f-multi-xlsx',
      download_url: '/api/query-results/export/f-multi-xlsx/download',
      format: 'xlsx',
      sheet_count: 2,
    });
    const tabs = [
      {
        id: 't1',
        label: '科目汇总',
        query: {
          sql: 'SELECT 1 LIMIT 10',
          baseSql: 'SELECT * FROM trial_balance',
          source: { type: 'duckdb', sql: 'SELECT * FROM trial_balance' },
        },
        result: { data: [{ a: 1 }], columns: ['a'], loading: false, error: null },
      },
      {
        id: 't2',
        label: '银行流水',
        query: {
          sql: 'SELECT * FROM bank_flow',
          baseSql: 'SELECT * FROM bank_flow',
          source: {
            type: 'federated',
            sql: 'SELECT * FROM pg.bank_flow',
            attachDatabases: [{ alias: 'pg', connectionId: 'pg_conn' }],
          },
        },
        result: { data: [{ b: 2 }], columns: ['b'], loading: false, error: null },
      },
    ];

    render(
      <Wrap>
        <ResultPanel
          data={null}
          retainQueryResults
          resultTabs={tabs as never}
          activeResultTabId="t1"
        />
      </Wrap>
    );

    fireEvent.click(screen.getByTestId('export-excel-multisheet'));

    await waitFor(() => expect(exportMock).toHaveBeenCalledTimes(1));
    expect(exportMock).toHaveBeenCalledWith({
      format: 'xlsx',
      sheets: [
        expect.objectContaining({
          sheet_name: '科目汇总',
          sql: 'SELECT * FROM trial_balance',
          apply_row_limit: false,
        }),
        expect.objectContaining({
          sheet_name: '银行流水',
          sql: 'SELECT * FROM bank_flow',
          attach_databases: [{ alias: 'pg', connection_id: 'pg_conn' }],
          apply_row_limit: false,
        }),
      ],
    });
  });

  it('XLSX 超 1048576 行时提示改用 CSV 或 Parquet', async () => {
    exportMock.mockRejectedValue(
      Object.assign(new Error('limit exceeded'), { code: 'XLSX_ROW_LIMIT_EXCEEDED' })
    );
    const sql = 'SELECT * FROM big_gl';
    render(
      <Wrap>
        <ResultPanel data={[{ id: 1 }]} currentSQL={sql} source={{ type: 'duckdb', sql } as never} />
      </Wrap>
    );

    fireEvent.click(screen.getByTestId('export-excel-server'));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    const message = vi.mocked(toast.error).mock.calls[0][0] as string;
    expect(message).toContain('CSV');
    expect(message).toContain('Parquet');
  });
  /** Regression 2026-12-13: renamed execution history entries supply Excel sheet names. */
  it('uses customName as Excel sheet name when multi-sheet exporting renamed records', async () => {
    exportMock.mockClear();
    exportMock.mockResolvedValue({
      file_id: 'f-renamed-xlsx',
      download_url: '/api/query-results/export/f-renamed-xlsx/download',
      format: 'xlsx',
      sheet_count: 2,
    });
    const tabs = [
      {
        id: 't1',
        label: '结果_1',
        labelSeq: 1,
        customName: '科目汇总_重命名',
        query: { sql: 'SELECT * FROM trial_balance', source: { type: 'duckdb' } },
        result: { data: [{ a: 1 }], columns: ['a'], loading: false, error: null },
      },
      {
        id: 't2',
        label: '结果_2',
        labelSeq: 2,
        query: { sql: 'SELECT * FROM bank_flow', source: { type: 'duckdb' } },
        result: { data: [{ b: 2 }], columns: ['b'], loading: false, error: null },
      },
    ];
    render(
      <Wrap>
        <ResultPanel data={null} retainQueryResults resultTabs={tabs as never} activeResultTabId="t1" />
      </Wrap>
    );
    fireEvent.click(screen.getByTestId('export-excel-multisheet'));
    await waitFor(() => expect(exportMock).toHaveBeenCalledTimes(1));
    expect(exportMock).toHaveBeenCalledWith({
      format: 'xlsx',
      sheets: [
        expect.objectContaining({ sheet_name: '科目汇总_重命名' }),
        expect.objectContaining({ sheet_name: 'query.result.tabLabel' }),
      ],
    });
  });
});

/** Regression 2026-11-03: export retains the original remote service and base SQL. */
it('exports full remote results from the captured service', async () => {
  exportMock.mockClear();
  exportMock.mockResolvedValue({ file_id: 'remote-export', download_url: '/api/query-results/export/remote-export/download', format: 'parquet' });
  render(<Wrap><ResultPanel data={[{ id: 1 }]} currentSQL="SELECT * FROM orders LIMIT 10" currentBaseSQL="SELECT * FROM orders" source={{ type: 'quack', connectionId: 'service-a', connectionName: 'Analytics' }} /></Wrap>);
  fireEvent.click(screen.getByTestId('export-parquet'));
  await waitFor(() => expect(exportMock).toHaveBeenCalledWith(expect.objectContaining({ sql: 'SELECT * FROM orders', quack_service_id: 'service-a' })));
});
