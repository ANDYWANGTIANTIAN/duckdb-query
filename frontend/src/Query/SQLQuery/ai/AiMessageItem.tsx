import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Check,
  CircleAlert,
  Copy,
  Database,
  FileText,
  Loader2,
  Table2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SQLHighlight } from '@/components/SQLHighlight';
import type { AgentSelectionContext } from '@/api';
import { AiThinkingBlock } from './AiThinkingBlock';
import { AiToolSteps } from './AiToolSteps';
import {
  ChartProposalCard,
  ExecutedSqlCard,
  MarkdownPageActionCard,
  SqlCardActions,
  SqlProposalCard,
  SqlTabActionCard,
  UiRequestCard,
} from './AiActionCards';
import type {
  DrawerMsg,
  SqlInsertOptions,
  SqlTabActionItem,
  UiRequestItem,
} from './aiTypes';

export interface AiMessageItemProps {
  message: DrawerMsg;
  isStreaming: boolean;
  effectiveSelection: AgentSelectionContext | null;
  sqlSources: (sql: string) => string[];
  onInsertSQL?: (sql: string, options?: SqlInsertOptions) => void;
  onOpenInNewTab?: (sql: string) => void;
  onRunInResultPanel?: (sql: string) => void | Promise<void>;
  onOpenChart?: (spec: Record<string, unknown>, queryId?: string) => void;
  onFocusTab?: (tabId: string) => void;
  onOpenSqlDiff?: (action: SqlTabActionItem) => void;
  onUndoSqlAction?: (action: SqlTabActionItem) => void;
  onRunSqlAction?: (action: SqlTabActionItem) => void;
  onExportMarkdown: (title: string, content: string) => void | Promise<void>;
  onOpenReplyAsMarkdown?: (content: string) => void;
  onRespondUiRequest: (
    request: UiRequestItem,
    response: { confirmed?: boolean; value?: string; cancelled?: boolean },
  ) => Promise<void>;
}

/** assistant 文本按 Markdown 渲染；代码块使用 SQLHighlight（colorize 静态着色）并带快捷按钮。 */
function AssistantMarkdown({
  content,
  onInsertSQL,
  onOpenInNewTab,
  onRunInResultPanel,
  insertLabel,
  newTabLabel,
  runLabel,
}: {
  content: string;
  onInsertSQL?: (sql: string) => void;
  onOpenInNewTab?: (sql: string) => void;
  onRunInResultPanel?: (sql: string) => void | Promise<void>;
  insertLabel: string;
  newTabLabel: string;
  runLabel: string;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        h1: ({ node: _n, ...p }) => (
          <h3 className="mb-1.5 mt-3 text-sm font-semibold text-foreground first:mt-0" {...p} />
        ),
        h2: ({ node: _n, ...p }) => (
          <h3 className="mb-1.5 mt-2.5 text-sm font-semibold text-foreground first:mt-0" {...p} />
        ),
        h3: ({ node: _n, ...p }) => (
          <h4 className="mb-1 mt-2 text-sm font-medium text-foreground first:mt-0" {...p} />
        ),
        p: ({ node: _n, ...p }) => <p className="my-1.5 leading-relaxed first:mt-0 last:mb-0" {...p} />,
        ul: ({ node: _n, ...p }) => <ul className="my-1.5 list-disc space-y-1 pl-5" {...p} />,
        ol: ({ node: _n, ...p }) => <ol className="my-1.5 list-decimal space-y-1 pl-5" {...p} />,
        strong: ({ node: _n, ...p }) => <strong className="font-semibold text-foreground" {...p} />,
        a: ({ node: _n, ...p }) => (
          <a
            className="text-primary-ink underline underline-offset-2 hover:opacity-80"
            target="_blank"
            rel="noreferrer"
            {...p}
          />
        ),
        hr: () => <hr className="my-3 border-border" />,
        blockquote: ({ node: _n, ...p }) => (
          <blockquote
            className="my-2 border-l-2 border-border-strong pl-3 text-muted-foreground"
            {...p}
          />
        ),
        table: ({ node: _n, ...p }) => (
          <div className="my-2 overflow-x-auto rounded-lg border border-border">
            <table className="w-max min-w-full border-collapse text-xs" {...p} />
          </div>
        ),
        th: ({ node: _n, ...p }) => (
          <th
            className="whitespace-nowrap border-b border-border bg-surface-elevated px-2.5 py-1.5 text-left font-medium text-foreground"
            {...p}
          />
        ),
        td: ({ node: _n, ...p }) => (
          <td className="whitespace-nowrap border-b border-border/60 px-2.5 py-1.5" {...p} />
        ),
        pre: ({ children }) => <>{children}</>,
        code: ({ node: _n, className, children, ...rest }) => {
          const isBlock = /language-/.test(className || '');
          const text = String(children).replace(/\n$/, '');
          if (!isBlock) {
            return (
              <code
                className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground"
                {...rest}
              >
                {children}
              </code>
            );
          }
          const isSqlFence = /language-(sql|duckdb|postgres|postgresql|mysql|sqlite)/i.test(
            className || '',
          );
          if (!isSqlFence) {
            return (
              <pre className="my-2 overflow-x-auto rounded-lg border border-border bg-background p-3 font-mono text-xs leading-relaxed text-foreground">
                <code>{text}</code>
              </pre>
            );
          }
          return (
            <div className="my-2 overflow-hidden rounded-xl border border-border bg-background">
              <SQLHighlight
                sql={text}
                compact
                scrollable
                minHeight="36px"
                maxHeight="220px"
                className="rounded-none border-0"
              />
              <SqlCardActions
                sql={text}
                onPreviewApply={onInsertSQL ? () => onInsertSQL(text) : undefined}
                previewLabel={insertLabel}
                onOpenInNewTab={onOpenInNewTab}
                newTabLabel={newTabLabel}
                onRunInResultPanel={onRunInResultPanel}
                runLabel={runLabel}
              />
            </div>
          );
        },
      }}
    >
      {content}
    </ReactMarkdown>
  );
}

