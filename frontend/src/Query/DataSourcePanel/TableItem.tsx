import * as React from 'react';
import { forwardRef } from 'react';
import { useTranslation } from 'react-i18next';
import { QueryClientContext } from '@tanstack/react-query';
import { Check, Copy, Database, Table2, Plus, Code2, FileCode2, Loader2 } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { TableContextMenu, buildAgentReferencedTable } from './ContextMenu';
import type { SelectedTableObject } from '@/types/SelectedTable';
import { queueWorkbenchCommand } from '../workbenchCommands';
import { DUCKQUERY_TABLE_DRAG_MIME } from '../SQLQuery/ai/agentChatBus';
import { generateExternalTableReference } from '@/utils/sqlUtils';
import { buildFormattedTableSelectSQL, formatTableDDL } from '@/utils/sqlFormatter';
import { showErrorToast, showSuccessToast } from '@/utils/toastHelpers';
import { DEFAULT_MAX_QUERY_ROWS } from '@/constants/queryLimits';
import { APP_CONFIG_QUERY_KEY, type AppConfig } from '@/hooks/useAppConfig';
import {
  buildTableOverviewQueryKey,
  fetchTableOverviewQueryFn,
  TABLE_OVERVIEW_STALE_TIME_MS,
} from '@/hooks/useTableOverview';
import { getIndentClass } from './TreeNode';

/**
 * 获取表图标(外部表用数据库图标;类型信息由父级连接节点表达,不再逐表加徽标)
 */
const getTableIcon = (table: SelectedTableObject): React.ReactNode => {
  if (table.source === 'external' && table.connection?.type) {
    return <Database className="h-4 w-4 text-muted-foreground shrink-0" />;
  }
  return <Table2 className="h-4 w-4 text-muted-foreground shrink-0" />;
};

interface TableItemProps {
  table: SelectedTableObject;
  rowCount?: number;
  isSelected: boolean;
  isInspected?: boolean;
  selectionMode?: 'single' | 'multiple';
  onSelect: (table: SelectedTableObject) => void;
  onInspect?: (table: SelectedTableObject) => void;
  onPreview?: (table: SelectedTableObject) => void;
  onProfile?: (table: SelectedTableObject) => void;
  onDelete?: (tableName: string) => void;
  onImport?: (table: SelectedTableObject) => void;
  searchQuery?: string;
  disabled?: boolean;
  level?: number;
  /** 批量删除模式：显示删除勾选框，行点击切换勾选（与查询用的多选独立） */
  batchMode?: boolean;
  batchChecked?: boolean;
  onBatchToggle?: (table: SelectedTableObject) => void;
}

interface TableItemButtonProps {
  isSelected: boolean;
  isInspected?: boolean;
  disabled: boolean;
  draggable?: boolean;
  onDragStart?: (e: React.DragEvent<HTMLDivElement>) => void;
  onClick: (e: React.MouseEvent) => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
  children: React.ReactNode;
  className?: string;
}

