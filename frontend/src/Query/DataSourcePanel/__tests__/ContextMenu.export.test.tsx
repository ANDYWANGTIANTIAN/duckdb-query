/**
 * TableContextMenu export tests:
 * - Exposes CSV, Parquet, and Excel (.xlsx) options for DuckDB tables
 * - Web/Docker download uses exportQueryResults(format='xlsx', sheet_name) + openExternal
 * - Desktop (Tauri) save-to-path calls pickSavePath -> exportQueryResults -> saveQueryExportToPath (and aborts on cancel)
 * - XLSX_ROW_LIMIT_EXCEEDED shows guidance toast instead of generic error
 */
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  exportQueryResults: vi.fn(),
  getQueryExportDownloadUrl: vi.fn((p: string) => `http://localhost:8000${p}`),
  saveQueryExportToPath: vi.fn(),
  isTauri: vi.fn(() => false),
  openExternal: vi.fn(),
  pickSavePath: vi.fn(),
  showDownloadStartedToast: vi.fn(),
  showSavedToToast: vi.fn(),
  showErrorToast: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | Record<string, unknown>) =>
      typeof fallback === 'string' ? fallback : key,
  }),
}));

vi.mock('@/api', () => ({
  deleteDuckDBTable: vi.fn(),
  executeDuckDBSQL: vi.fn(),
  exportQueryResults: mocks.exportQueryResults,
  getExternalTableDetail: vi.fn(),
  getQueryExportDownloadUrl: mocks.getQueryExportDownloadUrl,
  saveQueryExportToPath: mocks.saveQueryExportToPath,
}));

vi.mock('@/desktop/openExternal', () => ({
  isTauri: mocks.isTauri,
  openExternal: mocks.openExternal,
}));

vi.mock('@/desktop/saveLocal', () => ({
  pickSavePath: mocks.pickSavePath,
}));

vi.mock('@/utils/toastHelpers', () => ({
  showSuccessToast: vi.fn(),
  showErrorToast: mocks.showErrorToast,
  showDownloadStartedToast: mocks.showDownloadStartedToast,
  showSavedToToast: mocks.showSavedToToast,
}));

vi.mock('sonner', () => ({
  toast: { info: vi.fn(), error: mocks.toastError },
}));

vi.mock('@/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: React.PropsWithChildren) => <>{children}</>,
  ContextMenuTrigger: ({ children }: React.PropsWithChildren) => <>{children}</>,
  ContextMenuContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  ContextMenuItem: ({
    children,
    disabled,
    onClick,
  }: React.PropsWithChildren<{ disabled?: boolean; onClick?: () => void }>) => (
    <button type="button" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
  ContextMenuSeparator: () => null,
  ContextMenuSub: ({ children }: React.PropsWithChildren) => <>{children}</>,
  ContextMenuSubContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  ContextMenuSubTrigger: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));

import { TableContextMenu } from '../ContextMenu';
import type { SelectedTableObject } from '@/types/SelectedTable';

const LOCAL_TABLE: SelectedTableObject = { name: '凭证_明细表', source: 'duckdb' };
const EXTERNAL_TABLE: SelectedTableObject = {
  name: 'remote_orders',
  source: 'external',
  connection: { id: 'conn-1', name: 'ERP', type: 'mysql' },
};

function renderMenu(table: SelectedTableObject = LOCAL_TABLE) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TableContextMenu table={table}>
        <span>{table.name}</span>
      </TableContextMenu>
    </QueryClientProvider>
  );
}

describe('TableContextMenu export options', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isTauri.mockReturnValue(false);
    mocks.exportQueryResults.mockResolvedValue({
      file_id: 'exp-123',
      download_url: '/api/query-results/export/exp-123/download',
      format: 'xlsx',
    });
    mocks.saveQueryExportToPath.mockResolvedValue({
      path: '/tmp/export.xlsx',
      size_bytes: 1024,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('shows CSV, Parquet, and Excel (.xlsx) options for DuckDB tables and hides them for external tables', () => {
    renderMenu(LOCAL_TABLE);
    expect(screen.getByRole('button', { name: 'CSV' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Parquet' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Excel (.xlsx)' })).toBeInTheDocument();
    cleanup();

    renderMenu(EXTERNAL_TABLE);
    expect(screen.queryByRole('button', { name: 'Excel (.xlsx)' })).not.toBeInTheDocument();
  });

  it('exports xlsx via web download with table filename and sheet_name', async () => {
    renderMenu(LOCAL_TABLE);
    fireEvent.click(screen.getByRole('button', { name: 'Excel (.xlsx)' }));

    await waitFor(() => {
      expect(mocks.exportQueryResults).toHaveBeenCalledWith({
        sql: 'SELECT * FROM "凭证_明细表"',
        format: 'xlsx',
        sheet_name: '凭证_明细表',
      });
    });

    expect(mocks.openExternal).toHaveBeenCalledWith(
      'http://localhost:8000/api/query-results/export/exp-123/download?filename=%E5%87%AD%E8%AF%81_%E6%98%8E%E7%BB%86%E8%A1%A8'
    );
    expect(mocks.showDownloadStartedToast).toHaveBeenCalledWith(
      expect.any(Function),
      '凭证_明细表.xlsx'
    );
  });

  it('exports xlsx via native save-to-path in Tauri desktop mode and aborts cleanly on cancel', async () => {
    mocks.isTauri.mockReturnValue(true);
    mocks.pickSavePath.mockResolvedValueOnce(null);

    renderMenu(LOCAL_TABLE);
    fireEvent.click(screen.getByRole('button', { name: 'Excel (.xlsx)' }));

    await waitFor(() => expect(mocks.pickSavePath).toHaveBeenCalledWith('凭证_明细表.xlsx'));
    expect(mocks.exportQueryResults).not.toHaveBeenCalled();

    mocks.pickSavePath.mockResolvedValueOnce('/Users/cpa/Desktop/凭证_明细表.xlsx');
    fireEvent.click(screen.getByRole('button', { name: 'Excel (.xlsx)' }));

    await waitFor(() => {
      expect(mocks.saveQueryExportToPath).toHaveBeenCalledWith('exp-123', {
        targetPath: '/Users/cpa/Desktop/凭证_明细表.xlsx',
      });
    });
    expect(mocks.showSavedToToast).toHaveBeenCalledWith(
      expect.any(Function),
      '/Users/cpa/Desktop/凭证_明细表.xlsx'
    );
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('shows row-limit guidance toast when XLSX_ROW_LIMIT_EXCEEDED is returned', async () => {
    mocks.exportQueryResults.mockRejectedValueOnce(
      Object.assign(new Error('Row limit exceeded'), { code: 'XLSX_ROW_LIMIT_EXCEEDED' })
    );

    renderMenu(LOCAL_TABLE);
    fireEvent.click(screen.getByRole('button', { name: 'Excel (.xlsx)' }));

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    expect(mocks.toastError.mock.calls[0][0]).toContain('1,048,576');
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
  });
});
