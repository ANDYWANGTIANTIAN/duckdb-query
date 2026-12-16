/**
 * SQL 查询面板组件
 * 整合 SQL 编辑器、工具栏和历史记录
 * 支持 DuckDB 表和外部数据库表
 * 支持联邦查询（自动检测 SQL 中的外部表引用）
 */

import React, { useState, useCallback, useEffect, useMemo, useContext, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { QueryClientContext } from '@tanstack/react-query';
import { AlertTriangle } from 'lucide-react';
import {
  SQLEditor,
  type SQLEditorApi,
  type SQLEditorSelectionState,
  type SQLErrorDiagnostic,
  type SQLExecuteRequest,
} from './SQLEditor';
import { SQLToolbar } from './SQLToolbar';
import { useSQLEditor } from './hooks/useSQLEditor';
import { useDuckDBTables } from '@/hooks/useDuckDBTables';
import { useSchemaTables } from '@/hooks/useSchemaTables';
import { useAppConfig } from '@/hooks/useAppConfig';
import { useSqlColumnAutocomplete } from '@/hooks/useSqlColumnAutocomplete';
import { useFederatedQueryDetection } from '@/hooks/useFederatedQueryDetection';
import { useEnhancedAutocomplete } from '@/hooks/useEnhancedAutocomplete';
import { useGlobalHistory } from '@/Query/hooks/useGlobalHistory';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { UnrecognizedPrefixWarning } from '@/Query/components/UnrecognizedPrefixWarning';
import { AsyncTaskDialog } from '@/Query/AsyncTasks/AsyncTaskDialog';
import { SaveQueryDialog } from '@/Query/Bookmarks/SaveQueryDialog';
import { cn } from '@/lib/utils';
import type { ExecutionBatchInfo, TableSource } from '@/types/queryWorkspace';
import type { SelectedTable } from '@/types/SelectedTable';
import { getTableName, normalizeSelectedTable } from '@/utils/tableUtils';
import { invalidateAfterTableCreate } from '@/utils/cacheInvalidation';
import {
  getSourceFromSelectedTable,
  parseSQLTableReferences,
  buildAttachDatabasesFromParsedRefs,
  extractSQLQueryAliases,
  extractSqlAttachedAliases,
  extractAttachDatabases,
  mergeAttachDatabases,
} from '@/utils/sqlUtils';
import { tokenizeSQL } from '@/utils/sqlTokenizer';
import { formatSQLDataGrip } from '@/utils/sqlFormatter';
import { splitExecutableStatements, splitSqlStatementsWithOffsets } from './sqlStatementAtCursor';
import { useAiStatus } from '@/hooks/useAiStatus';
import { ChatToggleButton } from './ai/AiChatDrawer';
import { agentChatBus, useAgentChatBus } from './ai/agentChatBus';
import { registerWorkbenchCommand } from '@/Query/workbenchCommands';
import { FederationChip } from '@/Query/components/FederationChip';
import type { ApiError } from '@/api';
import { localizeSqlError, type LocalizeSqlErrorOptions } from '@/utils/sqlErrorLocalizer';

const EMPTY_SELECTION: SQLEditorSelectionState = {
  hasSelection: false,
  selectedSql: '',
  startLineNumber: 1,
  startColumn: 1,
  endLineNumber: 1,
  endColumn: 1,
};

function isCreateSqlStatement(sql: string): boolean {
  const stripped = sql
    .replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, '')
    .trim();
  return /^CREATE\b/i.test(stripped);
}

function isAbortOrCancelError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as { name?: string; code?: string; message?: string };
  if (err.name === 'AbortError' || err.name === 'CanceledError') {
    return true;
  }
  if (err.code === 'ERR_CANCELED' || err.code === 'ABORTED' || err.code === 'CANCELLED') {
    return true;
  }
  const msg = (err.message || '').toLowerCase();
  return msg.includes('abort') || msg.includes('cancel');
}

function diagnosticFromApiError(
  error: unknown,
  localizeOptions?: LocalizeSqlErrorOptions
): SQLErrorDiagnostic | null {
  const location = (error as ApiError | undefined)?.details?.sql_location;
  if (!location || typeof location !== 'object') return null;
  const raw = location as Record<string, unknown>;
  if (typeof raw.line !== 'number' || typeof raw.column !== 'number') return null;
  const localized = localizeSqlError(error as ApiError | Error, localizeOptions);
  const message =
    localized.matched && localized.summary && localized.summary !== localized.rawMessage
      ? `${localized.summary}\n${localized.rawMessage}`
      : error instanceof Error
        ? error.message
        : 'SQL error';
  return {
    line: raw.line,
    column: raw.column,
    endColumn: typeof raw.end_column === 'number' ? raw.end_column : undefined,
    message,
  };
}

export interface SqlTabImperativeHandler {
  setSql: (sql: string) => void;
  getSql: () => string;
}

