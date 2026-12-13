import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CheckCircle2,
  Copy,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import type { ExecutionBatchInfo, ResultTabEntry } from '@/types/queryWorkspace';
import { showErrorToast, showSuccessToast } from '@/utils/toastHelpers';

export const DEFAULT_EXECUTION_RECORDS_WIDTH = 240;

export interface ActiveExecutionRecord {
  requestId: string;
  startedAt: number;
  sql: string;
  batch?: ExecutionBatchInfo;
}

export interface ExecutionRecordsListProps {
  records: ResultTabEntry[];
  activeRecordId: string | null;
  activeExecution?: ActiveExecutionRecord | null;
  collapsed: boolean;
  width?: number;
  onToggleCollapse: () => void;
  onSelectRecord?: (id: string) => void;
  onCloseRecord?: (id: string) => void;
  onCloseOtherRecords?: (id: string) => void;
  onTogglePinRecord?: (id: string) => void;
  onRenameRecord?: (id: string, name: string) => void;
  onRefreshRecord?: (id: string) => void;
  onClearUnpinned?: () => void;
}

export function formatRecordTimestamp(ts?: number): string {
  if (!ts || Number.isNaN(ts)) return '';
  const date = new Date(ts);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  const sec = String(date.getSeconds()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}:${sec}`;
}

export function formatRecordDuration(ms?: number): string | null {
  if (ms === undefined || ms === null || Number.isNaN(ms)) return null;
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  return `${(ms / 1000).toFixed(2)} s`;
}

export const ExecutionRecordsList: React.FC<ExecutionRecordsListProps> = ({
  records,
  activeRecordId,
  activeExecution = null,
  collapsed,
  width = DEFAULT_EXECUTION_RECORDS_WIDTH,
  onToggleCollapse,
  onSelectRecord,
  onCloseRecord,
  onCloseOtherRecords,
  onTogglePinRecord,
  onRenameRecord,
  onRefreshRecord,
  onClearUnpinned,
}) => {
  const { t } = useTranslation('common');
  const [searchQuery, setSearchQuery] = useState('');
  const [editingRecordId, setEditingRecordId] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState('');
  const editInputRef = useRef<HTMLInputElement>(null);
  const skipCommitOnBlurRef = useRef(false);
  const pendingMenuRenameRef = useRef(false);

  const totalCount = records.length + (activeExecution ? 1 : 0);
  const hasUnpinned = useMemo(() => records.some((record) => !record.pinned), [records]);

  useEffect(() => {
    if (!editingRecordId) return;
    editInputRef.current?.focus();
    editInputRef.current?.select();
  }, [editingRecordId]);

  const orderedRecords = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const indexed = records.map((record, index) => ({ record, index }));
    const filtered = query
      ? indexed.filter(({ record }) => {
          const timestamp = formatRecordTimestamp(record.startedAt).toLowerCase();
          const sqlText = (record.query.sql || '').toLowerCase();
          const remark = (record.remark || '').toLowerCase();
          const label = (record.label || '').toLowerCase();
          const customName = (record.customName || '').toLowerCase();
          const errorMsg = (record.result.error?.message || '').toLowerCase();
          return (
            sqlText.includes(query) ||
            remark.includes(query) ||
            label.includes(query) ||
            customName.includes(query) ||
            timestamp.includes(query) ||
            errorMsg.includes(query)
          );
        })
      : indexed;

    return [...filtered]
      .sort((a, b) => {
        const pinDiff = Number(Boolean(b.record.pinned)) - Number(Boolean(a.record.pinned));
        if (pinDiff !== 0) return pinDiff;
        const timeDiff = (b.record.startedAt ?? 0) - (a.record.startedAt ?? 0);
        if (timeDiff !== 0) return timeDiff;
        return b.index - a.index;
      })
      .map(({ record }) => record);
  }, [records, searchQuery]);

  const getDefaultRecordTitle = (record: ResultTabEntry): string =>
    record.startedAt
      ? formatRecordTimestamp(record.startedAt)
      : record.labelSeq !== undefined
        ? t('query.result.tabLabel', {
            n: record.labelSeq,
            defaultValue: '结果_{{n}}',
          })
        : record.label;

  const startRename = (record: ResultTabEntry) => {
    if (!onRenameRecord) return;
    skipCommitOnBlurRef.current = false;
    setEditingRecordId(record.id);
    setEditingValue(record.customName ?? '');
  };

  const commitRename = (recordId: string) => {
    if (!onRenameRecord) {
      setEditingRecordId(null);
      return;
    }
    onRenameRecord(recordId, editingValue);
    setEditingRecordId(null);
  };

  const cancelRename = () => {
    skipCommitOnBlurRef.current = true;
    setEditingRecordId(null);
  };

  const handleCopySql = async (sql: string) => {
    try {
      await navigator.clipboard.writeText(sql);
      showSuccessToast(
        t,
        'COPY_SQL',
        t('query.result.records.copySqlSuccess', '已复制 SQL 语句')
      );
    } catch (err) {
      showErrorToast(t, err as Error, t('dataSource.copyFailed', '复制失败'));
    }
  };

  if (collapsed) {
    return (
      <aside
        data-testid="execution-records-list"
        data-collapsed="true"
        className="flex w-9 shrink-0 flex-col items-center gap-2 border-r border-border bg-surface py-2"
      >
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-muted-foreground hover:text-foreground"
          onClick={onToggleCollapse}
          aria-label={t('query.result.records.expand', '展开运行记录')}
          title={t('query.result.records.expand', '展开运行记录')}
        >
          <PanelLeftOpen className="h-4 w-4" />
        </Button>
        <span className="rounded bg-muted px-1 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">
          {totalCount}
        </span>
      </aside>
    );
  }

  return (
    <aside
      data-testid="execution-records-list"
      data-collapsed="false"
      // 动态宽度例外：运行记录侧栏支持用户拖拽调整宽度
      style={{ width: `${width}px` }}
      className="flex shrink-0 flex-col bg-surface min-h-0"
    >
      {/* 头部标题栏 */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-1 border-b border-border px-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-xs font-semibold text-foreground">
            {t('query.result.records.title', '运行记录')}
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">
            {totalCount}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {onClearUnpinned && hasUnpinned && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-6 w-6 text-muted-foreground hover:text-foreground"
              onClick={onClearUnpinned}
              aria-label={t('query.result.records.clearUnpinned', '清空未固定记录')}
              title={t('query.result.records.clearUnpinned', '清空未固定记录')}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-muted-foreground hover:text-foreground"
            onClick={onToggleCollapse}
            aria-label={t('query.result.records.collapse', '收起运行记录')}
            title={t('query.result.records.collapse', '收起运行记录')}
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {/* 搜索框 */}
      <div className="shrink-0 border-b border-border/60 p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="text"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={t('query.result.records.searchPlaceholder', '请输入SQL详情/备注')}
            aria-label={t('query.result.records.searchPlaceholder', '请输入SQL详情/备注')}
            className="h-7 bg-background pl-7 pr-7 text-xs"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label={t('common.clear', '清空')}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* 列表体 */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {activeExecution && (
          <div
            data-testid="execution-record-running"
            className="mx-2 my-1.5 rounded-md border border-primary/40 bg-primary/10 px-2.5 py-2"
          >
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
              <span className="truncate tabular-nums">
                {formatRecordTimestamp(activeExecution.startedAt)}
              </span>
              {activeExecution.batch && activeExecution.batch.statementTotal > 1 && (
                <span className="shrink-0 rounded bg-primary/15 px-1 py-0.5 text-xs font-medium text-primary tabular-nums">
                  {activeExecution.batch.statementIndex}/{activeExecution.batch.statementTotal}
                </span>
              )}
              <span className="ml-auto shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-xs text-primary">
                {t('query.result.records.running', '运行中')}
              </span>
            </div>
            <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
              {activeExecution.sql.replace(/\s+/g, ' ').trim()}
            </p>
          </div>
        )}

        {orderedRecords.length === 0 && !activeExecution ? (
          <div className="flex h-full items-center justify-center px-4 py-8 text-center text-xs text-muted-foreground">
            {records.length === 0
              ? t('query.result.records.empty', '暂无运行记录')
              : t('query.result.records.noMatches', '未找到匹配记录')}
          </div>
        ) : (
          orderedRecords.map((record) => {
            const isActive = record.id === activeRecordId;
            const isError = record.status === 'error' || Boolean(record.result.error);
            const isLoading = Boolean(record.result.loading);
            const isEditing = editingRecordId === record.id;
            const defaultTitleText = getDefaultRecordTitle(record);
            const titleText = record.customName || defaultTitleText;
            const titleTooltip = record.customName
              ? `${record.customName} (${defaultTitleText})`
              : defaultTitleText;
            const sqlSnippet =
              record.remark || (record.query.sql || '').replace(/\s+/g, ' ').trim();
            const durationText = formatRecordDuration(record.result.execTime);
            const rowCount = record.result.data?.length ?? 0;

            return (
              <ContextMenu key={record.id}>
                <ContextMenuTrigger asChild>
                  <div
                    role="button"
                    tabIndex={0}
                    data-testid="execution-record-item"
                    data-record-id={record.id}
                    aria-pressed={isActive}
                    onClick={() => onSelectRecord?.(record.id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onSelectRecord?.(record.id);
                      }
                    }}
                    className={cn(
                      'group relative flex cursor-pointer flex-col gap-1 border-b border-border/50 border-l-2 px-2.5 py-2 transition-colors focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring',
                      isActive
                        ? 'border-l-primary bg-primary/10'
                        : 'border-l-transparent hover:bg-muted/60'
                    )}
                  >
                    <div className="flex items-center gap-1.5">
                      {isLoading ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
                      ) : isError ? (
                        <XCircle className="h-3.5 w-3.5 shrink-0 text-error" />
                      ) : (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" />
                      )}

                      {isEditing ? (
                        <Input
                          ref={editInputRef}
                          type="text"
                          value={editingValue}
                          onChange={(event) => setEditingValue(event.target.value)}
                          onClick={(event) => event.stopPropagation()}
                          onDoubleClick={(event) => event.stopPropagation()}
                          onMouseDown={(event) => event.stopPropagation()}
                          onKeyDown={(event) => {
                            event.stopPropagation();
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              commitRename(record.id);
                            } else if (event.key === 'Escape') {
                              event.preventDefault();
                              cancelRename();
                            }
                          }}
                          onBlur={() => {
                            if (skipCommitOnBlurRef.current) {
                              skipCommitOnBlurRef.current = false;
                              return;
                            }
                            commitRename(record.id);
                          }}
                          placeholder={t(
                            'query.result.records.renamePlaceholder',
                            '输入名称，留空恢复默认'
                          )}
                          aria-label={t('query.result.records.rename', '重命名')}
                          className="h-6 min-w-0 flex-1 bg-background px-1.5 py-0 text-xs"
                        />
                      ) : (
                        <span
                          className="min-w-0 flex-1 truncate text-xs font-medium text-foreground tabular-nums"
                          title={titleTooltip}
                          onDoubleClick={(event) => {
                            if (!onRenameRecord) return;
                            event.stopPropagation();
                            startRename(record);
                          }}
                        >
                          {titleText}
                        </span>
                      )}

                      {!isEditing && record.statementTotal && record.statementTotal > 1 && (
                        <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-xs text-muted-foreground tabular-nums">
                          {record.statementIndex}/{record.statementTotal}
                        </span>
                      )}
                      {!isEditing && record.pinned && (
                        <Pin className="h-3 w-3 shrink-0 text-primary" />
                      )}

                      {!isEditing && (onRenameRecord || onTogglePinRecord || onCloseRecord) && (
                        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                          {onRenameRecord && (
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                startRename(record);
                              }}
                              aria-label={t('query.result.records.rename', '重命名')}
                              title={t('query.result.records.rename', '重命名')}
                              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                          )}
                          {onTogglePinRecord && (
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                onTogglePinRecord(record.id);
                              }}
                              aria-label={
                                record.pinned
                                  ? t('query.result.records.unpin', '取消固定')
                                  : t('query.result.records.pin', '固定记录')
                              }
                              title={
                                record.pinned
                                  ? t('query.result.records.unpin', '取消固定')
                                  : t('query.result.records.pin', '固定记录')
                              }
                              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                              {record.pinned ? (
                                <PinOff className="h-3 w-3" />
                              ) : (
                                <Pin className="h-3 w-3" />
                              )}
                            </button>
                          )}
                          {onCloseRecord && (
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                onCloseRecord(record.id);
                              }}
                              aria-label={t('query.result.records.close', '关闭记录')}
                              title={t('query.result.records.close', '关闭记录')}
                              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    {sqlSnippet && (
                      <p
                        className="truncate font-mono text-xs text-muted-foreground"
                        title={sqlSnippet}
                      >
                        {sqlSnippet}
                      </p>
                    )}

                    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span className={cn(isError && 'font-medium text-error')}>
                        {isError
                          ? t('query.result.records.failed', '失败')
                          : t('query.result.records.rowsShort', {
                              count: rowCount,
                              defaultValue: '{{count}} 行',
                            })}
                      </span>
                      {durationText && (
                        <span className="tabular-nums">{durationText}</span>
                      )}
                    </div>
                  </div>
                </ContextMenuTrigger>

                <ContextMenuContent
                  onCloseAutoFocus={(event) => {
                    if (pendingMenuRenameRef.current) {
                      event.preventDefault();
                      pendingMenuRenameRef.current = false;
                    }
                  }}
                >
                  {onRefreshRecord && (
                    <ContextMenuItem onSelect={() => onRefreshRecord(record.id)}>
                      <RefreshCw className="mr-2 h-3.5 w-3.5" />
                      {t('query.result.records.rerun', '重新执行')}
                    </ContextMenuItem>
                  )}
                  {onRenameRecord && (
                    <ContextMenuItem
                      onSelect={() => {
                        pendingMenuRenameRef.current = true;
                        startRename(record);
                      }}
                    >
                      <Pencil className="mr-2 h-3.5 w-3.5" />
                      {t('query.result.records.rename', '重命名')}
                    </ContextMenuItem>
                  )}
                  {onTogglePinRecord && (
                    <ContextMenuItem onSelect={() => onTogglePinRecord(record.id)}>
                      {record.pinned ? (
                        <>
                          <PinOff className="mr-2 h-3.5 w-3.5" />
                          {t('query.result.records.unpin', '取消固定')}
                        </>
                      ) : (
                        <>
                          <Pin className="mr-2 h-3.5 w-3.5" />
                          {t('query.result.records.pin', '固定记录')}
                        </>
                      )}
                    </ContextMenuItem>
                  )}
                  {record.query.sql && (
                    <ContextMenuItem onSelect={() => void handleCopySql(record.query.sql)}>
                      <Copy className="mr-2 h-3.5 w-3.5" />
                      {t('query.result.records.copySql', '复制 SQL')}
                    </ContextMenuItem>
                  )}
                  {(onCloseRecord || (onCloseOtherRecords && records.length > 1)) && (
                    <>
                      <ContextMenuSeparator />
                      {onCloseRecord && (
                        <ContextMenuItem onSelect={() => onCloseRecord(record.id)}>
                          <X className="mr-2 h-3.5 w-3.5" />
                          {t('query.result.records.close', '关闭记录')}
                        </ContextMenuItem>
                      )}
                      {onCloseOtherRecords && records.length > 1 && (
                        <ContextMenuItem onSelect={() => onCloseOtherRecords(record.id)}>
                          {t('query.result.records.closeOthers', '关闭其他记录')}
                        </ContextMenuItem>
                      )}
                    </>
                  )}
                </ContextMenuContent>
              </ContextMenu>
            );
          })
        )}
      </div>
    </aside>
  );
};

export default ExecutionRecordsList;
