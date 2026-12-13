import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, CheckCircle2, Copy, Loader2, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { ResultTabEntry } from '@/types/queryWorkspace';
import { showErrorToast, showSuccessToast } from '@/utils/toastHelpers';
import { localizeSqlError } from '@/utils/sqlErrorLocalizer';
import {
  formatRecordDuration,
  formatRecordTimestamp,
  type ActiveExecutionRecord,
} from './ExecutionRecordsList';

export interface ExecutionLogViewProps {
  record: ResultTabEntry | null;
  activeExecution?: ActiveExecutionRecord | null;
}

export const ExecutionLogView: React.FC<ExecutionLogViewProps> = ({
  record,
  activeExecution = null,
}) => {
  const { t, i18n } = useTranslation('common');
  const [copied, setCopied] = useState(false);

  const isRunning = Boolean((!record && activeExecution) || record?.result.loading);
  const isError = Boolean(record && (record.status === 'error' || record.result.error));
  const durationText = formatRecordDuration(record?.result.execTime);

  const logLines = useMemo(() => {
    if (record?.logs && record.logs.length > 0) {
      return record.logs;
    }
    if (record) {
      const lines: string[] = [];
      const startLabel = formatRecordTimestamp(record.startedAt);
      if (startLabel) {
        lines.push(`[${startLabel}] ${t('query.result.records.logStarted', '开始执行')} [${record.query.source.type}]`);
      }
      if (record.query.sql) {
        lines.push(`SQL: ${record.query.sql.trim()}`);
      }
      if (record.result.error) {
        const endLabel = formatRecordTimestamp(record.finishedAt);
        lines.push(
          `${endLabel ? `[${endLabel}] ` : ''}${t('query.result.records.logFailed', {
            message: record.result.error.message,
            defaultValue: '执行失败：{{message}}',
          })}`
        );
      } else if (!record.result.loading) {
        const endLabel = formatRecordTimestamp(record.finishedAt);
        lines.push(
          `${endLabel ? `[${endLabel}] ` : ''}${t('query.result.records.logSucceeded', {
            count: record.result.data?.length ?? 0,
            duration: record.result.execTime ?? 0,
            defaultValue: '执行成功：返回 {{count}} 行，耗时 {{duration}} ms',
          })}`
        );
      }
      return lines;
    }
    if (activeExecution) {
      const startLabel = formatRecordTimestamp(activeExecution.startedAt);
      const batchTag = activeExecution.batch
        ? ` (${activeExecution.batch.statementIndex}/${activeExecution.batch.statementTotal})`
        : '';
      return [
        `[${startLabel}] ${t('query.result.records.logStarted', '开始执行')}${batchTag}`,
        `SQL: ${activeExecution.sql.trim()}`,
      ];
    }
    return [];
  }, [activeExecution, record, t]);

  if (!record && !activeExecution) {
    return (
      <div className="flex h-full items-center justify-center bg-background p-4 text-xs text-muted-foreground">
        {t('query.result.records.noRecord', '暂无运行记录')}
      </div>
    );
  }

  const handleCopyLogs = async () => {
    if (logLines.length === 0) return;
    try {
      await navigator.clipboard.writeText(logLines.join('\n'));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
      showSuccessToast(
        t,
        'COPY_LOGS',
        t('query.result.records.copyLogsSuccess', '已复制运行日志')
      );
    } catch (err) {
      showErrorToast(t, err as Error, t('dataSource.copyFailed', '复制失败'));
    }
  };

  return (
    <div
      data-testid="execution-log-view"
      className="flex h-full flex-col overflow-hidden bg-background"
    >
      {/* 状态摘要栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-surface px-3 py-2">
        <div className="flex items-center gap-2 text-xs">
          {isRunning ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin text-primary" />
              <span className="font-medium text-primary">
                {t('query.result.records.running', '运行中')}
              </span>
            </>
          ) : isError ? (
            <>
              <XCircle className="h-4 w-4 text-error" />
              <span className="font-medium text-error">
                {t('query.result.records.failed', '失败')}
              </span>
            </>
          ) : (
            <>
              <CheckCircle2 className="h-4 w-4 text-success" />
              <span className="font-medium text-success">
                {t('query.result.records.succeeded', '执行成功')}
              </span>
            </>
          )}
          {durationText && (
            <span className="text-muted-foreground tabular-nums">({durationText})</span>
          )}
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 gap-1.5 text-xs"
          onClick={() => void handleCopyLogs()}
          disabled={logLines.length === 0}
        >
          {copied ? (
            <Check className="h-3.5 w-3.5 text-primary" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
          <span>{t('query.result.records.copyLogs', '复制日志')}</span>
        </Button>
      </div>

      {/* 日志内容区 */}
      <div className="min-h-0 flex-1 overflow-y-auto p-3 space-y-3">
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

        {logLines.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t('query.result.records.noLogs', '暂无执行日志')}
          </p>
        ) : (
          <pre className="whitespace-pre-wrap break-all rounded-md border border-border bg-card p-3 font-mono text-xs leading-relaxed text-foreground">
            {logLines.join('\n')}
          </pre>
        )}
      </div>
    </div>
  );
};

export default ExecutionLogView;