export interface SQLQueryPanelProps {
  executionSource?: TableSource;
  /** Report each kept-alive editor draft for the AI change preview. */
  onSqlChange?: (sql: string) => void;
  /** Register per-tab imperative SQL getter/setter regardless of active state (for AI tab editing). */
  onRegisterTabHandler?: (handler: SqlTabImperativeHandler | null) => void;
  /** 初始 SQL */
  initialSQL?: string;
  /** 选中的表名（用于自动生成 SQL）- 旧接口，保留兼容 */
  selectedTable?: string | null;
  /** 选中的表（支持 SelectedTable[] 或 string[]） */
  selectedTables?: SelectedTable[];
  /** 执行回调（统一执行入口） */
  onExecute?: (
    sql: string,
    source?: TableSource,
    options?: { baseSql?: string; propagateError?: boolean; batch?: ExecutionBatchInfo }
  ) => Promise<void>;
  /** 执行成功回调（旧接口，保留兼容） */
  onExecuteSuccess?: (data: any, sql: string) => void;
  /** 执行失败回调 */
  onExecuteError?: (error: Error, sql: string) => void;
  /** 取消当前同步查询 */
  onCancel?: () => void;
  /** 是否正在向后端提交取消 */
  isCancelling?: boolean;
  /** 自定义类名 */
  className?: string;
  /** 编辑器最小高度 */
  editorMinHeight?: string;
  /** 编辑器最大高度 */
  editorMaxHeight?: string;
  /** 预览 SQL（来自异步任务等，仅预填不自动执行） */
  previewSQL?: string;
  /** 预填序号：同一串 SQL 重复加载（如重复下钻同一桶）时靠它强制触发回填 */
  previewNonce?: number;
  /** 打开设置·AI 标签页(未配置引导用) */
  onOpenAiSettings?: () => void;
  /**
   * 是否为当前可见的 SQL 标签。多个 SQL 标签同时挂载（KeepAlive）时，只有激活的那个
   * 响应左侧选表、全局快捷键、命令面板与 AI「插入编辑器」，避免多实例互相抢写。
   */
  isActive?: boolean;
  /** 编辑器铺满面板（工作台布局，无内边距与边框） */
  editorFill?: boolean;
}

/**
 * SQL 查询面板组件
 */
