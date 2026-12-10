import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  Code2,
  Copy,
  FileCode2,
  Loader2,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SQLHighlight } from '@/components/SQLHighlight';
import { cn } from '@/lib/utils';
import { DEFAULT_MAX_QUERY_ROWS } from '@/constants/queryLimits';
import { APP_CONFIG_QUERY_KEY, type AppConfig } from '@/hooks/useAppConfig';
import { invalidateTableOverview, useTableOverview } from '@/hooks/useTableOverview';
import type { SelectedTableObject } from '@/types/SelectedTable';
import { generateExternalTableReference } from '@/utils/sqlUtils';
import { buildFormattedTableSelectSQL, formatTableDDL } from '@/utils/sqlFormatter';
import { showErrorToast, showSuccessToast } from '@/utils/toastHelpers';
import { queueWorkbenchCommand } from '../workbenchCommands';

export function formatStorageBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) {
    return '—';
  }
  if (bytes === 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(
    units.length - 1,
    Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024))
  );
  const value = bytes / 1024 ** idx;
  return `${idx === 0 ? value : value.toFixed(2)} ${units[idx]}`;
}

type DetailTab = 'columns' | 'partitions' | 'details';
type SortDirection = 'none' | 'asc' | 'desc';

export interface TableDetailDrawerProps {
  table: SelectedTableObject;
  height: number;
  onClose: () => void;
  onStartResize: (e: React.MouseEvent) => void;
}