const TableItemButton = forwardRef<HTMLDivElement, TableItemButtonProps>(
  (
    {
      isSelected,
      isInspected,
      disabled,
      draggable,
      onDragStart,
      onClick,
      onKeyDown,
      children,
      className,
      ...props
    },
    ref
  ) => (
    <div
      ref={ref}
      role="button"
      tabIndex={disabled ? -1 : 0}
      draggable={draggable}
      onDragStart={onDragStart}
      onClick={onClick}
      onKeyDown={onKeyDown}
      className={[
        'group relative w-full rounded-lg px-2.5 py-2 text-left text-sm transition-colors',
        'hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2',
        isSelected || isInspected
          ? 'border-l-2 border-primary bg-primary/10'
          : 'border-l-2 border-transparent',
        disabled ? 'cursor-not-allowed opacity-50 hover:bg-transparent' : 'cursor-pointer',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      {...props}
    >
      {children}
    </div>
  )
);
TableItemButton.displayName = 'TableItemButton';

export const TableItem = forwardRef<HTMLDivElement, TableItemProps>(({
  table,
  rowCount,
  isSelected,
  isInspected = false,
  selectionMode = 'single',
  onSelect,
  onInspect,
  onPreview,
  onProfile,
  onDelete,
  onImport,
  searchQuery = '',
  disabled = false,
  level = 0,
  batchMode = false,
  batchChecked = false,
  onBatchToggle,
}, _ref) => {
  const { t } = useTranslation('common');
  const queryClient = React.useContext(QueryClientContext);
  const tableIcon = React.useMemo(() => getTableIcon(table), [table]);
  const [nameCopied, setNameCopied] = React.useState(false);
  const [selectCopied, setSelectCopied] = React.useState(false);
  const [ddlCopied, setDdlCopied] = React.useState(false);
  const [ddlLoading, setDdlLoading] = React.useState(false);

  const handleCopyName = React.useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(table.name);
      setNameCopied(true);
      window.setTimeout(() => setNameCopied(false), 1500);
    } catch {
      /* 忽略剪贴板失败 */
    }
  }, [table.name]);

  const handleCopySelectSql = React.useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    const { qualifiedName } = generateExternalTableReference(table);
    const maxRows =
      queryClient?.getQueryData<AppConfig>(APP_CONFIG_QUERY_KEY)?.maxQueryRows ??
      DEFAULT_MAX_QUERY_ROWS;
    const selectSql = buildFormattedTableSelectSQL(qualifiedName, maxRows);
    try {
      await navigator.clipboard.writeText(selectSql);
      setSelectCopied(true);
      window.setTimeout(() => setSelectCopied(false), 1500);
      showSuccessToast(
        t,
        'COPY_SELECT_SQL',
        t('dataSource.copySelectSuccess', '已复制 SELECT 语句到剪贴板')
      );
    } catch (error) {
      showErrorToast(
        t,
        error as Error,
        t('dataSource.copyFailed', '复制失败')
      );
    }
  }, [queryClient, t, table]);

  const handleCopyDdl = React.useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (ddlLoading) return;
    setDdlLoading(true);
    try {
      const overview = queryClient
        ? await queryClient.fetchQuery({
            queryKey: buildTableOverviewQueryKey(table),
            queryFn: () => fetchTableOverviewQueryFn(table),
            staleTime: TABLE_OVERVIEW_STALE_TIME_MS,
          })
        : await fetchTableOverviewQueryFn(table);
      await navigator.clipboard.writeText(formatTableDDL(overview.ddl));
      setDdlCopied(true);
      window.setTimeout(() => setDdlCopied(false), 1500);
      showSuccessToast(
        t,
        'COPY_DDL',
        t('dataSource.copyDdlSuccess', '已复制建表 DDL 到剪贴板')
      );
    } catch (error) {
      showErrorToast(
        t,
        error as Error,
        t('dataSource.copyDdlFailed', '获取或复制 DDL 失败')
      );
    } finally {
      setDdlLoading(false);
    }
  }, [ddlLoading, queryClient, t, table]);

  const highlightText = (text: string, query: string) => {
    if (!query) return text;
    const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      const parts = text.split(new RegExp(`(${escapedQuery})`, 'gi'));
      return (
        <>
          {parts.map((part, i) =>
            part.toLowerCase() === query.toLowerCase() ? (
              <mark key={i} className="rounded bg-warning-bg text-foreground font-medium px-0.5">
                {part}
              </mark>
            ) : (
              <span key={i}>{part}</span>
            )
          )}
        </>
      );
    } catch {
      return text;
    }
  };

  const handleClick = React.useCallback((e: React.MouseEvent) => {
    if (disabled) return;
    if (!batchMode && e.detail > 1) return;
    if (batchMode) {
      if ((e.target as HTMLElement).closest('[role="checkbox"]')) return;
      onBatchToggle?.(table);
      return;
    }
    if (selectionMode === 'multiple' && (e.target as HTMLElement).closest('[role="checkbox"]')) {
      return;
    }
    onSelect(table);
    onInspect?.(table);
  }, [disabled, batchMode, onBatchToggle, selectionMode, onSelect, onInspect, table]);

  const handlePreview = React.useCallback(() => {
    onPreview?.(table);
  }, [onPreview, table]);

  const handlePreviewSQL = React.useCallback(() => {
    const { qualifiedName } = generateExternalTableReference(table);
    queueWorkbenchCommand('openTableQuery', `SELECT * FROM ${qualifiedName} LIMIT 100;`);
  }, [table]);

  const handleProfile = React.useCallback(() => {
    onProfile?.(table);
  }, [onProfile, table]);

  const canDelete = table.source === 'duckdb';

  const handleKeyDown = React.useCallback((e: React.KeyboardEvent) => {
    if (disabled || e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (batchMode) {
        onBatchToggle?.(table);
      } else {
        onSelect(table);
        onInspect?.(table);
      }
    }
  }, [disabled, batchMode, onBatchToggle, onSelect, onInspect, table]);

  const handleCheckboxChange = React.useCallback(() => {
    onSelect(table);
  }, [onSelect, table]);

  const handleCheckboxClick = React.useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
  }, []);

  const canDrag = !disabled && !batchMode;

  const handleDragStart = React.useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canDrag) return;
      if ((e.target as HTMLElement).closest('button, [role="checkbox"]')) {
        e.preventDefault();
        return;
      }
      const referenced = buildAgentReferencedTable(table);
      e.dataTransfer.setData(DUCKQUERY_TABLE_DRAG_MIME, JSON.stringify(referenced));
      e.dataTransfer.setData('text/plain', referenced.ref);
      e.dataTransfer.effectAllowed = 'copy';
    },
    [canDrag, table],
  );

  return (
    <TableContextMenu
      table={table}
      canDelete={canDelete}
      onPreview={handlePreview}
      onPreviewSQL={disabled || batchMode ? undefined : handlePreviewSQL}
      onProfile={handleProfile}
      onDelete={onDelete}
      onImport={onImport}
    >
      <TableItemButton
        isSelected={batchMode ? batchChecked : isSelected}
        isInspected={!batchMode && isInspected}
        disabled={disabled}
        draggable={canDrag}
        onDragStart={handleDragStart}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        className={getIndentClass(level)}
      >
        <div className="flex items-center gap-2">
          {batchMode ? (
            <Checkbox
              checked={batchChecked}
              onCheckedChange={() => onBatchToggle?.(table)}
              onClick={handleCheckboxClick}
              disabled={disabled}
            />
          ) : selectionMode === 'multiple' && (
            <Checkbox
              checked={isSelected}
              onCheckedChange={handleCheckboxChange}
              onClick={handleCheckboxClick}
              disabled={disabled}
            />
          )}

          {tableIcon}

          <div className="flex-1 min-w-0">
            <div className="flex items-center font-medium text-foreground">
              <span className="truncate">{highlightText(table.name, searchQuery)}</span>
            </div>
            {rowCount !== undefined && table.source !== 'external' && (
              <div className="text-xs text-muted-foreground mt-0.5">
                {t('common.tableRowCount', { count: rowCount, defaultValue: '{{count}} 行' })}
              </div>
            )}
          </div>

          {!batchMode && (
            <TooltipProvider delayDuration={300}>
              <div
                className="sm:absolute sm:right-1.5 sm:top-1/2 sm:-translate-y-1/2 z-10 flex shrink-0 items-center gap-0.5 rounded-md border border-border/60 bg-surface/95 px-1 py-0.5 shadow-xs backdrop-blur-xs opacity-100 sm:opacity-0 sm:pointer-events-none transition-opacity group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto"
                onClick={(e) => e.stopPropagation()}
              >
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={handleCopySelectSql}
                      aria-label={t('dataSource.copySelectSql', '复制 SELECT 语句')}
                      title={t('dataSource.copySelectSql', '复制 SELECT 语句')}
                      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      {selectCopied ? (
                        <Check className="h-3.5 w-3.5 text-primary" />
                      ) : (
                        <Code2 className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <p>{t('dataSource.copySelectSql', '复制 SELECT 语句')}</p>
                  </TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      disabled={disabled || ddlLoading}
                      onClick={handleCopyDdl}
                      aria-label={t('dataSource.copyDdl', '复制 DDL')}
                      title={t('dataSource.copyDdl', '复制 DDL')}
                      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
                    >
                      {ddlLoading ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : ddlCopied ? (
                        <Check className="h-3.5 w-3.5 text-primary" />
                      ) : (
                        <FileCode2 className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <p>{t('dataSource.copyDdl', '复制 DDL')}</p>
                  </TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={(event) => {
                        event.stopPropagation();
                        queueWorkbenchCommand(
                          'insertText',
                          generateExternalTableReference(table).qualifiedName
                        );
                      }}
                      aria-label={t('common.insertTableName')}
                      title={t('common.insertTableName')}
                      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <p>{t('common.insertTableName')}</p>
                  </TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={handleCopyName}
                      aria-label={t('common.copyTableName', '复制表名')}
                      title={t('common.copyTableName', '复制表名')}
                      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      {nameCopied ? (
                        <Check className="h-3.5 w-3.5 text-primary" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <p>{t('common.copyTableName', '复制表名')}</p>
                  </TooltipContent>
                </Tooltip>
              </div>
            </TooltipProvider>
          )}
        </div>
      </TableItemButton>
    </TableContextMenu>
  );
});
TableItem.displayName = 'TableItem';
