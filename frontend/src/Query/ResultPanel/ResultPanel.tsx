/**
 * 结果面板组件（TanStack DataGrid）
 */

import React, { useState, useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Database, AlertCircle, Loader2, Sparkles, MessageSquare, GitCompareArrows } from 'lucide-react';
import { toast } from 'sonner';
import {
  exportQueryResults,
  getQueryExportDownloadUrl,
  saveQueryExportToPath,
  toAttachDatabasesPayload,
  runAgent,
  type ApiError,
  type ExcelSheetExportSpec,
  type PushdownInfo,
} from '@/api';
import {
  showErrorToast,
  showSavedToToast,
  showDownloadStartedToast,
} from '@/utils/toastHelpers';
import { parseDuckDbErrorSuggestion } from '@/utils/sqlErrorHelper';
import { localizeSqlError } from '@/utils/sqlErrorLocalizer';
import { findChinesePunctuationIssues } from '@/Query/SQLQuery/monacoChinesePunctuation';
import { openExternal, isTauri } from '@/desktop/openExternal';
import { pickSavePath } from '@/desktop/saveLocal';
import { Button } from '@/components/ui/button';
import { SQLHighlight } from '@/components/SQLHighlight';
import { useAiEnabled } from '@/hooks/useAiEnabled';
import { SQLChangePreviewDialog } from '@/Query/SQLQuery/ai/SQLChangePreviewDialog';
import { agentChatBus } from '@/Query/SQLQuery/ai/agentChatBus';

/** repair_sql 的 result 形状(= 旧 ErrorFixResult:结构不变)。 */
interface RepairResult {
  explanation: string;
  fixed_sql: string | null;
  safe: boolean;
}
import { parseSQLTableReferences } from '@/utils/sqlUtils';
import { EngineCompatSelfHealBanner } from '@/Query/components/EngineCompatSelfHealBanner';
import { IS_DEMO } from '@/demo/isDemo';

import { DataGridWrapper } from './DataGridWrapper';
import type { DataGridApi } from './DataGridWrapper';
import type { DataGridColumnInfo } from './types';
import { ResultToolbar } from './ResultToolbar';
import { AsyncTaskDialog } from '@/Query/AsyncTasks/AsyncTaskDialog';
import { useDataGridColumns } from './hooks/useDataGridColumns';
import type { DuckdbColumnType, TableSource } from '@/types/queryWorkspace';
import { ResultTabGridPane } from './ResultTabGridPane';
import type { ResultTabEntry } from './resultTabUtils';
import { ChartView } from '@/Query/Charts/ChartView';
import { useKeyboardShortcuts } from '@/Settings/shortcuts/useKeyboardShortcuts';
import { EmptyState } from '@/components/EmptyState';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { MetricCards } from './MetricCards';
import { PushdownStatus } from '@/Query/components/PushdownStatus';
import {
  DEFAULT_EXECUTION_RECORDS_WIDTH,
  ExecutionRecordsList,
  type ActiveExecutionRecord,
} from './ExecutionRecordsList';
import { ExecutionLogView } from './ExecutionLogView';
import { ExecutionOverviewView } from './ExecutionOverviewView';

const MIN_RECORDS_WIDTH = 180;
const MAX_RECORDS_WIDTH = 560;
const RECORDS_WIDTH_STORAGE_KEY = 'duckquery.executionRecordsWidth';

function loadStoredRecordsWidth(): number {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return DEFAULT_EXECUTION_RECORDS_WIDTH;
    }
    const raw = window.localStorage.getItem(RECORDS_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_EXECUTION_RECORDS_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_EXECUTION_RECORDS_WIDTH;
    return Math.min(MAX_RECORDS_WIDTH, Math.max(MIN_RECORDS_WIDTH, Math.round(parsed)));
  } catch {
    return DEFAULT_EXECUTION_RECORDS_WIDTH;
  }
}

function persistRecordsWidth(width: number): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(RECORDS_WIDTH_STORAGE_KEY, String(width));
    }
  } catch {
    /* ignore storage write failures */
  }
}

export interface ResultPanelProps {
  pushdown?: PushdownInfo | null;
  viewRequest?: { view: 'metrics' | 'table'; key: number };
  data: Record<string, unknown>[] | null;
  columns?: string[] | null;
  duckdbColumnTypes?: DuckdbColumnType[];
  loading?: boolean;
  error?: Error | null;
  executionTime?: number;
  execTime?: number;
  previewLimitApplied?: number | null;
  /** 重新执行最近一次查询（单结果槽） */
  onRefresh?: () => void;
  /** 仅刷新指定结果 Tab（多 Tab 模式） */
  onRefreshTab?: (tabId: string) => void;
  /** 最近一次执行失败的报错文本(工作区级,两种结果模式都有):自愈横幅据此判断是否渲染。
   *  多 Tab 模式下失败的新查询不产生结果 Tab,面板 error 恒为空,必须走这条独立通道 */
  selfHealErrorMessage?: string | null;
  /** 自愈横幅"重跑":用失败时的 SQL/source 原样重执行 */
  onSelfHealRerun?: () => void;
  className?: string;
  emptyMessage?: string;
  showToolbar?: boolean;
  currentSQL?: string;
  /** 无系统 LIMIT 的基础 SQL(生成式面板的 sql 烤入了预览 LIMIT);服务端导出优先用它 */
  currentBaseSQL?: string;
  source?: TableSource;
  autoOpenImportDialog?: boolean;
  onAutoOpenImportDialogConsumed?: () => void;
  /** 保留多结果 Tab / 运行记录列表模式 */
  retainQueryResults?: boolean;
  resultTabs?: ResultTabEntry[];
  activeResultTabId?: string | null;
  activeExecution?: ActiveExecutionRecord | null;
  onSelectResultTab?: (id: string) => void;
  onCloseResultTab?: (id: string) => void;
  onCloseOtherResultTabs?: (id: string) => void;
  onCloseResultTabsToLeft?: (id: string) => void;
  onCloseResultTabsToRight?: (id: string) => void;
  onTogglePinResultTab?: (id: string) => void;
  onRenameResultTab?: (id: string, name: string) => void;
  onClearUnpinnedResultTabs?: () => void;
  /** 未开启保留时的单槽标题 */
  singleResultSlotLabel?: string;
  /** 图表下钻:收到明细 SQL,由调用方负责填入编辑器(不自动执行) */
  onDrilldown?: (sql: string, source?: TableSource) => void;
}