export const TableDetailDrawer: React.FC<TableDetailDrawerProps> = ({
  table,
  height,
  onClose,
  onStartResize,
}) => {
  const { t } = useTranslation('common');
  const queryClient = useQueryClient();
  const { overview, isLoading, isFetching, isError, error, refetch } =
    useTableOverview(table);

  const [activeTab, setActiveTab] = React.useState<DetailTab>('columns');
  const [columnSearch, setColumnSearch] = React.useState('');
  const [partitionSearch, setPartitionSearch] = React.useState('');
  const [sortDirection, setSortDirection] = React.useState<SortDirection>('none');
  const [selectCopied, setSelectCopied] = React.useState(false);
  const [ddlCopied, setDdlCopied] = React.useState(false);
  const [copiedColumn, setCopiedColumn] = React.useState<string | null>(null);

  const isDuckDBTable =
    table.source === 'duckdb' ||
    table.connection?.type === 'duckdb' ||
    overview?.source_type === 'duckdb';
  const isSqliteTable =
    table.connection?.type === 'sqlite' || overview?.source_type === 'sqlite';
  const showPartitionsTab =
    !isDuckDBTable &&
    (!isSqliteTable || (overview?.partitions?.length ?? 0) > 0);
  const effectiveTab: DetailTab =
    !showPartitionsTab && activeTab === 'partitions' ? 'columns' : activeTab;

  React.useEffect(() => {
    if (!showPartitionsTab && activeTab === 'partitions') {
      setActiveTab('columns');
    }
  }, [showPartitionsTab, activeTab]);

  React.useEffect(() => {
    setColumnSearch('');
    setPartitionSearch('');
    setSortDirection('none');
  }, [table.name, table.source, table.connection?.id, table.schema]);

  const filteredColumns = React.useMemo(() => {
    const cols = overview?.columns ?? [];
    const query = columnSearch.trim().toLowerCase();
    const matched = query
      ? cols.filter(
          (col) =>
            col.name.toLowerCase().includes(query) ||
            col.type.toLowerCase().includes(query) ||
            (col.comment ?? '').toLowerCase().includes(query)
        )
      : cols;
    if (sortDirection === 'none') {
      return matched;
    }
    return [...matched].sort((a, b) => {
      const cmp = a.name.localeCompare(b.name);
      return sortDirection === 'asc' ? cmp : -cmp;
    });
  }, [overview?.columns, columnSearch, sortDirection]);

  const filteredPartitions = React.useMemo(() => {
    const parts = overview?.partitions ?? [];
    const query = partitionSearch.trim().toLowerCase();
    if (!query) return parts;
    return parts.filter(
      (part) =>
        part.name.toLowerCase().includes(query) ||
        (part.expression ?? '').toLowerCase().includes(query)
    );
  }, [overview?.partitions, partitionSearch]);

  const formattedDdl = React.useMemo(
    () => (overview?.ddl ? formatTableDDL(overview.ddl) : ''),
    [overview?.ddl]
  );

  const handleCycleSort = () => {
    setSortDirection((prev) =>
      prev === 'none' ? 'asc' : prev === 'asc' ? 'desc' : 'none'
    );
  };

  const handleCopySelect = async () => {
    const { qualifiedName } = generateExternalTableReference(table);
    const maxRows =
      queryClient.getQueryData<AppConfig>(APP_CONFIG_QUERY_KEY)?.maxQueryRows ??
      DEFAULT_MAX_QUERY_ROWS;
    try {
      await navigator.clipboard.writeText(
        buildFormattedTableSelectSQL(qualifiedName, maxRows)
      );
      setSelectCopied(true);
      window.setTimeout(() => setSelectCopied(false), 1500);
      showSuccessToast(
        t,
        'COPY_SELECT_SQL',
        t('dataSource.copySelectSuccess', '已复制 SELECT 语句到剪贴板')
      );
    } catch (err) {
      showErrorToast(t, err as Error, t('dataSource.copyFailed', '复制失败'));
    }
  };

  const handleCopyDdl = async () => {
    if (!formattedDdl) return;
    try {
      await navigator.clipboard.writeText(formattedDdl);
      setDdlCopied(true);
      window.setTimeout(() => setDdlCopied(false), 1500);
      showSuccessToast(
        t,
        'COPY_DDL',
        t('dataSource.copyDdlSuccess', '已复制建表 DDL 到剪贴板')
      );
    } catch (err) {
      showErrorToast(t, err as Error, t('dataSource.copyFailed', '复制失败'));
    }
  };

  const handleCopyColumn = async (columnName: string) => {
    try {
      await navigator.clipboard.writeText(columnName);
      setCopiedColumn(columnName);
      window.setTimeout(() => setCopiedColumn((cur) => (cur === columnName ? null : cur)), 1200);
    } catch {
      /* ignore clipboard error */
    }
  };

  const handleRefreshOverview = async () => {
    await invalidateTableOverview(queryClient, table.name);
    await refetch();
  };

  const storageSummary = React.useMemo(() => {
    if (!overview) return '—';
    const primary = formatStorageBytes(overview.storage_size_bytes);
    if (overview.storage_size_bytes == null) {
      return t('dataSource.detail.sizeUnavailable', '未落盘 / 暂无统计');
    }
    const parts: string[] = [primary];
    if (
      overview.data_size_bytes != null &&
      overview.index_size_bytes != null &&
      overview.index_size_bytes > 0
    ) {
      parts.push(
        `(${t('dataSource.detail.dataSize', '数据')} ${formatStorageBytes(overview.data_size_bytes)} · ${t('dataSource.detail.indexSize', '索引')} ${formatStorageBytes(overview.index_size_bytes)})`
      );
    }
    return parts.join(' ');
  }, [overview, t]);

  return (
    <section
      aria-label={t('dataSource.detail.panelTitle', {
        name: table.name,
        defaultValue: '表详情: {{name}}',
      })}
      data-testid="table-detail-drawer"
      className="flex shrink-0 flex-col border-t border-border bg-card text-foreground"
      // 动态尺寸例外：抽屉高度支持鼠标拖拽实时调节
      style={{ height: `${height}px` }}
    >
      {/* 顶部拖拽调高分隔条 */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('dataSource.detail.resizeDrawer', '调整表详情高度')}
        onMouseDown={onStartResize}
        className="h-1.5 w-full shrink-0 cursor-row-resize bg-border/60 transition-colors hover:bg-primary"
      />

      {/* 标签页栏 + 操作按钮 */}
      <div className="flex h-9 shrink-0 items-center border-b border-border bg-surface px-2">
        <div role="tablist" className="flex h-full items-stretch gap-1">
          {(
            [
              ['columns', t('dataSource.detail.columns', '字段')],
              ...(showPartitionsTab
                ? ([['partitions', t('dataSource.detail.partitions', '分区')]] as Array<
                    [DetailTab, string]
                  >)
                : []),
              ['details', t('dataSource.detail.details', '详情')],
            ] as Array<[DetailTab, string]>
          ).map(([tabKey, label]) => {
            const selected = effectiveTab === tabKey;
            return (
              <button
                key={tabKey}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setActiveTab(tabKey)}
                className={cn(
                  'relative flex items-center px-2.5 text-xs font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring',
                  selected
                    ? 'text-primary'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <span>{label}</span>
                {tabKey === 'columns' && overview ? (
                  <span className="ml-1 text-xs text-muted-foreground tabular-nums">
                    {overview.column_count}
                  </span>
                ) : null}
                {tabKey === 'partitions' && overview && overview.partitions.length > 0 ? (
                  <span className="ml-1 text-xs text-muted-foreground tabular-nums">
                    {overview.partitions.length}
                  </span>
                ) : null}
                {selected && (
                  <span
                    aria-hidden
                    className="absolute inset-x-1 bottom-0 h-0.5 rounded-full bg-primary"
                  />
                )}
              </button>
            );
          })}
        </div>

        <div className="ml-auto flex items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-muted-foreground hover:text-foreground"
            onClick={handleCopySelect}
            aria-label={t('dataSource.copySelectSql', '复制 SELECT 语句')}
            title={t('dataSource.copySelectSql', '复制 SELECT 语句')}
          >
            {selectCopied ? (
              <Check className="h-3.5 w-3.5 text-primary" />
            ) : (
              <Code2 className="h-3.5 w-3.5" />
            )}
          </Button>
          {overview?.ddl && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-6 w-6 text-muted-foreground hover:text-foreground"
              onClick={handleCopyDdl}
              aria-label={t('dataSource.copyDdl', '复制 DDL')}
              title={t('dataSource.copyDdl', '复制 DDL')}
            >
              {ddlCopied ? (
                <Check className="h-3.5 w-3.5 text-primary" />
              ) : (
                <FileCode2 className="h-3.5 w-3.5" />
              )}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-muted-foreground hover:text-foreground"
            onClick={() => void handleRefreshOverview()}
            disabled={isFetching}
            aria-label={t('common.refresh', '刷新')}
            title={t('common.refresh', '刷新')}
          >
            <RefreshCw className={cn('h-3.5 w-3.5', isFetching && 'animate-spin')} />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-muted-foreground hover:text-foreground"
            onClick={onClose}
            aria-label={t('dataSource.detail.closeDetail', '关闭表详情')}
            title={t('dataSource.detail.closeDetail', '关闭表详情')}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {/* 表名标识条 */}
      <div className="flex shrink-0 items-center gap-2 border-b border-border/60 bg-muted/20 px-2.5 py-1 text-xs">
        <span className="truncate font-mono font-medium text-foreground" title={table.name}>
          {table.name}
        </span>
        {overview?.engine && (
          <span className="ml-auto shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
            {overview.engine}
          </span>
        )}
      </div>

      {/* 主体内容 */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {isLoading ? (
          <div
            role="status"
            className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground"
          >
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{t('common.loading', '加载中...')}</span>
          </div>
        ) : isError ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center">
            <p role="alert" className="break-words text-xs text-error">
              {error?.message || t('dataSource.fieldsLoadFailed', '字段结构加载失败')}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              onClick={() => void refetch()}
            >
              {t('dataSource.retryFields', '重试')}
            </Button>
          </div>
        ) : !overview ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            {t('common.noData', '无数据')}
          </div>
        ) : effectiveTab === 'columns' ? (
          <div className="flex h-full flex-col">
            <div className="shrink-0 border-b border-border/60 p-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  type="text"
                  value={columnSearch}
                  onChange={(e) => setColumnSearch(e.target.value)}
                  placeholder={t('dataSource.detail.searchColumns', '请输入字段名称或备注')}
                  className="h-7 pl-8 text-xs"
                />
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              {filteredColumns.length === 0 ? (
                <div className="flex h-full items-center justify-center px-3 py-6 text-xs text-muted-foreground">
                  {columnSearch
                    ? t('dataSource.detail.noMatchingColumns', '未找到匹配的字段')
                    : t('dataSource.noFields', '暂无可显示的字段')}
                </div>
              ) : (
                <table className="w-full border-collapse text-xs">
                  <thead className="sticky top-0 z-10 border-b border-border bg-muted/60 backdrop-blur-xs">
                    <tr className="text-left text-muted-foreground">
                      <th className="w-8 px-2 py-1.5 font-medium tabular-nums">#</th>
                      <th className="px-2 py-1.5 font-medium">
                        <button
                          type="button"
                          onClick={handleCycleSort}
                          aria-label={t('dataSource.detail.sortColumns', '按字段名排序')}
                          className="inline-flex items-center gap-1 hover:text-foreground"
                        >
                          <span>{t('dataSource.detail.colName', '名称')}</span>
                          {sortDirection === 'asc' ? (
                            <ArrowUp className="h-3 w-3 text-primary" />
                          ) : sortDirection === 'desc' ? (
                            <ArrowDown className="h-3 w-3 text-primary" />
                          ) : (
                            <ArrowUpDown className="h-3 w-3 opacity-60" />
                          )}
                        </button>
                      </th>
                      <th className="px-2 py-1.5 font-medium">
                        {t('dataSource.detail.colType', '类型')}
                      </th>
                      <th className="px-2 py-1.5 font-medium">
                        {t('dataSource.detail.colDescription', '描述')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredColumns.map((col, idx) => (
                      <tr
                        key={col.name}
                        className="group border-b border-border/50 hover:bg-muted/30"
                      >
                        <td className="px-2 py-1.5 text-muted-foreground tabular-nums">
                          {idx + 1}
                        </td>
                        <td className="max-w-32 px-2 py-1.5 font-mono text-foreground">
                          <div className="flex items-center gap-1">
                            <span
                              className="truncate cursor-pointer hover:text-primary"
                              title={col.name}
                              onClick={() => void handleCopyColumn(col.name)}
                              onDoubleClick={() => queueWorkbenchCommand('insertText', col.name)}
                            >
                              {col.name}
                            </span>
                            {copiedColumn === col.name ? (
                              <Check className="h-3 w-3 shrink-0 text-primary" />
                            ) : (
                              <button
                                type="button"
                                onClick={() => void handleCopyColumn(col.name)}
                                aria-label={t('dataSource.detail.copyColumnName', {
                                  name: col.name,
                                  defaultValue: '复制列名 {{name}}',
                                })}
                                className="shrink-0 opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-foreground"
                              >
                                <Copy className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        </td>
                        <td
                          className="max-w-28 truncate px-2 py-1.5 font-mono text-muted-foreground"
                          title={col.type}
                        >
                          {col.type}
                        </td>
                        <td
                          className="max-w-32 truncate px-2 py-1.5 text-muted-foreground"
                          title={col.comment ?? undefined}
                        >
                          {col.key ? (
                            <span
                              className={cn(
                                'mr-1 inline-flex items-center rounded border px-1 py-0.5 font-mono text-xs',
                                col.key === 'PRI'
                                  ? 'border-warning-border bg-warning-bg text-warning'
                                  : 'border-info-border bg-info-bg text-info'
                              )}
                            >
                              {col.key}
                            </span>
                          ) : null}
                          {col.comment || (col.key ? '' : '—')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        ) : effectiveTab === 'partitions' ? (
          <div className="flex h-full flex-col">
            {overview.partitions.length > 0 ? (
              <>
                <div className="shrink-0 border-b border-border/60 p-2">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      type="text"
                      value={partitionSearch}
                      onChange={(e) => setPartitionSearch(e.target.value)}
                      placeholder={t('dataSource.detail.searchPartitions', '搜索分区名称或范围')}
                      className="h-7 pl-8 text-xs"
                    />
                  </div>
                </div>
                <div className="min-h-0 flex-1 overflow-auto">
                  <table className="w-full border-collapse text-xs">
                    <thead className="sticky top-0 z-10 border-b border-border bg-muted/60 backdrop-blur-xs">
                      <tr className="text-left text-muted-foreground">
                        <th className="px-2 py-1.5 font-medium">
                          {t('dataSource.detail.partitionName', '分区名称')}
                        </th>
                        <th className="px-2 py-1.5 font-medium">
                          {t('dataSource.detail.partitionExpr', '范围/表达式')}
                        </th>
                        <th className="px-2 py-1.5 font-medium text-right">
                          {t('dataSource.detail.partitionRows', '行数')}
                        </th>
                        <th className="px-2 py-1.5 font-medium text-right">
                          {t('dataSource.detail.partitionSize', '占用空间')}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredPartitions.map((part) => (
                        <tr key={part.name} className="border-b border-border/50 hover:bg-muted/30">
                          <td className="px-2 py-1.5 font-mono text-foreground" title={part.name}>
                            {part.name}
                          </td>
                          <td
                            className="max-w-36 truncate px-2 py-1.5 font-mono text-muted-foreground"
                            title={part.expression ?? undefined}
                          >
                            {part.expression || '—'}
                          </td>
                          <td className="px-2 py-1.5 text-right text-muted-foreground tabular-nums">
                            {part.row_count != null ? part.row_count.toLocaleString() : '—'}
                          </td>
                          <td className="px-2 py-1.5 text-right text-muted-foreground tabular-nums">
                            {formatStorageBytes(part.data_size_bytes)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-xs text-muted-foreground">
                <p>{t('dataSource.detail.noPartitions', '当前表无独立分区')}</p>
                {overview.row_group_count != null && (
                  <p className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-xs text-muted-foreground">
                    {t('dataSource.detail.duckdbPartitionNote', {
                      count: overview.row_group_count,
                      defaultValue:
                        'DuckDB 采用列式 Row Group 自动分片存储（当前 {{count}} 个 Row Group）',
                    })}
                  </p>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="h-full space-y-3 overflow-auto p-2.5 text-xs">
            <dl className="grid grid-cols-2 gap-x-3 gap-y-2 rounded-md border border-border/70 bg-muted/20 p-2.5">
              <div>
                <dt className="text-muted-foreground">{t('dataSource.detail.tableType', '类型')}</dt>
                <dd className="mt-0.5 font-medium text-foreground">{overview.table_type}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('dataSource.detail.engine', '引擎')}</dt>
                <dd className="mt-0.5 font-medium text-foreground">{overview.engine || '—'}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('dataSource.detail.database', '数据库')}</dt>
                <dd className="mt-0.5 truncate font-mono text-foreground" title={overview.database ?? undefined}>
                  {overview.database || '—'}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('dataSource.detail.schema', 'Schema')}</dt>
                <dd className="mt-0.5 truncate font-mono text-foreground" title={overview.schema ?? undefined}>
                  {overview.schema || '—'}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('dataSource.detail.rowCount', '行数')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {overview.row_count != null
                    ? `${overview.row_count.toLocaleString()}${overview.row_count_estimated ? ` (${t('dataSource.detail.estimatedRows', '估算')})` : ''}`
                    : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('dataSource.detail.columnCount', '列数')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {overview.column_count}
                </dd>
              </div>
              <div className="col-span-2">
                <dt className="text-muted-foreground">{t('dataSource.detail.storageSize', '占用空间')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {storageSummary}
                </dd>
              </div>
              {overview.row_group_count != null && (
                <div>
                  <dt className="text-muted-foreground">{t('dataSource.detail.rowGroups', 'Row Groups')}</dt>
                  <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                    {overview.row_group_count}
                  </dd>
                </div>
              )}
              {overview.created_at && (
                <div>
                  <dt className="text-muted-foreground">{t('dataSource.detail.createdAt', '创建时间')}</dt>
                  <dd className="mt-0.5 truncate text-foreground" title={overview.created_at}>
                    {overview.created_at}
                  </dd>
                </div>
              )}
              {overview.updated_at && (
                <div>
                  <dt className="text-muted-foreground">{t('dataSource.detail.updatedAt', '更新时间')}</dt>
                  <dd className="mt-0.5 truncate text-foreground" title={overview.updated_at}>
                    {overview.updated_at}
                  </dd>
                </div>
              )}
              {overview.table_comment && (
                <div className="col-span-2">
                  <dt className="text-muted-foreground">{t('dataSource.detail.tableComment', '表备注')}</dt>
                  <dd className="mt-0.5 break-words text-foreground">{overview.table_comment}</dd>
                </div>
              )}
            </dl>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-medium text-muted-foreground">
                  {t('dataSource.detail.ddlPreview', 'DDL 建表语句')}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 gap-1 px-2 text-xs"
                  onClick={handleCopyDdl}
                >
                  {ddlCopied ? (
                    <Check className="h-3 w-3 text-primary" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span>{ddlCopied ? t('common.copied', '已复制') : t('dataSource.copyDdl', '复制 DDL')}</span>
                </Button>
              </div>
              <SQLHighlight
                sql={formattedDdl}
                compact
                scrollable
                minHeight="84px"
                maxHeight="180px"
              />
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
