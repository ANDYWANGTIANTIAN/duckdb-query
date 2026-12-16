import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ArrowUpRight,
  BarChart3,
  Check,
  Copy,
  FileCode2,
  FileDown,
  FilePlus2,
  FileText,
  GitCompareArrows,
  Loader2,
  Play,
  ShieldCheck,
  Undo2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SQLHighlight } from '@/components/SQLHighlight';
import type {
  ChartProposalItem,
  MarkdownPageActionItem,
  SqlEditProposalItem,
  SqlTabActionItem,
  UiRequestItem,
} from './aiTypes';

/** 统一的 SQL 卡片底部动作栏（复制 / 预览 Diff / 新建标签 / 在结果区运行）。 */
export function SqlCardActions({
  sql,
  onPreviewApply,
  previewLabel,
  onOpenInNewTab,
  newTabLabel,
  onRunInResultPanel,
  runLabel,
  showCopy = true,
}: {
  sql: string;
  onPreviewApply?: () => void;
  previewLabel?: string;
  onOpenInNewTab?: (sql: string) => void;
  newTabLabel?: string;
  onRunInResultPanel?: (sql: string) => void | Promise<void>;
  runLabel?: string;
  showCopy?: boolean;
}) {
  const { t } = useTranslation('common');
  const [copied, setCopied] = useState(false);

  if (!showCopy && !onPreviewApply && !onOpenInNewTab && !onRunInResultPanel) return null;

  const handleCopy = async () => {
    if (!sql) return;
    try {
      await navigator.clipboard?.writeText(sql);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border/70 bg-surface/50 px-2.5 py-1.5">
      {showCopy && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => void handleCopy()}
        >
          {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
          <span>
            {copied
              ? t('query.ai.copiedSql', '已复制')
              : t('query.ai.copySql', '复制 SQL')}
          </span>
        </Button>
      )}
      {onPreviewApply && previewLabel && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-xs text-primary-ink"
          onClick={onPreviewApply}
        >
          <GitCompareArrows className="h-3 w-3" />
          <span>{previewLabel}</span>
        </Button>
      )}
      {onOpenInNewTab && newTabLabel && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => onOpenInNewTab(sql)}
        >
          <FilePlus2 className="h-3 w-3" />
          <span>{newTabLabel}</span>
        </Button>
      )}
      {onRunInResultPanel && runLabel && (
        <Button
          type="button"
          variant="subtle"
          size="sm"
          className="h-6 gap-1 px-2 text-xs"
          onClick={() => void onRunInResultPanel(sql)}
        >
          <Play className="h-3 w-3" />
          <span>{runLabel}</span>
        </Button>
      )}
    </div>
  );
}

