import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SQLHighlight } from '@/components/SQLHighlight';
import type { ResultTabEntry } from '@/types/queryWorkspace';
import { showErrorToast, showSuccessToast } from '@/utils/toastHelpers';
import { localizeSqlError } from '@/utils/sqlErrorLocalizer';
import {
  formatRecordDuration,
  type ActiveExecutionRecord,
} from './ExecutionRecordsList';

export interface ExecutionOverviewViewProps {
  record: ResultTabEntry | null;
  activeExecution?: ActiveExecutionRecord | null;
}

function formatFullDateTime(ts?: number): string {
  if (!ts || Number.isNaN(ts)) return '—';
  const date = new Date(ts);
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  const sec = String(date.getSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${sec}`;
}

export const ExecutionOverviewView: React.FC<ExecutionOverviewViewProps> = ({
  record,
  activeExecution = null,
}) => {
  const { t, i18n } = useTranslation('common');
  const [copiedSql, setCopiedSql] = useState(false);

  if (!record && !activeExecution) {
    return (
      <div className="flex h-full items-center justify-center bg-background p-4 text-xs text-muted-foreground">
        {t('query.result.records.noRecord', '暂无运行记录')}
      </div>
    );
  }

  const sql = record?.query.sql ?? activeExecution?.sql ?? '';
  const isRunning = Boolean((!record && activeExecution) || record?.result.loading);
  const isError = Boolean(record && (record.status === 'error' || record.result.error));
  const statusText = isRunning
    ? t('query.result.records.running', '运行中')
    : isError
      ? t('query.result.records.failed', '失败')
      : t('query.result.records.succeeded', '执行成功');

  const sourceLabel = (() => {
    if (!record) return 'DuckDB';
    const src = record.query.source;
    const base =
      src.type === 'quack'
        ? 'Quack'
        : src.type === 'federated'
          ? 'Federated'
          : 'DuckDB';
    return src.connectionName ? `${base} (${src.connectionName})` : base;
  })();

  const startedAt = record?.startedAt ?? activeExecution?.startedAt;
  const finishedAt = record?.finishedAt;
  const duration = formatRecordDuration(record?.result.execTime) ?? '—';
  const rowCount = record?.result.data?.length ?? 0;
  const columnCount = record?.result.columns?.length ?? 0;
  const batchInfo =
    record?.statementTotal && record.statementTotal > 1
      ? `${record.statementIndex}/${record.statementTotal}`
      : activeExecution?.batch && activeExecution.batch.statementTotal > 1
        ? `${activeExecution.batch.statementIndex}/${activeExecution.batch.statementTotal}`
        : null;

  const handleCopySql = async () => {
    if (!sql) return;
    try {
      await navigator.clipboard.writeText(sql);
      setCopiedSql(true);
      window.setTimeout(() => setCopiedSql(false), 1500);
      showSuccessToast(
        t,
        'COPY_SQL',
        t('query.result.records.copySqlSuccess', '已复制 SQL 语句')
      );
    } catch (err) {
      showErrorToast(t, err as Error, t('dataSource.copyFailed', '复制失败'));
    }
  };

  const summaryItems: Array<{ label: string; value: string; error?: boolean }> = [
    ...(record?.customName
      ? [{ label: t('query.result.records.recordName', '记录名称'), value: record.customName }]
      : []),
    { label: t('query.result.records.status', '执行状态'), value: statusText, error: isError },
    { label: t('query.result.records.sourceEngine', '执行引擎'), value: sourceLabel },
    { label: t('query.result.records.startedAt', '开始时间'), value: formatFullDateTime(startedAt) },
    { label: t('query.result.records.finishedAt', '结束时间'), value: formatFullDateTime(finishedAt) },
    { label: t('query.result.records.duration', '执行耗时'), value: duration },
    { label: t('query.result.records.rowsReturned', '返回行数'), value: String(rowCount) },
    { label: t('query.result.records.columnsCount', '返回列数'), value: String(columnCount) },
  ];

  if (batchInfo) {
    summaryItems.push({
      label: t('query.result.records.batchProgress', '批处理语句'),
      value: batchInfo,
    });
  }
  if (record?.result.previewLimitApplied != null) {
    summaryItems.push({
      label: t('query.result.records.previewLimit', '预览行数上限'),
      value: String(record.result.previewLimitApplied),
    });
  }

  return (
    <div
      data-testid="execution-overview-view"
      className="h-full overflow-y-auto bg-background p-3 space-y-3"
    >
      {/* 元信息概览网格 */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
        {summaryItems.map((item) => (
          <div
            key={item.label}
            className="rounded-md border border-border bg-card px-2.5 py-2"
          >
            <div className="text-xs text-muted-foreground">{item.label}</div>
            <div
              className={`mt-0.5 truncate text-xs font-medium tabular-nums ${
                item.error ? 'text-error' : 'text-foreground'
              }`}
              title={item.value}
            >
              {item.value}
            </div>
          </div>
        ))}
      </div>

      {/* 失败原因 */}
      {record?.result.error && (() => {
        const localized = localizeSqlError(record.result.error, {
          language: i18n?.language,
          t,
        });
        return (
          <div className="rounded-md border border-error/40 bg-error/10 p-2.5 text-xs text-error">
            <div className="flex items-center gap-2 font-semibold">
              <span>{t('query.result.records.errorDetail', '错误信息')}</span>
              {localized.category && (
                <span className="rounded border border-error/30 bg-background/60 px-1.5 py-0.5 text-xs font-medium text-error">
                  {localized.category}
                </span>
              )}
            </div>
            <p className="mt-1 whitespace-pre-wrap break-words font-medium text-foreground">
              {localized.summary}
            </p>
            {localized.hint && (
              <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">
                {localized.hint}
              </p>
            )}
            {localized.matched && localized.rawMessage !== localized.summary && (
              <p className="mt-1.5 whitespace-pre-wrap break-words font-mono text-muted-foreground">
                {localized.rawMessage}
              </p>
            )}
          </div>
        );
      })()}

      {/* 执行 SQL（纯静态 colorize 高亮） */}
      {sql && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">
              {t('query.result.records.executedSql', '执行 SQL')}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 gap-1.5 text-xs"
              onClick={() => void handleCopySql()}
            >
              {copiedSql ? (
                <Check className="h-3.5 w-3.5 text-primary" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              <span>{t('query.result.records.copySql', '复制 SQL')}</span>
            </Button>
          </div>
          <SQLHighlight sql={sql} scrollable minHeight="96px" maxHeight="320px" />
        </div>
      )}
    </div>
  );
};

export default ExecutionOverviewView;