const emptyStats = {
  totalRows: 0,
  filteredRows: 0,
  columnCount: 0,
  visibleColumnCount: 0,
};

export const ResultPanel: React.FC<ResultPanelProps> = ({
  pushdown,
  viewRequest,
  data,
  columns,
  duckdbColumnTypes,
  loading = false,
  error = null,
  executionTime,
  execTime,
  previewLimitApplied,
  onRefresh,
  onRefreshTab,
  selfHealErrorMessage = null,
  onSelfHealRerun,
  className = '',
  emptyMessage,
  showToolbar = true,
  currentSQL,
  currentBaseSQL,
  source,
  autoOpenImportDialog = false,
  onAutoOpenImportDialogConsumed,
  retainQueryResults = false,
  resultTabs = [],
  activeResultTabId = null,
  activeExecution = null,
  onSelectResultTab,
  onCloseResultTab,
  onCloseOtherResultTabs,
  onCloseResultTabsToLeft: _onCloseResultTabsToLeft,
  onCloseResultTabsToRight: _onCloseResultTabsToRight,
  onTogglePinResultTab,
  onRenameResultTab,
  onClearUnpinnedResultTabs,
  singleResultSlotLabel,
  onDrilldown,
}) => {
  const actualExecTime = executionTime ?? execTime;
  const { t, i18n } = useTranslation('common');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [saveSnapshot, setSaveSnapshot] = useState<{ sql: string; source?: TableSource } | null>(null);
  const [dataGridStats, setDataGridStats] = useState<{
    totalRows: number;
    filteredRows: number;
    selectedCells: number;
    columnCount: number;
    visibleColumnCount: number;
  } | null>(null);
  const [gridColumns, setGridColumns] = useState<DataGridColumnInfo[]>([]);
  const dataGridRef = useRef<DataGridApi>(null);
  const gridApisRef = useRef<Map<string, DataGridApi>>(new Map());
  const listLayoutRef = useRef<HTMLDivElement>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  const [resultView, setResultView] = useState<'table' | 'chart' | 'metrics'>('table');
  const [recordsCollapsed, setRecordsCollapsed] = useState(false);
  const [recordsWidth, setRecordsWidth] = useState<number>(() => loadStoredRecordsWidth());
  const [activeDetailTab, setActiveDetailTab] = useState<'result' | 'log' | 'overview'>('result');

  useEffect(() => () => {
    resizeCleanupRef.current?.();
  }, []);

  const getMaxRecordsWidth = useCallback(() => {
    const containerWidth = listLayoutRef.current?.getBoundingClientRect().width ?? 0;
    if (containerWidth <= 0) {
      return MAX_RECORDS_WIDTH;
    }
    return Math.min(
      MAX_RECORDS_WIDTH,
      Math.max(MIN_RECORDS_WIDTH, Math.floor(containerWidth * 0.6))
    );
  }, []);

  const handleStartRecordsResize = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      resizeCleanupRef.current?.();

      const startX = event.clientX;
      const startWidth = recordsWidth;
      const maxAllowed = getMaxRecordsWidth();
      let latestWidth = startWidth;
      const previousCursor = document.body.style.cursor;
      const previousUserSelect = document.body.style.userSelect;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const handleMouseMove = (moveEvent: MouseEvent) => {
        const delta = moveEvent.clientX - startX;
        latestWidth = Math.min(maxAllowed, Math.max(MIN_RECORDS_WIDTH, Math.round(startWidth + delta)));
        setRecordsWidth(latestWidth);
      };

      const cleanup = () => {
        document.removeEventListener('mousemove', handleMouseMove);
        document.removeEventListener('mouseup', handleMouseUp);
        document.body.style.cursor = previousCursor;
        document.body.style.userSelect = previousUserSelect;
        resizeCleanupRef.current = null;
      };

      const handleMouseUp = () => {
        cleanup();
        persistRecordsWidth(latestWidth);
      };

      resizeCleanupRef.current = cleanup;
      document.addEventListener('mousemove', handleMouseMove);
      document.addEventListener('mouseup', handleMouseUp);
    },
    [getMaxRecordsWidth, recordsWidth]
  );

  const handleResetRecordsWidth = useCallback(() => {
    setRecordsWidth(DEFAULT_EXECUTION_RECORDS_WIDTH);
    persistRecordsWidth(DEFAULT_EXECUTION_RECORDS_WIDTH);
  }, []);

  const handleRecordsResizeKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      const maxAllowed = getMaxRecordsWidth();
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setRecordsWidth((prev) => {
          const next = Math.max(MIN_RECORDS_WIDTH, prev - 16);
          persistRecordsWidth(next);
          return next;
        });
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        setRecordsWidth((prev) => {
          const next = Math.min(maxAllowed, prev + 16);
          persistRecordsWidth(next);
          return next;
        });
      } else if (event.key === 'Home') {
        event.preventDefault();
        handleResetRecordsWidth();
      }
    },
    [getMaxRecordsWidth, handleResetRecordsWidth]
  );

  const activeTab = React.useMemo(
    () => resultTabs.find((tab) => tab.id === activeResultTabId) ?? null,
    [resultTabs, activeResultTabId]
  );

  const registerGridApi = useCallback((tabId: string, api: DataGridApi | null) => {
    if (api) {
      gridApisRef.current.set(tabId, api);
    } else {
      gridApisRef.current.delete(tabId);
    }
  }, []);

  const getActiveGridApi = useCallback((): DataGridApi | undefined => {
    // 单槽模式(retainQueryResults 默认 false)下没有 activeResultTabId,grid 挂在
    // dataGridRef 上——必须回退到它,否则列操作(切换/显隐/自适应列宽)因拿不到 API 被
    // ?. 静默吞掉,表现为"列面板能开、点了没反应"。多页模式仍优先按 tabId 取。
    if (activeResultTabId) {
      return gridApisRef.current.get(activeResultTabId) ?? dataGridRef.current ?? undefined;
    }
    return dataGridRef.current ?? undefined;
  }, [activeResultTabId]);

  const useMultiTabGrids = retainQueryResults && resultTabs.length > 0;
  const useListLayout = retainQueryResults && (resultTabs.length > 0 || Boolean(activeExecution));

  const effectiveSource = useMultiTabGrids ? activeTab?.query.source : source;
  const effectiveSQL = useMultiTabGrids ? activeTab?.query.sql : currentSQL;
  const effectiveSaveSql = useMultiTabGrids ? activeTab?.query.baseSql ?? activeTab?.query.sql : currentBaseSQL ?? currentSQL;
  const saveSql = importDialogOpen && saveSnapshot ? saveSnapshot.sql : effectiveSaveSql;
  const saveSource = importDialogOpen && saveSnapshot ? saveSnapshot.source : effectiveSource;

  // 图表视图：列信息（多页用激活 tab 的,单槽用外层;优先 duckdbColumnTypes 取精确类型）
  const chartColumns = React.useMemo(() => {
    const dct = useMultiTabGrids ? activeTab?.result.duckdbColumnTypes : duckdbColumnTypes;
    const cols = useMultiTabGrids ? activeTab?.result.columns : columns;
    if (dct && dct.length > 0) {
      return dct.map((c) => ({ name: c.name, type: c.duckdb_type }));
    }
    if (cols && cols.length > 0) {
      return cols.map((name) => ({ name, type: '' }));
    }
    return [];
  }, [useMultiTabGrids, activeTab?.result.duckdbColumnTypes, activeTab?.result.columns, duckdbColumnTypes, columns]);

  // 图表视图:attach 从 effectiveSource(单槽=source / 多页=activeTab.query.source)取,
  // 二者都已传入;不依赖未被父级传递的 attachDatabases prop(否则联邦图表重跑拿不到 ATTACH)。
  const effectiveAttachDatabases = React.useMemo(
    () =>
      (effectiveSource?.attachDatabases || []).map((d) => ({
        alias: d.alias,
        connectionId: d.connectionId,
      })),
    [effectiveSource],
  );

  const chartSource = React.useMemo(() => ({
    quackServiceId: effectiveSource?.type === 'quack' ? effectiveSource.connectionId : undefined,
    sql: effectiveSQL ?? null,
    baseSql: effectiveSaveSql ?? null,
    attachDatabases: effectiveAttachDatabases,
    requiresFederated: effectiveSource?.type === 'federated',
    dorisNative: effectiveSource?.dorisNative ?? (effectiveSource?.databaseType === 'doris' ? true : undefined),
  }), [effectiveSQL, effectiveSaveSql, effectiveAttachDatabases, effectiveSource?.type, effectiveSource?.connectionId, effectiveSource?.databaseType, effectiveSource?.dorisNative]);

  // AI 报错医生（LLM 解释并修复），仅在 AI 开启时露出入口
  const aiEnabled = useAiEnabled();
  const [aiFix, setAiFix] = useState<RepairResult | null>(null);
  const [aiFixing, setAiFixing] = useState(false);
  const [repairPreviewOpen, setRepairPreviewOpen] = useState(false);

  // 图表数据源（多页用激活 tab,单槽用外层),供单/多页两条渲染路径共用
  const aiLocale: 'zh' | 'en' = i18n.language?.startsWith('zh') ? 'zh' : 'en';
  const chartRows = (useMultiTabGrids ? activeTab?.result.data : data) ?? [];

  // 新一次执行产生新结果时,视图切回默认的「表格」(如从图表下钻执行明细 SQL 后不该停在图表页)
  const latestResultRows = useMultiTabGrids ? activeTab?.result.data : data;
  React.useEffect(() => {
    setResultView('table');
  }, [latestResultRows]);
  React.useEffect(() => {
    if (viewRequest) setResultView(viewRequest.view);
  }, [viewRequest]);
  React.useEffect(
    () =>
      agentChatBus.registerChartOpener(() => {
        setActiveDetailTab('result');
        setResultView('chart');
      }),
    [],
  );

  const activeError = useMultiTabGrids ? (activeTab?.result.error ?? null) : error;
  React.useEffect(() => {
    setActiveDetailTab('result');
  }, [activeResultTabId]);
  React.useEffect(() => {
    setAiFix(null);
    setRepairPreviewOpen(false);
  }, [activeResultTabId, effectiveSQL, effectiveSource?.type, activeError]);
  const showMetrics = chartRows.length === 1 && chartColumns.length > 0
    && chartColumns.every((column) => !/JSON|VARIANT|STRUCT|MAP|UNION|\[/.test(column.type.toUpperCase()));
  const chartPreviewLimit = useMultiTabGrids
    ? activeTab?.result.previewLimitApplied
    : previewLimitApplied;
  const chartTruncated = chartPreviewLimit != null && chartRows.length >= chartPreviewLimit;

  const chartViewEl = (
    <div className="h-full overflow-auto p-3">
      <ChartView
        columns={chartColumns}
        rows={chartRows}
        truncated={chartTruncated}
        source={chartSource}
        aiEnabled={aiEnabled}
        locale={aiLocale}
        onDrilldown={onDrilldown ? (sql) => onDrilldown(sql, effectiveSource) : undefined}
      />
    </div>
  );

  const showImportButton = !!effectiveSQL;
  const alternateView = resultView === 'metrics' && showMetrics
    ? <MetricCards row={chartRows[0]} columns={chartColumns.map((column) => column.name)} sql={effectiveSQL} />
    : chartViewEl;

  const { columns: gridColumnDefs } = useDataGridColumns({
    data,
    fieldOrder: columns,
    duckdbColumnTypes,
    sampleSize: 100,
    enableFilters: true,
    enableSorting: true,
  });

  const toolbarStats = dataGridStats
    ? {
        totalRows: dataGridStats.totalRows,
        filteredRows: dataGridStats.filteredRows,
        columnCount: dataGridStats.columnCount,
        visibleColumnCount: dataGridStats.visibleColumnCount,
      }
    : emptyStats;

  const handleToggleFullscreen = useCallback(() => {
    setIsFullscreen((prev) => !prev);
  }, []);

  const handleImportClick = useCallback(() => {
    if (!effectiveSaveSql) return;
    setSaveSnapshot({ sql: effectiveSaveSql, source: effectiveSource ? {
      ...effectiveSource, attachDatabases: effectiveSource.attachDatabases?.map(item => ({ ...item })),
    } : undefined });
    setImportDialogOpen(true);
  }, [effectiveSaveSql, effectiveSource]);

  const handleColumnVisibilityChange = useCallback((columns: DataGridColumnInfo[]) => {
    setGridColumns(columns);
  }, []);

  useEffect(() => {
    if (!autoOpenImportDialog) return;
    handleImportClick();
    onAutoOpenImportDialogConsumed?.();
  }, [autoOpenImportDialog, handleImportClick, onAutoOpenImportDialogConsumed]);


  const extractApiErrorCode = (err: unknown): string | undefined => {
    if (!err || typeof err !== 'object') return undefined;
    const candidate = err as { code?: unknown; messageCode?: unknown };
    if (typeof candidate.code === 'string' && candidate.code) return candidate.code;
    if (typeof candidate.messageCode === 'string' && candidate.messageCode) {
      return candidate.messageCode;
    }
    return undefined;
  };

  const handleServerExportByFormat = useCallback(
    async (format: 'parquet' | 'xlsx', applyRowLimit: boolean) => {
      // 基础 SQL 优先(无系统预览 LIMIT):全量导出才是真全量;生成式面板(JOIN/SET/Pivot)的
      // query.sql 烤入了预览 LIMIT,不能用作导出输入(复审 P1)
      const sql = useMultiTabGrids
        ? (activeTab?.query.baseSql ?? activeTab?.query.sql)?.trim()
        : (currentBaseSQL ?? currentSQL)?.trim();
      if (!sql) {
        showErrorToast(t, 'EXPORT_NO_SQL', t('query.result.exportNoSql', '无 SQL 可导出'));
        return;
      }
      const defaultFileName = format === 'xlsx' ? 'query_result.xlsx' : 'query_result.parquet';
      const sheetName = format === 'xlsx'
        ? (useMultiTabGrids ? (activeTab?.customName || activeTab?.label) : singleResultSlotLabel) || 'Result'
        : undefined;
      try {
        // 桌面:先让用户经原生存盘对话框选路径,再服务端导出并直写过去
        // (免浏览器跳转、免二次落盘);Web 维持浏览器流式下载
        let targetPath: string | null = null;
        if (isTauri()) {
          targetPath = await pickSavePath(defaultFileName);
          if (!targetPath) return; // 用户取消
        }
        const result = await exportQueryResults({
          quack_service_id: effectiveSource?.type === 'quack' ? effectiveSource.connectionId : undefined,
          ...(effectiveSource?.dorisNative === false ? { doris_native: false } : {}),
          sql,
          format,
          ...(sheetName ? { sheet_name: sheetName } : {}),
          apply_row_limit: applyRowLimit,
          // attach 必须取自 effectiveSource(单槽=source / 多页=activeTab.query.source),
          // 与图表视图同源;原来的 attachDatabases prop 父级并不可靠传递,联邦导出会
          // 拿不到 ATTACH → "schema xxx does not exist"(与 effectiveSQL 配套)。
          attach_databases: toAttachDatabasesPayload(effectiveAttachDatabases),
        });
        if (targetPath) {
          await saveQueryExportToPath(result.file_id, { targetPath });
          showSavedToToast(t, targetPath);
          return;
        }
        const url = getQueryExportDownloadUrl(result.download_url);
        openExternal(url);
        showDownloadStartedToast(t);
      } catch (err) {
        if (extractApiErrorCode(err) === 'XLSX_ROW_LIMIT_EXCEEDED') {
          toast.error(
            t(
              'query.result.xlsxRowLimitExceeded',
              '单表超过 Excel 最大行数限制（1,048,576 行），请改用 CSV 或 Parquet 格式导出'
            ),
            { duration: 9000 }
          );
          return;
        }
        showErrorToast(
          t,
          err instanceof Error ? err : 'EXPORT_FAILED',
          format === 'xlsx'
            ? t('query.result.exportExcelFailed', 'Excel 导出失败')
            : t('query.result.exportParquetFailed', 'Parquet 导出失败')
        );
      }
    },
    [
      useMultiTabGrids,
      activeTab?.query.sql,
      activeTab?.query.baseSql,
      activeTab?.customName,
      activeTab?.label,
      singleResultSlotLabel,
      currentSQL,
      currentBaseSQL,
      effectiveAttachDatabases,
      effectiveSource,
      t,
    ]
  );

  const handleExportParquetServer = useCallback(
    (applyRowLimit: boolean) => handleServerExportByFormat('parquet', applyRowLimit),
    [handleServerExportByFormat]
  );

  const handleExportExcelServer = useCallback(
    (applyRowLimit: boolean) => handleServerExportByFormat('xlsx', applyRowLimit),
    [handleServerExportByFormat]
  );

  const exportableTabs = resultTabs.filter(
    (tab) => !tab.result.error && !!(tab.query.baseSql ?? tab.query.sql)?.trim()
  );
  const multiSheetExportCount = retainQueryResults ? exportableTabs.length : 0;

  const handleExportMultiSheetExcel = useCallback(async () => {
    const sheets: ExcelSheetExportSpec[] = resultTabs
      .filter((tab) => !tab.result.error)
      .map((tab) => {
        const tabSql = (tab.query.baseSql ?? tab.query.sql)?.trim() ?? '';
        const sheetLabel =
          tab.customName ||
          (tab.labelSeq !== undefined
            ? t('query.result.tabLabel', { defaultValue: '结果_{{n}}', n: tab.labelSeq })
            : tab.label || tab.id);
        return {
          sheet_name: sheetLabel,
          sql: tabSql,
          attach_databases: toAttachDatabasesPayload(tab.query.source?.attachDatabases),
          quack_service_id:
            tab.query.source?.type === 'quack' ? tab.query.source.connectionId : undefined,
          ...(tab.query.source?.dorisNative === false ? { doris_native: false } : {}),
          apply_row_limit: false,
        };
      })
      .filter((spec) => spec.sql.length > 0);

    if (sheets.length === 0) {
      showErrorToast(
        t,
        'EXPORT_NO_DATA',
        t('query.result.exportExcelNoMultiSheetTabs', '没有可导出的查询结果标签页')
      );
      return;
    }

    try {
      let targetPath: string | null = null;
      if (isTauri()) {
        targetPath = await pickSavePath('query_results_multi_sheet.xlsx');
        if (!targetPath) return;
      }
      const result = await exportQueryResults({
        format: 'xlsx',
        sheets,
      });
      if (targetPath) {
        await saveQueryExportToPath(result.file_id, { targetPath });
        showSavedToToast(t, targetPath);
        return;
      }
      const url = getQueryExportDownloadUrl(result.download_url);
      openExternal(url);
      showDownloadStartedToast(t);
    } catch (err) {
      if (extractApiErrorCode(err) === 'XLSX_ROW_LIMIT_EXCEEDED') {
        toast.error(
          t(
            'query.result.xlsxRowLimitExceeded',
            '单表超过 Excel 最大行数限制（1,048,576 行），请改用 CSV 或 Parquet 格式导出'
          ),
          { duration: 9000 }
        );
        return;
      }
      showErrorToast(
        t,
        err instanceof Error ? err : 'EXPORT_FAILED',
        t('query.result.exportExcelFailed', 'Excel 导出失败')
      );
    }
  }, [resultTabs, t]);

  const handleRefreshActiveTab = useCallback(() => {
    if (useMultiTabGrids && activeResultTabId && onRefreshTab) {
      onRefreshTab(activeResultTabId);
      return;
    }
    onRefresh?.();
  }, [useMultiTabGrids, activeResultTabId, onRefreshTab, onRefresh]);

  // Cmd+R / Ctrl+R：重跑当前结果查询（capture 阶段拦截浏览器刷新；可在 设置-键盘快捷键 中改键）
  useKeyboardShortcuts({ rerunQuery: handleRefreshActiveTab });

  const toolbarProps = {
    showMetrics,
    stats: toolbarStats,
    gridColumns,
    onToggleColumn: (field: string) => getActiveGridApi()?.toggleColumnVisibility(field),
    onShowAllColumns: () => getActiveGridApi()?.showAllColumns(),
    onResetColumns: () => getActiveGridApi()?.resetColumns(),
    onAutoFitColumns: () => getActiveGridApi()?.autoFitAllColumns(),
    onFitToWidth: () => getActiveGridApi()?.fitToWidth(),
    onExportCsv: () => getActiveGridApi()?.exportDataAsCsv(),
    onExportExcel: () => getActiveGridApi()?.exportDataAsExcel(),
    onExportJson: () => getActiveGridApi()?.exportDataAsJson(),
    // Demo:服务端 Parquet / 财务 Excel 导出走服务端 → 关闭(CSV/Excel/JSON 是客户端导出,保留)
    onExportParquet: !IS_DEMO && (currentSQL || activeTab?.query.sql)
      ? handleExportParquetServer
      : undefined,
    onExportExcelServer: !IS_DEMO && (currentSQL || activeTab?.query.sql)
      ? handleExportExcelServer
      : undefined,
    onExportMultiSheetExcel: !IS_DEMO && multiSheetExportCount >= 2
      ? handleExportMultiSheetExcel
      : undefined,
    multiSheetExportCount,
    onToggleFullscreen: handleToggleFullscreen,
    isFullscreen,
    // Demo:结果存为 DuckDB 表走服务端 → 隐藏
    showImportButton: !IS_DEMO && !!showImportButton,
    onImportToDuckDB: handleImportClick,
  };

  // 单结果槽左侧标题（运行记录模式由右侧内容栏统一承载子标签）
  const headerLeft =
    !retainQueryResults && singleResultSlotLabel ? (
      <span className="truncate px-3 text-xs font-medium text-foreground">
        {singleResultSlotLabel}
      </span>
    ) : null;

  // 顶部合并栏：左 表名（滚动）┃ 右 工具栏按钮。竖线在按钮组左侧
  const renderHeaderBar = (toolbar: React.ReactNode) => {
    if (!headerLeft && !toolbar) return null;
    return (
      <>
        <div className="flex items-stretch border-b border-border bg-muted/30 min-h-10">
          <div className="flex min-w-0 flex-1 items-center overflow-x-auto">{headerLeft}
          </div>
          {toolbar && (
            <div className="flex shrink-0 items-center pr-2">
              <div className="mx-2 h-4 w-px bg-border" />
              {toolbar}
            </div>
          )}
        </div>
        {/* 自愈横幅挂在头部栏下方:与结果视图分支无关,多记录模式失败也可见 */}
        <PushdownStatus report={pushdown} />
        {selfHealErrorMessage && onSelfHealRerun && effectiveSource?.type !== 'quack' && (
          <EngineCompatSelfHealBanner
            errorMessage={selfHealErrorMessage}
            onRerun={onSelfHealRerun}
            className="mx-3 mt-2"
          />
        )}
      </>
    );
  };

  const renderLoadingSkeleton = () => (
    <div
      className="flex flex-1 flex-col overflow-hidden bg-background"
      role="status"
      aria-label={t('query.result.loading', '加载中...')}
    >
      {/* 表头骨架 */}
      <div className="flex gap-px border-b border-border bg-muted/40 px-3 py-2.5">
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className="h-3.5 flex-1" />
        ))}
      </div>
      {/* 行骨架 */}
      <div className="flex-1 space-y-2.5 p-3">
        {Array.from({ length: 14 }).map((_, r) => (
          <div key={r} className="flex gap-4">
            {Array.from({ length: 6 }).map((_, c) => (
              <Skeleton key={c} className="h-4 flex-1" />
            ))}
          </div>
        ))}
      </div>
    </div>
  );

  const renderErrorPanel = (targetError: Error) => {
    const localizedError = localizeSqlError(targetError, {
      language: i18n?.language,
      t,
    });
    const suggestion = parseDuckDbErrorSuggestion(targetError.message);
    const rawFullwidthDetails = (targetError as ApiError | undefined)?.details
      ?.fullwidth_punctuation;
    const firstBackendPunct =
      Array.isArray(rawFullwidthDetails) &&
      rawFullwidthDetails.length > 0 &&
      typeof rawFullwidthDetails[0] === 'object' &&
      rawFullwidthDetails[0] !== null
        ? (rawFullwidthDetails[0] as {
            char?: unknown;
            suggested?: unknown;
            line?: unknown;
            column?: unknown;
          })
        : null;
    const fallbackPunct =
      !firstBackendPunct && effectiveSQL
        ? findChinesePunctuationIssues(effectiveSQL)[0]
        : undefined;
    const punctuationHint =
      firstBackendPunct &&
      typeof firstBackendPunct.char === 'string' &&
      typeof firstBackendPunct.suggested === 'string' &&
      typeof firstBackendPunct.line === 'number' &&
      typeof firstBackendPunct.column === 'number'
        ? {
            char: firstBackendPunct.char,
            suggested: firstBackendPunct.suggested,
            line: firstBackendPunct.line,
            column: firstBackendPunct.column,
          }
        : fallbackPunct
          ? {
              char: fallbackPunct.char,
              suggested: fallbackPunct.suggested,
              line: fallbackPunct.line,
              column: fallbackPunct.column,
            }
          : null;

    const runAiFix = async () => {
      setAiFixing(true);
      try {
        const r = await runAgent<RepairResult>({
          mode: 'repair_sql',
          input: { sql: effectiveSQL || '', error: targetError.message },
          context: {
            // SQL 里引用的表(联邦表用限定名)+ 外部库，让 agent 看到真实列名
            tables: parseSQLTableReferences(effectiveSQL || '').map((ref) => ref.fullName),
            attach_databases: (effectiveAttachDatabases || []).map((d) => ({
              alias: d.alias,
              connection_id: d.connectionId,
            })),
            locale: i18n.language?.startsWith('zh') ? 'zh' : 'en',
          },
        });
        setAiFix(r.result);
      } catch (e) {
        showErrorToast(t, e as Error, t('query.result.aiFixFailed', 'AI 修复失败'));
      } finally {
        setAiFixing(false);
      }
    };
    return (
      <div className="flex h-full items-center justify-center bg-background">
        <div className="flex max-w-lg flex-col items-center gap-3 px-4 text-center text-destructive">
          <AlertCircle className="h-10 w-10" />
          <div className="flex flex-wrap items-center justify-center gap-2">
            <span className="font-medium">{t('query.result.error', '查询失败')}</span>
            {localizedError.category && (
              <span
                data-testid="sql-error-category"
                className="rounded border border-error/30 bg-error/10 px-1.5 py-0.5 text-xs font-medium text-error"
              >
                {localizedError.category}
              </span>
            )}
          </div>
          <span
            data-testid="localized-sql-error"
            className="text-sm font-medium text-foreground"
          >
            {localizedError.summary}
          </span>
          {localizedError.hint && (
            <span data-testid="sql-error-hint" className="text-xs text-muted-foreground">
              {localizedError.hint}
            </span>
          )}
          {punctuationHint && (
            <span className="text-sm text-warning" data-testid="fullwidth-punctuation-hint">
              {t('query.sql.fullwidthPunctuationErrorHint', {
                char: punctuationHint.char,
                suggested: punctuationHint.suggested,
                line: punctuationHint.line,
                column: punctuationHint.column,
                defaultValue:
                  '检测到疑似误用的中文/全角符号「{{char}}」（第 {{line}} 行第 {{column}} 列），建议替换为英文符号「{{suggested}}」',
              })}
            </span>
          )}
          {suggestion && (
            <span className="text-sm text-warning">
              {t('query.result.didYouMean', '你是不是想找：{{names}}？', {
                names: suggestion.candidates.map((c) => `"${c}"`).join(', '),
              })}
            </span>
          )}
          {localizedError.matched && localizedError.rawMessage !== localizedError.summary && (
            <details className="w-full max-w-md text-left">
              <summary className="cursor-pointer select-none text-center text-xs text-muted-foreground hover:text-foreground">
                {t('query.result.rawErrorDetails', '查看原始报错详情')}
              </summary>
              <pre
                data-testid="raw-sql-error"
                className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-muted/40 p-2 font-mono text-xs text-muted-foreground"
              >
                {localizedError.rawMessage}
              </pre>
            </details>
          )}
          {aiEnabled && effectiveSQL && effectiveSource?.type !== 'quack' && (
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button variant="outline" size="sm" disabled={aiFixing} onClick={runAiFix}>
                {aiFixing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Sparkles className="h-4 w-4" />
                )}
                <span className="ml-1">{t('query.result.aiExplainFix', 'AI 解释并修复')}</span>
              </Button>
              <Button
                variant="subtle"
                size="sm"
                onClick={() => {
                  const escalatePrompt = t(
                    'query.ai.resultEscalatePrompt',
                    '以下 SQL 执行失败，请帮我排查原因并给出修复方案：\n```sql\n{{sql}}\n```\n错误信息：{{error}}',
                    {
                      sql: effectiveSQL.trim(),
                      error: targetError.message,
                    },
                  );
                  agentChatBus.openChatWithPrompt({
                    prompt: escalatePrompt,
                    autoSend: true,
                  });
                }}
              >
                <MessageSquare className="h-4 w-4" />
                <span className="ml-1">
                  {t('query.ai.resultEscalateToChat', '转入右侧 AI 深入排查')}
                </span>
              </Button>
            </div>
          )}
          {aiFix && effectiveSource?.type !== 'quack' && (
            <div className="mt-1 w-full rounded-lg border border-border p-3 text-left text-foreground">
              <p className="mb-2 whitespace-pre-wrap text-sm text-muted-foreground">
                {aiFix.explanation}
              </p>
              {aiFix.fixed_sql && aiFix.safe && (
                <div className="space-y-2">
                  <SQLHighlight sql={aiFix.fixed_sql} minHeight="48px" maxHeight="200px" scrollable />
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setRepairPreviewOpen(true)}
                    >
                      <GitCompareArrows className="mr-1.5 h-3.5 w-3.5" />
                      {t('query.ai.resultPreviewFix', '预览 Diff 并应用')}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
          {repairPreviewOpen && aiFix?.fixed_sql && aiFix.safe && (
            <SQLChangePreviewDialog
              beforeSql={effectiveSQL || ''}
              afterSql={aiFix.fixed_sql}
              targetLabel={t('query.tabs.sql', 'SQL')}
              stale={false}
              targetClosed={false}
              onCancel={() => setRepairPreviewOpen(false)}
              onApply={() => {
                const fixedSql = aiFix.fixed_sql;
                if (fixedSql) {
                  agentChatBus.insertSql(fixedSql);
                  if (onDrilldown) {
                    onDrilldown(fixedSql, effectiveSource);
                  }
                }
                setRepairPreviewOpen(false);
              }}
            />
          )}
        </div>
      </div>
    );
  };

  if (useListLayout) {
    // 保存到 DuckDB 用基础 SQL(无系统预览 LIMIT):生成式面板(JOIN/SET/Pivot)的 query.sql
    // 烤入了预览 LIMIT,"全量"落表会只存预览行数;与服务端导出同一口径(复审 P1)
    const activeSaveSql = saveSql;
    const activeSource = saveSource;
    const detailTabs: Array<{ key: 'result' | 'log' | 'overview'; label: string }> = [
      { key: 'result', label: t('query.result.records.tabResult', '结果') },
      { key: 'log', label: t('query.result.records.tabLog', '日志') },
      { key: 'overview', label: t('query.result.records.tabOverview', '概览') },
    ];
    const showGridPanes =
      activeDetailTab === 'result' &&
      resultView === 'table' &&
      Boolean(activeTab) &&
      !activeTab?.result.error;

    return (
      <div
        ref={listLayoutRef}
        className={`flex h-full min-h-0 ${isFullscreen ? 'fixed inset-0 z-50 bg-background' : ''} ${className}`}
      >
        <ExecutionRecordsList
          records={resultTabs}
          activeRecordId={activeResultTabId}
          activeExecution={activeExecution}
          collapsed={recordsCollapsed}
          width={recordsWidth}
          onToggleCollapse={() => setRecordsCollapsed((prev) => !prev)}
          onSelectRecord={onSelectResultTab}
          onCloseRecord={onCloseResultTab}
          onCloseOtherRecords={onCloseOtherResultTabs}
          onTogglePinRecord={onTogglePinResultTab}
          onRenameRecord={onRenameResultTab}
          onRefreshRecord={onRefreshTab}
          onClearUnpinned={onClearUnpinnedResultTabs}
        />

        {!recordsCollapsed && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('query.result.records.resizeWidth', '调整运行记录宽度')}
            aria-valuenow={recordsWidth}
            aria-valuemin={MIN_RECORDS_WIDTH}
            aria-valuemax={MAX_RECORDS_WIDTH}
            tabIndex={0}
            data-testid="execution-records-resize-handle"
            onMouseDown={handleStartRecordsResize}
            onDoubleClick={handleResetRecordsWidth}
            onKeyDown={handleRecordsResizeKeyDown}
            className="w-1 shrink-0 cursor-col-resize bg-border transition-colors hover:bg-primary focus-visible:bg-primary focus-visible:outline-hidden"
          />
        )}

        <div className="flex min-w-0 flex-1 flex-col min-h-0">
          <div className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/30 px-2">
            <div role="tablist" className="flex h-10 items-stretch gap-1">
              {detailTabs.map((tab) => {
                const selected = activeDetailTab === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setActiveDetailTab(tab.key)}
                    className={cn(
                      'relative flex items-center border-b-2 px-3 text-xs transition-colors focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring',
                      selected
                        ? 'border-primary font-medium text-primary'
                        : 'border-transparent text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
            {showToolbar && activeDetailTab === 'result' && (
              <div className="flex shrink-0 items-center">
                <ResultToolbar
                  {...toolbarProps}
                  resultView={resultView}
                  onResultViewChange={setResultView}
                  disabled={!activeTab || Boolean(activeTab.result.error)}
                />
              </div>
            )}
          </div>

          <PushdownStatus report={activeTab?.result.pushdown} />
          {selfHealErrorMessage && onSelfHealRerun && effectiveSource?.type !== 'quack' && (
            <EngineCompatSelfHealBanner
              errorMessage={selfHealErrorMessage}
              onRerun={onSelfHealRerun}
              className="mx-3 mt-2"
            />
          )}

          <div className="relative min-h-0 flex-1">
            <div className={showGridPanes ? 'h-full' : 'hidden'}>
              {resultTabs
                .filter((tab) => !tab.result.error)
                .map((tab) => (
                  <ResultTabGridPane
                    key={tab.id}
                    tab={tab}
                    isActive={tab.id === activeResultTabId}
                    registerGridApi={registerGridApi}
                    onStatsChange={setDataGridStats}
                    onColumnVisibilityChange={handleColumnVisibilityChange}
                    emptyMessage={emptyMessage}
                  />
                ))}
            </div>

            {activeDetailTab === 'result' && (
              <>
                {!activeTab && activeExecution ? (
                  renderLoadingSkeleton()
                ) : activeTab?.result.error ? (
                  renderErrorPanel(activeTab.result.error)
                ) : resultView !== 'table' ? (
                  alternateView
                ) : null}
              </>
            )}
            {activeDetailTab === 'log' && (
              <ExecutionLogView record={activeTab} activeExecution={activeExecution} />
            )}
            {activeDetailTab === 'overview' && (
              <ExecutionOverviewView record={activeTab} activeExecution={activeExecution} />
            )}
          </div>
        </div>

        {activeSaveSql && (
          <AsyncTaskDialog
            quackServiceId={activeSource?.type === 'quack' ? activeSource.connectionId : undefined}
            dorisNative={activeSource?.dorisNative}
            open={importDialogOpen}
            onOpenChange={setImportDialogOpen}
            sql={activeSaveSql}
            queryOrigin="result"
            attachDatabases={activeSource?.attachDatabases}
            datasource={activeSource?.connectionId && activeSource.databaseType ? {
              id: activeSource.connectionId, type: activeSource.databaseType, name: activeSource.connectionName,
            } : undefined}
          />
        )}
      </div>
    );
  }

  const showInitialLoading = loading && !data;

  if (showInitialLoading) {
    return (
      <div className={`flex flex-col h-full ${className}`}>
        {renderHeaderBar(
          showToolbar ? <ResultToolbar {...toolbarProps} stats={emptyStats} disabled /> : null
        )}
        {renderLoadingSkeleton()}
      </div>
    );
  }

  if (error) {
    return (
      <div className={`flex flex-col h-full ${className}`}>
        {renderHeaderBar(
          showToolbar ? <ResultToolbar {...toolbarProps} stats={emptyStats} disabled /> : null
        )}
        <div className="flex-1 min-h-0">
          {renderErrorPanel(error)}
        </div>
      </div>
    );
  }

  if (!data || data.length === 0) {
    return (
      <div className={`flex flex-col h-full ${className}`}>
        {renderHeaderBar(
          showToolbar ? <ResultToolbar {...toolbarProps} stats={emptyStats} /> : null
        )}
        <div className="flex-1 flex items-center justify-center bg-background">
          <EmptyState
            icon={Database}
            title={emptyMessage || t('query.result.noData', '暂无数据')}
            description={t('query.result.noDataHint', '执行查询以查看结果')}
          />
        </div>
      </div>
    );
  }

  return (
    <div className={`flex flex-col h-full ${isFullscreen ? 'fixed inset-0 z-50 bg-background' : ''} ${className}`}>
      {renderHeaderBar(
        showToolbar ? (
          <ResultToolbar
            {...toolbarProps}
            resultView={resultView}
            onResultViewChange={setResultView}
          />
        ) : null
      )}
      <div className="relative flex-1 min-h-0">
        <div className={resultView === 'table' ? 'h-full' : 'hidden'}>
            {loading && data && data.length > 0 && (
              <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/60">
                <div className="flex flex-col items-center gap-2 text-muted-foreground">
                  <Loader2 className="h-8 w-8 animate-spin" />
                  <span className="text-sm">{t('query.result.refreshing', '刷新中...')}</span>
                </div>
              </div>
            )}
            <DataGridWrapper
              ref={dataGridRef}
              rowData={data}
              columns={gridColumnDefs}
              loading={false}
              noRowsOverlayText={t('query.result.noData', '暂无数据')}
              executionTime={actualExecTime}
              previewLimitApplied={previewLimitApplied}
              enableSelection
              enableFiltering
              enableSorting
              onStatsChange={setDataGridStats}
              onColumnVisibilityChange={handleColumnVisibilityChange}
            />
        </div>
        {resultView !== 'table' && alternateView}
      </div>

      {/* 保存到 DuckDB 用基础 SQL(无系统预览 LIMIT),与服务端导出同一口径(复审 P1) */}
      {saveSql && (
        <AsyncTaskDialog
          quackServiceId={saveSource?.type === 'quack' ? saveSource.connectionId : undefined}
          dorisNative={saveSource?.dorisNative}
          open={importDialogOpen}
          onOpenChange={setImportDialogOpen}
          sql={saveSql}
          queryOrigin="result"
          attachDatabases={saveSource?.attachDatabases}
          datasource={saveSource?.connectionId && saveSource.databaseType ? {
            id: saveSource.connectionId, type: saveSource.databaseType, name: saveSource.connectionName,
          } : undefined}
        />
      )}
    </div>
  );
};

export default ResultPanel;