/** AI 直接创建/修改/执行 SQL 标签页后的交互卡片。 */
export function SqlTabActionCard({
  action,
  onFocusTab,
  onOpenDiff,
  onUndo,
  onRunSql,
}: {
  action: SqlTabActionItem;
  onFocusTab?: (tabId: string) => void;
  onOpenDiff?: (action: SqlTabActionItem) => void;
  onUndo?: (action: SqlTabActionItem) => void;
  onRunSql?: (action: SqlTabActionItem) => void;
}) {
  const { t } = useTranslation('common');
  const targetTabId = action.resolvedTabId ?? action.tab_id ?? undefined;
  const needsReview = action.validated === false || action.safe === false;

  const statusText = action.executed
    ? t('query.ai.sqlTabActionExecuted', '已执行')
    : action.operation === 'create'
      ? t('query.ai.sqlTabActionCreated', '已创建 SQL 页')
      : action.operation === 'update'
        ? t('query.ai.sqlTabActionUpdated', '已修改')
        : null;

  const canDiff = action.previousSql !== undefined && Boolean(onOpenDiff);
  const canUndo = action.previousSql !== undefined && !action.undone && Boolean(onUndo) && Boolean(targetTabId);

  return (
    <div
      data-testid={`sql-tab-action-${action.action_id}`}
      className="overflow-hidden rounded-xl border border-border bg-surface-elevated"
    >
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border/70 px-3 py-2">
        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-primary-ink" />
        <span className="truncate text-xs font-medium text-foreground">{action.title}</span>
        {statusText && (
          <span className="rounded-full border border-success-border bg-success-bg px-2 py-0.5 text-xs font-medium text-success">
            {statusText}
          </span>
        )}
        {needsReview && (
          <span className="inline-flex items-center gap-1 rounded-full border border-warning-border bg-warning-bg px-2 py-0.5 text-xs font-medium text-warning">
            <AlertTriangle className="h-3 w-3" />
            <span>{t('query.ai.sqlTabActionReviewRequired', '需确认后执行')}</span>
          </span>
        )}
        {action.undone && (
          <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {t('query.ai.sqlTabActionUndone', '已撤销修改')}
          </span>
        )}
      </div>

      {action.summary && (
        <p className="border-b border-border/50 px-3 py-1.5 text-xs text-muted-foreground">
          {action.summary}
        </p>
      )}

      {action.sql.trim() && (
        <div className="bg-background">
          <SQLHighlight
            sql={action.sql}
            compact
            scrollable
            minHeight="36px"
            maxHeight="200px"
            className="rounded-none border-0"
          />
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border/70 bg-surface/50 px-2.5 py-1.5">
        {onFocusTab && targetTabId && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => onFocusTab(targetTabId)}
          >
            <ArrowUpRight className="h-3 w-3" />
            <span>{t('query.ai.sqlTabActionFocus', '跳转标签页')}</span>
          </Button>
        )}
        {canDiff && onOpenDiff && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-xs text-primary-ink"
            onClick={() => onOpenDiff(action)}
          >
            <GitCompareArrows className="h-3 w-3" />
            <span>{t('query.ai.sqlTabActionDiff', '查看对比')}</span>
          </Button>
        )}
        {canUndo && onUndo && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => onUndo(action)}
          >
            <Undo2 className="h-3 w-3" />
            <span>{t('query.ai.sqlTabActionUndo', '撤销')}</span>
          </Button>
        )}
        {onRunSql && action.sql.trim() && (
          <Button
            type="button"
            variant="subtle"
            size="sm"
            className="h-6 gap-1 px-2 text-xs"
            onClick={() => onRunSql(action)}
          >
            <Play className="h-3 w-3" />
            <span>{t('query.ai.sqlTabActionRun', '执行')}</span>
          </Button>
        )}
      </div>
    </div>
  );
}