/** 单条对话消息：用户为紧凑卡片，助手为无外框扁平布局避免嵌套边框堆叠。 */
export function AiMessageItem({
  message,
  isStreaming,
  effectiveSelection,
  sqlSources,
  onInsertSQL,
  onOpenInNewTab,
  onRunInResultPanel,
  onOpenChart,
  onFocusTab,
  onOpenSqlDiff,
  onUndoSqlAction,
  onRunSqlAction,
  onExportMarkdown,
  onOpenReplyAsMarkdown,
  onRespondUiRequest,
}: AiMessageItemProps) {
  const { t } = useTranslation('common');
  const [copiedReply, setCopiedReply] = useState(false);

  const handleCopyReply = async () => {
    if (!message.content) return;
    try {
      await navigator.clipboard?.writeText(message.content);
      setCopiedReply(true);
      window.setTimeout(() => setCopiedReply(false), 1500);
    } catch {
      // Ignore clipboard failures
    }
  };

  if (message.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="min-w-0 max-w-full wrap-anywhere rounded-xl border border-border/70 bg-surface-elevated px-3.5 py-2.5 text-sm text-foreground">
          {!!message.referencedTables?.length && (
            <div className="mb-1.5 flex flex-wrap items-center gap-1">
              {message.referencedTables.map((tb) => (
                <span
                  key={tb.ref}
                  title={tb.ref}
                  className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-background px-1.5 py-0.5 text-xs text-muted-foreground"
                >
                  {tb.source === 'external' ? (
                    <Database className="h-3 w-3 shrink-0 text-info" />
                  ) : (
                    <Table2 className="h-3 w-3 shrink-0 text-primary-ink" />
                  )}
                  <span className="truncate font-mono text-foreground">{tb.display || tb.ref}</span>
                </span>
              ))}
            </div>
          )}
          <p className="whitespace-pre-wrap leading-relaxed">{message.content}</p>
        </div>
      </div>
    );
  }

  const stepsCount = message.steps?.length ?? 0;
  const stepsDoneTitle =
    stepsCount === 1
      ? t('query.ai.agentStepsOne', '已调用 1 个工具')
      : t('query.ai.agentStepsCount', '已调用 {{count}} 个工具', { count: stepsCount });

  const hasContent = Boolean(message.content.trim());
  const showReplyActions = !isStreaming && !message.failed && hasContent;
  const hasAnyVisual =
    hasContent ||
    Boolean(message.thinking) ||
    stepsCount > 0 ||
    Boolean(message.uiRequests?.length) ||
    Boolean(message.sqlTabActions?.length) ||
    Boolean(message.markdownPageActions?.length) ||
    Boolean(message.sqlProposals?.length) ||
    Boolean(message.chartProposals?.length) ||
    Boolean(message.sql);

  return (
    <div className="min-w-0 max-w-full wrap-anywhere space-y-2.5 text-sm text-foreground">
      {message.thinking && (
        <AiThinkingBlock
          thinking={message.thinking}
          streaming={isStreaming}
          title={t('query.ai.thinking', '思考过程')}
          runningTitle={t('query.ai.thinkingRunning', '正在思考…')}
        />
      )}

      {stepsCount > 0 && (
        <AiToolSteps
          steps={message.steps || []}
          streaming={isStreaming}
          runningTitle={t('query.ai.agentStepsRunning', '正在探查数据…')}
          doneTitle={stepsDoneTitle}
        />
      )}

      {message.content ? (
        message.failed ? (
          <div className="flex items-start gap-2 rounded-lg border border-error-border bg-error-bg px-3 py-2 text-xs text-error">
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="leading-relaxed">{message.content}</span>
          </div>
        ) : (
          <div className="min-w-0 max-w-full wrap-anywhere">
            <AssistantMarkdown
              content={message.content}
              onInsertSQL={onInsertSQL ? (sql) => onInsertSQL(sql) : undefined}
              onOpenInNewTab={onOpenInNewTab}
              onRunInResultPanel={onRunInResultPanel}
              insertLabel={t('query.ai.previewChanges', '预览修改')}
              newTabLabel={t('query.ai.openInNewTab', '新建标签打开')}
              runLabel={t('query.ai.runInResultPanel', '在结果区运行')}
            />
          </div>
        )
      ) : (
        !hasAnyVisual && (
          <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-primary-ink" />
            <span>{t('query.ai.thinkingRunning', '正在思考…')}</span>
          </div>
        )
      )}

      {/* Extension UI 交互确认卡片 */}
      {!!message.uiRequests?.length &&
        message.uiRequests.map((req) => (
          <UiRequestCard
            key={req.request_id}
            request={req}
            onRespond={onRespondUiRequest}
          />
        ))}

      {/* SQL 标签页直接操作卡片 */}
      {!!message.sqlTabActions?.length &&
        message.sqlTabActions.map((action) => (
          <SqlTabActionCard
            key={action.action_id}
            action={action}
            onFocusTab={onFocusTab}
            onOpenDiff={onOpenSqlDiff}
            onUndo={onUndoSqlAction}
            onRunSql={onRunSqlAction}
          />
        ))}

      {/* Markdown 页面操作卡片 */}
      {!!message.markdownPageActions?.length &&
        message.markdownPageActions.map((action) => (
          <MarkdownPageActionCard
            key={action.action_id}
            action={action}
            onFocusTab={onFocusTab}
            onExportMarkdown={onExportMarkdown}
          />
        ))}

      {/* 兼容旧版 SQL 编辑提案卡片 */}
      {!!message.sqlProposals?.length &&
        message.sqlProposals.map((proposal) => (
          <SqlProposalCard
            key={proposal.proposal_id}
            proposal={proposal}
            onPreviewApply={
              onInsertSQL
                ? () =>
                    onInsertSQL(proposal.sql, {
                      target: proposal.target,
                      selection: effectiveSelection,
                      summary: proposal.summary,
                    })
                : undefined
            }
            onOpenInNewTab={onOpenInNewTab}
            onRunInResultPanel={onRunInResultPanel}
          />
        ))}

      {/* 内嵌图表提案卡片 */}
      {!!message.chartProposals?.length &&
        message.chartProposals.map((cp, idx) => (
          <ChartProposalCard
            key={`${cp.query_id ?? 'chart'}-${idx}`}
            proposal={cp}
            onOpenChart={onOpenChart}
          />
        ))}

      {/* 本次实际执行的 SQL */}
      {message.sql && (
        <ExecutedSqlCard
          sql={message.sql}
          sources={sqlSources(message.sql)}
          onPreviewApply={onInsertSQL ? () => onInsertSQL(message.sql!) : undefined}
          onOpenInNewTab={onOpenInNewTab}
          onRunInResultPanel={onRunInResultPanel}
        />
      )}

      {/* 依据表徽标 */}
      {!!message.evidence?.length && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span>{t('query.ai.evidence', '依据')}:</span>
          {message.evidence.map((id) => {
            const remote = id.includes('.');
            return (
              <span
                key={id}
                className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background px-1.5 py-0.5 font-mono text-xs text-foreground"
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    remote ? 'bg-info' : 'bg-foreground'
                  }`}
                />
                {id}
              </span>
            );
          })}
        </div>
      )}

      {/* 回复底部轻量动作栏：复制 + 生成 Markdown 页面 */}
      {showReplyActions && (
        <div className="flex flex-wrap items-center gap-1 pt-0.5">
          <Button
            type="button"
            variant="quiet"
            size="sm"
            className="h-6 gap-1 px-2 text-xs"
            onClick={() => void handleCopyReply()}
          >
            {copiedReply ? (
              <Check className="h-3 w-3 text-success" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            <span>
              {copiedReply
                ? t('query.ai.copiedReply', '已复制')
                : t('query.ai.copyReply', '复制')}
            </span>
          </Button>
          {onOpenReplyAsMarkdown && (
            <Button
              type="button"
              variant="quiet"
              size="sm"
              className="h-6 gap-1 px-2 text-xs"
              onClick={() => onOpenReplyAsMarkdown(message.content)}
            >
              <FileText className="h-3 w-3" />
              <span>{t('query.ai.openAsMarkdownPage', '生成 Markdown 页面')}</span>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