export const SQLQueryPanel: React.FC<SQLQueryPanelProps> = ({
  executionSource,
  initialSQL = '',
  onSqlChange,
  onRegisterTabHandler,
  selectedTables = [],
  onExecute,
  onExecuteSuccess,
  onExecuteError,
  onCancel,
  isCancelling = false,
  className,
  editorMinHeight = '200px',
  editorMaxHeight = '400px',
  previewSQL,
  previewNonce,
  onOpenAiSettings,
  isActive = true,
  editorFill = false,
}) => {
  const { t, i18n } = useTranslation('common');
  const queryClient = useContext(QueryClientContext);
  const [isExecuting, setIsExecuting] = useState(false);
  const [dismissedWarning, setDismissedWarning] = useState(false);
  const [asyncDialogOpen, setAsyncDialogOpen] = useState(false);
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [systemLimitedSql, setSystemLimitedSql] = useState<{
    displaySql: string;
    baseSql: string;
  } | null>(null);
  const [sqlDiagnostic, setSqlDiagnostic] = useState<SQLErrorDiagnostic | null>(null);
  const [selectionState, setSelectionState] = useState<SQLEditorSelectionState>(EMPTY_SELECTION);
  const [batchProgress, setBatchProgress] = useState<{ current: number; total: number } | null>(null);
  const sqlRevisionRef = React.useRef(0);
  const editorApiRef = React.useRef<SQLEditorApi | null>(null);
  const latestExecutionRef = React.useRef(0);
  const serialCancelledRef = useRef(false);
  const invalidateSqlDiagnostic = useCallback(() => {
    sqlRevisionRef.current += 1;
    setSqlDiagnostic(null);
  }, []);

  const isQuack = executionSource?.type === 'quack';

  // Global History
  const { addToHistory } = useGlobalHistory();

  // 获取 DuckDB 表列表用于自动补全
  const { tables: duckdbTables } = useDuckDBTables();

  // 增强的自动补全 - 合并 DuckDB 表和外部数据库表
  const { tableNames: enhancedTableNames } = useEnhancedAutocomplete();

  // 获取应用配置（包含 max_query_rows）
  const { maxQueryRows } = useAppConfig();

  // SQL 编辑器状态
  const {
    sql,
    setSQL,
    execute,
    isExecuting: internalExecuting,
    executionTime,
    formatSQL,
  } = useSQLEditor({
    initialSQL,
    onSuccess: onExecuteSuccess,
    onError: onExecuteError,
  });

  // ===== AI:统一对话(解释/优化/问数据 收敛到对话,三态门控) =====
  const chatStatus = useAiStatus('data_qa');
  const openAiSettings = onOpenAiSettings ?? (() => {});
  const { open: chatOpen } = useAgentChatBus();

  // 联邦查询检测 - 自动分析 SQL 中的外部表引用
  const {
    attachDatabases,
    unrecognizedPrefixes,
    requiresFederatedQuery,
    tableSource: detectedTableSource,
    availableConnections,
    manualDatabases,
  } = useFederatedQueryDetection({
    sql,
    selectedTables,
    debounceMs: 300,
    enabled: !isQuack,
  });

  // 规范化选中的表并分析来源（提前计算，供后续使用）
  const tableSourceInfo = useMemo(() => {
    const normalizedTables = selectedTables.map(t => normalizeSelectedTable(t));
    const externalTables = normalizedTables.filter(t => t.source === 'external');
    const duckdbSelectedTables = normalizedTables.filter(t => t.source !== 'external');

    // 使用联邦查询检测的结果来判断是否混合数据源
    // 如果检测到需要联邦查询，则不再视为"混合数据源错误"
    const hasMixedSources = !requiresFederatedQuery &&
      externalTables.length > 0 && duckdbSelectedTables.length > 0;

    const connectionIds = new Set(
      externalTables.map(t => t.connection?.id).filter(Boolean)
    );
    const isSameConnection = connectionIds.size <= 1;

    // 优先使用检测到的 tableSource
    let currentSource: TableSource | undefined = detectedTableSource;
    if (!currentSource || currentSource.type === 'duckdb') {
      if (externalTables.length > 0) {
        const ext = externalTables[0];
        currentSource = getSourceFromSelectedTable(ext);
      }
    }

    return {
      normalizedTables,
      externalTables,
      duckdbTables: duckdbSelectedTables,
      hasMixedSources,
      isSameConnection,
      currentSource,
      isExternal: externalTables.length > 0 && duckdbSelectedTables.length === 0,
    };
  }, [selectedTables, requiresFederatedQuery, detectedTableSource]);

  // 获取外部数据库连接的所有表（用于自动补全）
  const externalConnectionId = tableSourceInfo.isExternal
    ? tableSourceInfo.currentSource?.connectionId
    : undefined;
  const externalSchema = tableSourceInfo.isExternal
    ? tableSourceInfo.currentSource?.schema || ''
    : '';

  const { tables: externalSchemaTables } = useSchemaTables(
    externalConnectionId || '',
    externalSchema,
    tableSourceInfo.isExternal && !!externalConnectionId
  );

  // 根据数据源类型决定自动补全的表名列表
  // 使用增强的自动补全，支持 DuckDB 表和外部数据库表
  // 外部表会显示完整限定名（如 mysql_prod.users）
  const autocompleteTables = useMemo(() => {
    // 如果是联邦查询模式，使用增强的表名列表（包含外部表的完整限定名）
    if (requiresFederatedQuery || attachDatabases.length > 0) {
      return enhancedTableNames;
    }

    if (tableSourceInfo.isExternal) {
      // 外部数据源：提示该连接下的所有表
      if (externalSchemaTables.length > 0) {
        return externalSchemaTables.map(t => t.name);
      }
      // 如果还没加载完成，先显示选中的表
      return tableSourceInfo.externalTables.map(t => t.name);
    }

    // DuckDB：提示所有 DuckDB 表
    return duckdbTables.map(t => t.name);
  }, [
    tableSourceInfo.isExternal,
    tableSourceInfo.externalTables,
    duckdbTables,
    externalSchemaTables,
    requiresFederatedQuery,
    attachDatabases.length,
    enhancedTableNames,
  ]);

  // 按左侧选中表 + SQL 中 FROM/JOIN 解析出的表拉取列，供 CodeMirror schema 与列前缀补全
  const duckdbTableNameList = useMemo(
    () => duckdbTables.map((t) => t.name),
    [duckdbTables]
  );
  const {
    columnMap: autocompleteColumns,
    columnDetails: autocompleteColumnDetails = {},
    flatColumnNames,
  } = useSqlColumnAutocomplete({
    sql,
    selectedTables,
    duckdbTableNames: duckdbTableNameList,
  });

  const completionDefaultTable = useMemo(() => {
    if (selectedTables.length > 0) {
      return getTableName(selectedTables[0]);
    }
    const refs = parseSQLTableReferences(sql);
    return refs[0]?.tableName;
  }, [sql, selectedTables]);

  // 处理预览 SQL（仅预填不自动执行）；previewNonce 保证同串重复加载也能回填
  useEffect(() => {
    if (previewSQL) {
      setSystemLimitedSql(null);
      if (previewSQL !== sql) {
        invalidateSqlDiagnostic();
        setSQL(previewSQL);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewSQL, previewNonce, setSQL, invalidateSqlDiagnostic]);

  // 页面预览只在最外层没有 LIMIT 时追加系统默认值；用户 LIMIT 永不改写。
  const applyDisplayLimit = useCallback((sqlStr: string): {
    displaySql: string;
    baseSql: string;
    systemLimitApplied: boolean;
  } => {
    const baseSql = sqlStr.trim();
    if (systemLimitedSql?.displaySql === baseSql) {
      return { ...systemLimitedSql, systemLimitApplied: true };
    }

    const tokens = tokenizeSQL(baseSql);
    const firstToken = tokens[0];
    const firstKeyword = firstToken?.type === 'keyword'
      ? firstToken.value.toUpperCase()
      : '';

    let depth = 0;
    let hasTopLevelLimit = false;
    let hasMultipleStatements = false;
    let withStatementType: string | undefined;
    tokens.forEach((token, index) => {
      if (token.type === 'lparen') {
        depth += 1;
      } else if (token.type === 'rparen') {
        depth = Math.max(0, depth - 1);
      } else if (depth === 0 && token.type === 'keyword') {
        const keyword = token.value.toUpperCase();
        if (
          firstKeyword === 'WITH' &&
          index > 0 &&
          !withStatementType &&
          ['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(keyword)
        ) {
          withStatementType = keyword;
        }
        if (keyword === 'LIMIT' || keyword === 'FETCH') {
          hasTopLevelLimit = true;
        }
      } else if (
        depth === 0 &&
        token.type === 'semicolon' &&
        index !== tokens.length - 1
      ) {
        hasMultipleStatements = true;
      }
    });

    const isSelectQuery = firstKeyword === 'SELECT' ||
      (firstKeyword === 'WITH' && withStatementType === 'SELECT');
    if (!isSelectQuery) {
      return { displaySql: baseSql, baseSql, systemLimitApplied: false };
    }

    if (hasTopLevelLimit || hasMultipleStatements || tokens.length === 0) {
      return { displaySql: baseSql, baseSql, systemLimitApplied: false };
    }

    const lastToken = tokens[tokens.length - 1];
    const insertAt = lastToken.type === 'semicolon'
      ? lastToken.position
      : lastToken.position + lastToken.raw.length;
    const displaySql = `${baseSql.slice(0, insertAt).trimEnd()} LIMIT ${maxQueryRows}${baseSql.slice(insertAt)}`;
    return { displaySql, baseSql, systemLimitApplied: true };
  }, [maxQueryRows, systemLimitedSql]);

  const handleSQLChange = useCallback((nextSql: string) => {
    invalidateSqlDiagnostic();
    if (systemLimitedSql) {
      const tokens = tokenizeSQL(nextSql);
      let depth = 0;
      let limitIndex = -1;

      tokens.forEach((token, index) => {
        if (token.type === 'lparen') {
          depth += 1;
        } else if (token.type === 'rparen') {
          depth = Math.max(0, depth - 1);
        } else if (
          depth === 0 &&
          token.type === 'keyword' &&
          token.value.toUpperCase() === 'LIMIT'
        ) {
          limitIndex = index;
        }
      });

      const limitToken = tokens[limitIndex];
      const valueToken = tokens[limitIndex + 1];
      const hasUnchangedSystemLimit =
        limitToken?.type === 'keyword' &&
        valueToken?.type === 'number' &&
        valueToken.raw === String(maxQueryRows) &&
        tokens.slice(limitIndex + 2).every((token) => token.type === 'semicolon');

      if (hasUnchangedSystemLimit) {
        const baseSql = `${nextSql.slice(0, limitToken.position).trimEnd()}${
          nextSql.slice(valueToken.position + valueToken.raw.length)
        }`.trim();
        setSystemLimitedSql({ displaySql: nextSql.trim(), baseSql });
      } else {
        setSystemLimitedSql(null);
      }
    }
    setSQL(nextSql);
  }, [invalidateSqlDiagnostic, maxQueryRows, setSQL, systemLimitedSql]);

  const latestSqlRef = useRef(sql);
  latestSqlRef.current = sql;
  const handleSQLChangeRef = useRef(handleSQLChange);
  handleSQLChangeRef.current = handleSQLChange;

  useEffect(() => {
    if (!onRegisterTabHandler) return undefined;
    const handler: SqlTabImperativeHandler = {
      setSql: (nextSql: string) => {
        handleSQLChangeRef.current(nextSql);
      },
      getSql: () => latestSqlRef.current,
    };
    onRegisterTabHandler(handler);
    return () => {
      onRegisterTabHandler(null);
    };
  }, [onRegisterTabHandler]);

  // 全局对话抽屉的「插入编辑器」经总线回填到本编辑器;编辑器内容与选区同步给
  // 抽屉的「解释/优化当前 SQL」与局部选区替换
  useEffect(() => {
    if (!isActive) return undefined;
    return agentChatBus.registerInserter(handleSQLChange);
  }, [handleSQLChange, isActive]);
  useEffect(() => {
    if (!isActive) return undefined;
    return agentChatBus.registerSelectionReplacer((replacementSql, range) => {
      const api = editorApiRef.current;
      if (!api?.replaceRange) return false;
      invalidateSqlDiagnostic();
      setSystemLimitedSql(null);
      return api.replaceRange(
        {
          startLineNumber: range.start_line,
          startColumn: range.start_column,
          endLineNumber: range.end_line,
          endColumn: range.end_column,
        },
        replacementSql,
      );
    });
  }, [invalidateSqlDiagnostic, isActive]);
  useEffect(() => {
    if (isActive) agentChatBus.setSql('sql', sql);
  }, [sql, isActive]);
  useEffect(() => {
    if (!isActive) return;
    agentChatBus.setSelection(
      'sql',
      selectionState.hasSelection
        ? {
            sql: selectionState.selectedSql,
            start_line: selectionState.startLineNumber,
            start_column: selectionState.startColumn,
            end_line: selectionState.endLineNumber,
            end_column: selectionState.endColumn,
          }
        : null,
    );
  }, [selectionState, isActive]);
  useEffect(() => { onSqlChange?.(sql); }, [sql, onSqlChange]);

  const businessSql = systemLimitedSql?.displaySql === sql.trim()
    ? systemLimitedSql.baseSql
    : sql;

  const handleFormat = useCallback(() => {
    if (systemLimitedSql?.displaySql === sql.trim()) {
      const formattedBaseSql = formatSQLDataGrip(systemLimitedSql.baseSql);
      const { displaySql, baseSql } = applyDisplayLimit(formattedBaseSql);
      setSystemLimitedSql({ displaySql, baseSql });
      invalidateSqlDiagnostic();
      setSQL(displaySql);
      return;
    }
    setSystemLimitedSql(null);
    invalidateSqlDiagnostic();
    formatSQL();
  }, [
    applyDisplayLimit,
    formatSQL,
    invalidateSqlDiagnostic,
    setSQL,
    sql,
    systemLimitedSql,
  ]);

  // 计算查询类型
  const queryType = useMemo(() => {
    if (requiresFederatedQuery && attachDatabases.length > 0) {
      return 'federated' as const;
    }
    if (tableSourceInfo.isExternal) {
      return 'external' as const;
    }
    return 'duckdb' as const;
  }, [requiresFederatedQuery, attachDatabases.length, tableSourceInfo.isExternal]);

  const statementCount = useMemo(
    () => splitSqlStatementsWithOffsets(sql).length,
    [sql]
  );

  // 执行 SQL - 支持划选部分运行、单语句与分号分隔的多语句串行执行
  const executeSQL = useCallback(async (override?: SQLExecuteRequest) => {
    const rawTargetSql = override
      ? override.sql
      : selectionState.hasSelection
        ? selectionState.selectedSql
        : sql;
    if (!rawTargetSql.trim()) return;

    const isPartial = override
      ? Boolean(override.isPartial && override.sql.trim())
      : selectionState.hasSelection;
    const baseStartLine = override
      ? override.startLineNumber
      : selectionState.hasSelection
        ? selectionState.startLineNumber
        : 1;
    const baseStartColumn = override
      ? override.startColumn
      : selectionState.hasSelection
        ? selectionState.startColumn
        : 1;

    const statements = splitExecutableStatements(
      rawTargetSql,
      baseStartLine,
      baseStartColumn
    );
    if (statements.length === 0) return;

    const resolveStatementContext = (stmtSql: string) => {
      const localAliases = extractSqlAttachedAliases(stmtSql);
      const detected = isQuack
        ? { attachDatabases: [], unrecognizedPrefixes: [] }
        : buildAttachDatabasesFromParsedRefs(
            parseSQLTableReferences(stmtSql).filter(
              (ref) => !ref.prefix || !localAliases.has(ref.prefix.toLowerCase())
            ),
            availableConnections,
            extractSQLQueryAliases(stmtSql).filter(
              (alias) => !localAliases.has(alias.toLowerCase())
            )
          );
      const currentAttachments = mergeAttachDatabases(
        extractAttachDatabases(selectedTables),
        detected.attachDatabases,
        manualDatabases
      );
      return { detected, currentAttachments };
    };

    const buildExecuteSource = (
      currentAttachments: ReturnType<typeof mergeAttachDatabases>
    ): TableSource => {
      if (isQuack && executionSource) {
        return executionSource;
      }
      if (currentAttachments.requiresFederatedQuery) {
        return {
          type: 'federated',
          connectionId: currentAttachments.attachDatabases[0]?.connectionId,
          connectionName: currentAttachments.attachDatabases[0]?.alias,
          attachDatabases: currentAttachments.attachDatabases,
          ...(executionSource?.dorisNative !== undefined
            ? { dorisNative: executionSource.dorisNative }
            : {}),
        };
      }
      return { type: 'duckdb' };
    };

    const applyShiftedDiagnostic = (
      err: unknown,
      startLineNumber: number,
      startColumn: number,
      shouldShift: boolean
    ) => {
      const rawDiagnostic = diagnosticFromApiError(err, {
        language: i18n?.language,
        t,
      });
      if (rawDiagnostic && shouldShift) {
        const lineShift = Math.max(0, startLineNumber - 1);
        const colShift =
          rawDiagnostic.line === 1 ? Math.max(0, startColumn - 1) : 0;
        setSqlDiagnostic({
          ...rawDiagnostic,
          line: rawDiagnostic.line + lineShift,
          column: rawDiagnostic.column + colShift,
          endColumn:
            rawDiagnostic.endColumn !== undefined
              ? rawDiagnostic.endColumn + colShift
              : undefined,
        });
      } else {
        setSqlDiagnostic(rawDiagnostic);
      }
    };

    if (!onExecute) {
      execute({ isPreview: true });
      return;
    }

    // 单语句路径（保持整篇执行的 LIMIT 与 exact baseSql 语义）
    if (statements.length === 1) {
      const stmt = statements[0];
      const targetSql = !isPartial ? rawTargetSql : stmt.sql;
      const { detected, currentAttachments } = resolveStatementContext(targetSql);

      if (detected.unrecognizedPrefixes.length > 0 && !dismissedWarning) {
        return;
      }

      if (tableSourceInfo.hasMixedSources && !currentAttachments.requiresFederatedQuery) {
        onExecuteError?.(
          new Error('不能在同一查询中混合 DuckDB 表和外部数据库表，请先将外部表导入到 DuckDB'),
          targetSql
        );
        return;
      }

      setIsExecuting(true);
      const { displaySql, baseSql, systemLimitApplied } = applyDisplayLimit(targetSql);
      if (isPartial) {
        setSystemLimitedSql(null);
      } else if (systemLimitApplied) {
        setSystemLimitedSql({ displaySql, baseSql });
        if (displaySql !== sql.trim()) {
          invalidateSqlDiagnostic();
          setSQL(displaySql);
        }
      } else {
        setSystemLimitedSql(null);
      }

      const startTime = Date.now();
      const executionRevision = sqlRevisionRef.current;
      const executionId = ++latestExecutionRef.current;
      try {
        setSqlDiagnostic(null);
        const executeSource = buildExecuteSource(currentAttachments);
        await onExecute(displaySql, executeSource, { baseSql });
        addToHistory({
          type: 'sql',
          sql: displaySql,
          ...(isQuack ? { source: executionSource } : {}),
          executionTime: Date.now() - startTime,
        });
        if (isCreateSqlStatement(displaySql) && queryClient) {
          void invalidateAfterTableCreate(queryClient);
        }
        setDismissedWarning(false);
      } catch (err) {
        if (isQuack && isAbortOrCancelError(err)) return;
        if (
          executionRevision === sqlRevisionRef.current &&
          executionId === latestExecutionRef.current
        ) {
          applyShiftedDiagnostic(err, stmt.startLineNumber, stmt.startColumn, isPartial);
        }
        console.error('SQL execution failed:', err);
        addToHistory({
          type: 'sql',
          sql: displaySql,
          ...(isQuack ? { source: executionSource } : {}),
          error: (err as Error)?.message || String(err),
        });
        onExecuteError?.(err as Error, displaySql);
      } finally {
        setIsExecuting(false);
      }
      return;
    }

    // 多语句串行执行（分号分隔；逐条执行，遇错或取消立即停止）
    const batchId = crypto.randomUUID();
    serialCancelledRef.current = false;
    setSystemLimitedSql(null);
    setIsExecuting(true);
    setBatchProgress({ current: 1, total: statements.length });
    setSqlDiagnostic(null);
    const executionRevision = sqlRevisionRef.current;

    try {
      for (let i = 0; i < statements.length; i += 1) {
        if (serialCancelledRef.current) {
          break;
        }
        setBatchProgress({ current: i + 1, total: statements.length });
        const stmt = statements[i];
        const { detected, currentAttachments } = resolveStatementContext(stmt.sql);

        if (detected.unrecognizedPrefixes.length > 0 && !dismissedWarning) {
          break;
        }
        if (tableSourceInfo.hasMixedSources && !currentAttachments.requiresFederatedQuery) {
          onExecuteError?.(
            new Error('不能在同一查询中混合 DuckDB 表和外部数据库表，请先将外部表导入到 DuckDB'),
            stmt.sql
          );
          break;
        }

        const { displaySql, baseSql } = applyDisplayLimit(stmt.sql);
        const startTime = Date.now();
        const executionId = ++latestExecutionRef.current;
        try {
          const executeSource = buildExecuteSource(currentAttachments);
          await onExecute(displaySql, executeSource, {
            baseSql,
            propagateError: true,
            batch: {
              batchId,
              statementIndex: i + 1,
              statementTotal: statements.length,
            },
          });
          addToHistory({
            type: 'sql',
            sql: displaySql,
            ...(isQuack ? { source: executionSource } : {}),
            executionTime: Date.now() - startTime,
          });
          if (isCreateSqlStatement(displaySql) && queryClient) {
            void invalidateAfterTableCreate(queryClient);
          }
          setDismissedWarning(false);
        } catch (err) {
          if (serialCancelledRef.current || isAbortOrCancelError(err)) {
            break;
          }
          if (
            executionRevision === sqlRevisionRef.current &&
            executionId === latestExecutionRef.current
          ) {
            applyShiftedDiagnostic(err, stmt.startLineNumber, stmt.startColumn, true);
          }
          console.error('SQL serial execution stopped on error:', err);
          addToHistory({
            type: 'sql',
            sql: displaySql,
            ...(isQuack ? { source: executionSource } : {}),
            error: (err as Error)?.message || String(err),
          });
          onExecuteError?.(err as Error, displaySql);
          break;
        }
      }
    } finally {
      setBatchProgress(null);
      setIsExecuting(false);
    }
  }, [
    sql,
    selectionState,
    onExecute,
    execute,
    onExecuteError,
    tableSourceInfo,
    applyDisplayLimit,
    availableConnections,
    selectedTables,
    manualDatabases,
    dismissedWarning,
    addToHistory,
    invalidateSqlDiagnostic,
    setSQL,
    isQuack,
    executionSource,
    queryClient,
  ]);

  const handleExecute = useCallback(() => {
    void executeSQL();
  }, [executeSQL]);

  const handleExecuteAll = useCallback(() => {
    void executeSQL({
      sql,
      isPartial: false,
      startLineNumber: 1,
      startColumn: 1,
    });
  }, [executeSQL, sql]);

  const handleCancel = useCallback(() => {
    serialCancelledRef.current = true;
    onCancel?.();
  }, [onCancel]);

  const handleEditorExecute = useCallback(
    (request?: SQLExecuteRequest) => {
      void executeSQL(request);
    },
    [executeSQL]
  );

  // 处理忽略未识别前缀并执行
  const handleIgnoreAndExecute = useCallback(() => {
    setDismissedWarning(true);
    // 延迟执行，等待状态更新
    setTimeout(() => {
      handleExecute();
    }, 0);
  }, [handleExecute]);

  // 合并执行状态
  const executing = isExecuting || internalExecuting;

  // 处理异步执行按钮点击
  const handleAsyncExecute = useCallback(() => {
    if (!sql.trim()) return;
    setAsyncDialogOpen(true);
  }, [sql]);

  // 异步任务提交成功回调
  const handleAsyncTaskSuccess = useCallback((taskId: string) => {
    console.log('Async task submitted:', taskId);
    // 可以在这里添加额外的处理，比如切换到异步任务面板
  }, []);

  // 键盘快捷键：Ctrl+Shift+Enter 异步执行（只有激活标签监听）
  useEffect(() => {
    if (!isActive) return undefined;
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'Enter') {
        e.preventDefault();
        handleAsyncExecute();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [handleAsyncExecute, isActive]);

  // 命令面板 / 状态栏等外部入口经工作台命令注册表驱动当前 SQL 标签
  useEffect(() => {
    if (!isActive) return undefined;
    const offs = [
      registerWorkbenchCommand('run', () => void handleExecute()),
      registerWorkbenchCommand('runAsync', handleAsyncExecute),
      registerWorkbenchCommand('format', handleFormat),
      registerWorkbenchCommand('insertText', (text: string) => editorApiRef.current?.insertText(text)),
    ];
    return () => offs.forEach((off) => off());
  }, [isActive, handleExecute, handleAsyncExecute, handleFormat]);



  const toAgentSelection = useCallback((sel: SQLEditorSelectionState) => ({
    sql: sel.selectedSql,
    start_line: sel.startLineNumber,
    start_column: sel.startColumn,
    end_line: sel.endLineNumber,
    end_column: sel.endColumn,
  }), []);

  const handleAddSelectionToAiChat = useCallback((sel: SQLEditorSelectionState) => {
    if (!chatStatus.configured) {
      openAiSettings();
      return;
    }
    const agentSel = toAgentSelection(sel);
    agentChatBus.setSelection('sql', agentSel);
    agentChatBus.openChatWithPrompt({
      prompt: '',
      autoSend: false,
      selection: agentSel,
    });
  }, [chatStatus.configured, openAiSettings, toAgentSelection]);

  const handleAiExplainSelection = useCallback((sel: SQLEditorSelectionState) => {
    if (!chatStatus.configured) {
      openAiSettings();
      return;
    }
    const agentSel = toAgentSelection(sel);
    agentChatBus.setSelection('sql', agentSel);
    agentChatBus.openChatWithPrompt({
      prompt: `${t('query.ai.qaExplainLead', '请解释这段 SQL 在做什么（用中文，分点说明）：')}\n\`\`\`sql\n${sel.selectedSql.trim()}\n\`\`\``,
      autoSend: true,
      selection: agentSel,
    });
  }, [chatStatus.configured, openAiSettings, t, toAgentSelection]);

  const handleAiRewriteSelection = useCallback((sel: SQLEditorSelectionState) => {
    if (!chatStatus.configured) {
      openAiSettings();
      return;
    }
    const agentSel = toAgentSelection(sel);
    agentChatBus.setSelection('sql', agentSel);
    agentChatBus.openChatWithPrompt({
      prompt: `${t('query.ai.qaOptimizeLead', '请帮我优化这段 SQL，并说明优化点和原因：')}\n\`\`\`sql\n${sel.selectedSql.trim()}\n\`\`\``,
      autoSend: true,
      selection: agentSel,
    });
  }, [chatStatus.configured, openAiSettings, t, toAgentSelection]);

  return (
    <div className={cn('flex flex-col h-full', className)}>
      {/* 未识别前缀警告 */}
      {unrecognizedPrefixes.length > 0 && !dismissedWarning && (
        <div className="mx-3 mt-3">
          <UnrecognizedPrefixWarning
            prefixes={unrecognizedPrefixes}
            onConfigureConnection={(prefix) => {
              // TODO: 打开连接配置对话框
              console.log('Configure connection for prefix:', prefix);
            }}
            onIgnore={handleIgnoreAndExecute}
            onDismiss={() => setDismissedWarning(true)}
          />
        </div>
      )}

      {/* 混合数据源警告（非联邦查询模式） */}
      {tableSourceInfo.hasMixedSources && !requiresFederatedQuery && (
        <Alert variant="destructive" className="mx-3 mt-3">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>
            {t('query.sql.mixedSourceWarning', '不能在同一查询中混合 DuckDB 表和外部数据库表。请先将外部表导入到 DuckDB。')}
          </AlertDescription>
        </Alert>
      )}

      {/* 工具栏 */}
      <SQLToolbar
        onExecute={handleExecute}
        onExecuteAll={handleExecuteAll}
        onCancel={onCancel ? handleCancel : undefined}
        onAsyncExecute={handleAsyncExecute}
        onFormat={handleFormat}
        onSave={isQuack ? undefined : () => setSaveDialogOpen(true)}
        hasSelection={selectionState.hasSelection}
        statementCount={statementCount}
        batchProgress={batchProgress}
        isExecuting={executing}
        isCancelling={isCancelling}
        disableExecute={!sql.trim() || (tableSourceInfo.hasMixedSources && !requiresFederatedQuery)}
        executionTime={executionTime}
        extraContent={
          isQuack ? undefined : <FederationChip
            queryType={queryType}
            attachDatabases={attachDatabases}
            connections={availableConnections}
          />
        }
        aiSlot={
          !isQuack && chatStatus.enabled ? (
            <ChatToggleButton
              active={chatOpen}
              onClick={() =>
                chatStatus.configured ? agentChatBus.toggle() : openAiSettings()
              }
            />
          ) : undefined
        }
      />


      {/* 编辑器 */}
      <div className={cn('flex-1 min-h-0', !editorFill && 'p-3')}>
        <SQLEditor
          fill={editorFill}
          apiRef={editorApiRef}
          value={sql}
          onChange={handleSQLChange}
          onExecute={handleEditorExecute}
          onSelectionChange={setSelectionState}
          onFormat={handleFormat}
          aiEnabled={!isQuack && chatStatus.enabled}
          onAddSelectionToAiChat={handleAddSelectionToAiChat}
          onAiExplainSelection={handleAiExplainSelection}
          onAiRewriteSelection={handleAiRewriteSelection}
          placeholder={t('query.sql.placeholder')}
          minHeight={editorMinHeight}
          maxHeight={editorMaxHeight}
          tables={isQuack ? [] : autocompleteTables}
          columns={isQuack ? {} : autocompleteColumns}
          columnDetails={isQuack ? {} : autocompleteColumnDetails}
          columnNameHints={isQuack ? [] : flatColumnNames}
          defaultTable={completionDefaultTable}
          enableRemoteAutocomplete={!isQuack}
          diagnostic={sqlDiagnostic}
          autoFocus
        />
      </div>

      {/* 保存查询对话框 */}
      <SaveQueryDialog
        open={saveDialogOpen}
        onOpenChange={setSaveDialogOpen}
        sql={businessSql}
        type={queryType === 'external' && tableSourceInfo.currentSource ? tableSourceInfo.currentSource.databaseType : queryType}
      />

      {/* 异步任务对话框 */}
      <AsyncTaskDialog
        quackServiceId={isQuack ? executionSource.connectionId : undefined}
        dorisNative={executionSource?.dorisNative}
        open={asyncDialogOpen}
        onOpenChange={setAsyncDialogOpen}
        sql={businessSql}
        datasource={tableSourceInfo.isExternal && tableSourceInfo.currentSource ? {
          id: tableSourceInfo.currentSource.connectionId || '',
          type: tableSourceInfo.currentSource.databaseType || '',
          name: tableSourceInfo.currentSource.connectionName,
        } : undefined}
        attachDatabases={attachDatabases.map(db => {
          // 查找连接名称
          const connection = availableConnections.find(c => c.id === db.connectionId);
          return {
            alias: db.alias,
            connectionId: db.connectionId,
            connectionName: connection?.name,
          };
        })}
        onSuccess={handleAsyncTaskSuccess}
      />
    </div>
  );
};

export default SQLQueryPanel;