/** AI 创建/更新 Markdown 页面后的交互卡片。 */
export function MarkdownPageActionCard({
  action,
  onFocusTab,
  onExportMarkdown,
}: {
  action: MarkdownPageActionItem;
  onFocusTab?: (tabId: string) => void;
  onExportMarkdown: (title: string, content: string) => void | Promise<void>;
}) {
  const { t } = useTranslation('common');
  const targetTabId = action.resolvedTabId ?? action.tab_id ?? undefined;
  const statusText =
    action.operation === 'create'
      ? t('query.ai.markdownPageCreated', '已创建 Markdown 页')
      : t('query.ai.markdownPageUpdated', '已更新 Markdown 页');

  return (
    <div
      data-testid={`markdown-page-action-${action.action_id}`}
      className="overflow-hidden rounded-xl border border-border bg-surface-elevated"
    >
      <div className="flex flex-wrap items-center gap-1.5 px-3 py-2">
        <FileText className="h-3.5 w-3.5 shrink-0 text-info" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {action.title}
        </span>
        <span className="shrink-0 rounded-full border border-info-border bg-info-bg px-2 py-0.5 text-xs font-medium text-info">
          {statusText}
        </span>
      </div>

      {action.summary && (
        <p className="border-t border-border/50 px-3 py-1.5 text-xs text-muted-foreground">
          {action.summary}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border/70 bg-surface/50 px-2.5 py-1.5">
        {onFocusTab && targetTabId && (
          <Button
            type="button"
            variant="subtle"
            size="sm"
            className="h-6 gap-1 px-2 text-xs"
            onClick={() => onFocusTab(targetTabId)}
          >
            <ArrowUpRight className="h-3 w-3" />
            <span>{t('query.ai.markdownPageOpen', '打开页面')}</span>
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => void onExportMarkdown(action.title, action.content)}
        >
          <FileDown className="h-3 w-3" />
          <span>{t('query.ai.markdownPageExport', '导出 .md')}</span>
        </Button>
      </div>
    </div>
  );
}

/** 兼容既有 sql_edit_proposal 事件的 SQL 修改提案卡片。 */
export function SqlProposalCard({
  proposal,
  onPreviewApply,
  onOpenInNewTab,
  onRunInResultPanel,
}: {
  proposal: SqlEditProposalItem;
  onPreviewApply?: () => void;
  onOpenInNewTab?: (sql: string) => void;
  onRunInResultPanel?: (sql: string) => void | Promise<void>;
}) {
  const { t } = useTranslation('common');
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-background">
      <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-surface-elevated px-3 py-1.5 text-xs text-muted-foreground">
        <span className="truncate font-medium text-foreground">
          {proposal.summary || t('query.ai.previewChanges', '预览修改')}
        </span>
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-xs ${
            proposal.validated
              ? 'border border-success-border bg-success-bg text-success'
              : 'border border-warning-border bg-warning-bg text-warning'
          }`}
        >
          {proposal.validated
            ? t('query.ai.sqlValidated', '已校验')
            : t('query.ai.sqlUnvalidated', '待校验')}
        </span>
      </div>
      <SQLHighlight
        sql={proposal.sql}
        compact
        scrollable
        minHeight="36px"
        maxHeight="220px"
        className="rounded-none border-0"
      />
      <SqlCardActions
        sql={proposal.sql}
        onPreviewApply={onPreviewApply}
        previewLabel={
          proposal.target === 'selection'
            ? t('query.ai.applySelection', '应用到选区')
            : t('query.ai.previewChanges', '预览修改')
        }
        onOpenInNewTab={onOpenInNewTab}
        newTabLabel={t('query.ai.openInNewTab', '新建标签打开')}
        onRunInResultPanel={onRunInResultPanel}
        runLabel={t('query.ai.runInResultPanel', '在结果区运行')}
      />
    </div>
  );
}

/** 本次实际执行的 SQL 展示卡片。 */
export function ExecutedSqlCard({
  sql,
  sources,
  onPreviewApply,
  onOpenInNewTab,
  onRunInResultPanel,
}: {
  sql: string;
  sources: string[];
  onPreviewApply?: () => void;
  onOpenInNewTab?: (sql: string) => void;
  onRunInResultPanel?: (sql: string) => void | Promise<void>;
}) {
  const { t } = useTranslation('common');
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-background">
      <div className="flex items-center gap-1.5 border-b border-border/70 bg-surface-elevated px-3 py-1.5 text-xs text-muted-foreground">
        {sources.length > 1 && (
          <span className="inline-flex items-center gap-1 rounded-full border border-border-strong bg-surface px-2 py-0.5 text-foreground">
            {t('query.ai.crossSource', '跨源查询 · {{list}}', {
              list: sources.join(' × '),
            })}
          </span>
        )}
        <span className="ml-auto">{t('query.ai.sqlExecuted', '本次实际执行的查询')}</span>
      </div>
      <SQLHighlight
        sql={sql}
        compact
        scrollable
        minHeight="36px"
        maxHeight="220px"
        className="rounded-none border-0"
      />
      <SqlCardActions
        sql={sql}
        onPreviewApply={onPreviewApply}
        previewLabel={t('query.ai.previewChanges', '预览修改')}
        onOpenInNewTab={onOpenInNewTab}
        newTabLabel={t('query.ai.openInNewTab', '新建标签打开')}
        onRunInResultPanel={onRunInResultPanel}
        runLabel={t('query.ai.runInResultPanel', '在结果区运行')}
      />
    </div>
  );
}

/** 内嵌图表提案预览卡片（支持一键打开下方 ChartView）。 */
export function ChartProposalCard({
  proposal,
  onOpenChart,
}: {
  proposal: ChartProposalItem;
  onOpenChart?: (spec: Record<string, unknown>, queryId?: string) => void;
}) {
  const { t } = useTranslation('common');
  const { spec, query_id } = proposal;
  return (
    <div className="rounded-xl border border-border bg-surface-elevated p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-medium text-foreground">
          <BarChart3 className="h-3.5 w-3.5 text-primary-ink" />
          {t('query.ai.chartProposalTitle', 'AI 推荐图表')}
        </span>
        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs uppercase text-muted-foreground">
          {spec.type}
        </span>
      </div>
      <div className="mt-1.5 space-y-0.5 text-muted-foreground">
        {spec.x && (
          <div>
            X: <span className="font-mono text-foreground">{spec.x}</span>
          </div>
        )}
        {spec.y?.length > 0 && (
          <div>
            Y ({spec.agg}): <span className="font-mono text-foreground">{spec.y.join(', ')}</span>
          </div>
        )}
        {spec.reason && <p className="mt-1 text-muted-foreground">{spec.reason}</p>}
      </div>
      {onOpenChart && (
        <div className="mt-2.5 flex justify-end">
          <Button
            type="button"
            variant="subtle"
            size="sm"
            className="h-7 gap-1 px-2.5 text-xs"
            onClick={() =>
              onOpenChart(spec as unknown as Record<string, unknown>, query_id ?? undefined)
            }
          >
            <BarChart3 className="h-3.5 w-3.5" />
            <span>{t('query.ai.openInChartView', '在下方图表区打开')}</span>
          </Button>
        </div>
      )}
    </div>
  );
}

/** 交互式审批/输入卡片（用于 Extension ui_request，如 propose_save_table）。 */
export function UiRequestCard({
  request,
  onRespond,
}: {
  request: UiRequestItem;
  onRespond: (
    request: UiRequestItem,
    response: { confirmed?: boolean; value?: string; cancelled?: boolean },
  ) => Promise<void>;
}) {
  const { t } = useTranslation('common');
  const [inputValue, setInputValue] = useState('');
  const busy = request.status === 'submitting';
  const resolved = request.status !== 'pending' && request.status !== 'submitting';

  return (
    <div
      data-testid={`ui-request-${request.request_id}`}
      className="rounded-xl border border-border bg-surface-elevated p-3 text-xs"
    >
      <div className="flex items-center gap-1.5 font-medium text-foreground">
        <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-primary-ink" />
        <span>{request.title || t('query.ai.uiRequestConfirmTitle', '需要您的确认')}</span>
      </div>
      {request.message && (
        <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{request.message}</p>
      )}

      {!resolved && request.method === 'confirm' && (
        <div className="mt-2.5 flex items-center justify-end gap-1.5">
          <Button
            type="button"
            variant="subtle"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={busy}
            onClick={() => void onRespond(request, { confirmed: false, cancelled: true })}
          >
            {t('query.ai.uiRequestCancel', '取消')}
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={busy}
            onClick={() => void onRespond(request, { confirmed: true })}
          >
            {busy && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
            {t('query.ai.uiRequestConfirm', '确认')}
          </Button>
        </div>
      )}

      {!resolved && request.method === 'select' && (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {(request.options ?? []).map((opt) => (
            <Button
              key={opt}
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={busy}
              onClick={() => void onRespond(request, { value: opt })}
            >
              {opt}
            </Button>
          ))}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-muted-foreground"
            disabled={busy}
            onClick={() => void onRespond(request, { cancelled: true })}
          >
            {t('query.ai.uiRequestCancel', '取消')}
          </Button>
        </div>
      )}

      {!resolved && request.method === 'input' && (
        <div className="mt-2.5 flex items-center gap-1.5">
          <Input
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            className="h-7 text-xs"
            disabled={busy}
          />
          <Button
            type="button"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={busy || !inputValue.trim()}
            onClick={() => void onRespond(request, { value: inputValue.trim() })}
          >
            {t('query.ai.uiRequestSubmit', '提交')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-muted-foreground"
            disabled={busy}
            onClick={() => void onRespond(request, { cancelled: true })}
          >
            {t('query.ai.uiRequestCancel', '取消')}
          </Button>
        </div>
      )}

      {resolved && (
        <div className="mt-2 flex items-center gap-1 text-xs text-muted-foreground">
          <Check className="h-3 w-3 text-success" />
          <span>
            {request.status === 'confirmed'
              ? t('query.ai.uiRequestConfirmed', '已确认')
              : request.status === 'cancelled'
                ? t('query.ai.uiRequestCancelled', '已取消')
                : t('query.ai.uiRequestSubmitted', '已提交')}
            {request.submittedValue ? `: ${request.submittedValue}` : ''}
          </span>
        </div>
      )}
    </div>
  );
}
