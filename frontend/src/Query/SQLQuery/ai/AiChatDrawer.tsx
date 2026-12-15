import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { QueryClientContext } from '@tanstack/react-query';
import {
  Send,
  X,
  MessageSquarePlus,
  Loader2,
  Sparkles,
  User,
  BookOpen,
  Wand2,
  Square,
  Check,
  CircleAlert,
  ChevronRight,
  Plus,
  Database,
  History,
  GitFork,
  Trash2,
  FileDown,
  Play,
  FilePlus2,
  GitCompareArrows,
  BarChart3,
  ShieldCheck,
  Brain,
  SlidersHorizontal,
  Settings,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SQLHighlight } from '@/components/SQLHighlight';
import { showErrorToast } from '@/utils/toastHelpers';
import { invalidateAfterTableCreate } from '@/utils/cacheInvalidation';
import {
  deleteAiSession,
  forkAiSession,
  getAiSession,
  listAiSessions,
  listAiSkills,
  listDatabaseConnections,
  sendAgentUiResponse,
  streamAgent,
  type AgentChartSpec,
  type AgentEvent,
  type AgentLastExecutionContext,
  type AgentMessage,
  type AgentSelectionContext,
  type AiSessionSummary,
  type AiSkillItem,
  type DataQaResult,
} from '@/api';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  addCandidateToScope,
  buildAgentScopeContext,
  connectionEntry,
  localEntry,
  loadScopeCandidates,
  loadSourceTables,
  quotaBySource,
  removeTableFromScope,
  scopeChipLabel,
  setSourceMode,
  sqlSourcesFrom,
  toggleTableInScope,
  LOCAL_SOURCE_ID,
  type ConnectionLite,
  type ScopeCandidate,
  type ScopeEntry,
} from './agentScope';
import { ScopeSourceRow } from './ScopeSourceRow';
import { useAiDock } from './aiDockContext';
import { agentChatBus, useAgentChatBus } from './agentChatBus';

/** 工具栏「对话」开关按钮，样式与 解释/格式化/收藏 统一。 */
export function ChatToggleButton({
  active,
  onClick,
}: {
  active: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation('common');
  return (
    <Button
      variant="quiet"
      size="sm"
      onClick={onClick}
      title={t('query.ai.chat', '数据助手对话')}
      aria-label={t('query.ai.chat', '数据助手对话')}
      aria-pressed={active}
      className={active ? 'bg-muted text-foreground' : undefined}
    >
      <Sparkles className="h-3.5 w-3.5" />
      <span className="hidden @sm:inline">{t('query.ai.assistant', 'AI 助手')}</span>
    </Button>
  );
}

export interface SqlInsertOptions {
  target?: 'full' | 'selection' | 'new_tab';
  selection?: AgentSelectionContext | null;
  summary?: string;
}

export interface AiChatDrawerProps {
  open: boolean;
  onClose: () => void;
  /** 选中表名，作为 schema 上下文 */
  selectedTables: string[];
  /** 联邦表所属外部库；后端据此 ATTACH 后才能取到远端表结构 */
  attachDatabases?: { alias: string; connectionId: string }[];
  /** 把 assistant 给出的 SQL 插入编辑器；可视化构建面板(JOIN/集合/透视)无编辑器时可不传 */
  onInsertSQL?: (sql: string, options?: SqlInsertOptions) => void;
  /** 在新建 SQL 标签中打开 SQL */
  onOpenInNewTab?: (sql: string) => void;
  /** 直接在下方结果区运行 SQL（进入运行记录 / DataGrid / ChartView / 财务级 Excel 导出） */
  onRunInResultPanel?: (sql: string) => void | Promise<void>;
  /** 在下方图表区打开 AI 推荐的图表 */
  onOpenChart?: (spec: Record<string, unknown>, queryId?: string) => void;
  /** 当前编辑器/面板生成的 SQL，用于「解释/优化」快捷动作 */
  currentSql?: string;
  /** 当前编辑器选区 SQL 与行列坐标 */
  currentSelection?: AgentSelectionContext | null;
  /** 最近一次执行摘要（成功样例或报错） */
  lastExecution?: AgentLastExecutionContext | null;
  /** AI 模型是否已完成配置（未配置时仍可展开右侧栏并展示一键去设置引导） */
  configured?: boolean;
  /** 跳转到「设置 → AI / 模型」 */
  onOpenAiSettings?: () => void;
  locale?: 'zh' | 'en';
}

interface AgentStep {
  id: string;
  tool: string;
  summary: string;
  running: boolean;
  ok?: boolean;
}

interface SqlEditProposalItem {
  proposal_id: string;
  target: 'selection' | 'full' | 'new_tab';
  sql: string;
  summary: string;
  validated: boolean;
}

interface ChartProposalItem {
  spec: AgentChartSpec;
  query_id?: string | null;
}

interface UiRequestItem {
  run_id: string;
  request_id: string;
  method: 'confirm' | 'select' | 'input';
  title: string;
  message: string;
  options?: string[];
  payload?: Record<string, unknown>;
  status: 'pending' | 'submitting' | 'confirmed' | 'cancelled' | 'submitted';
  submittedValue?: string;
}

/** 抽屉内部消息:在 ChatMessage 之上叠加智能体轨迹(不回传后端)。 */
interface DrawerMsg {
  role: 'user' | 'assistant';
  content: string;
  thinking?: string;
  steps?: AgentStep[];
  sql?: string | null;
  sqlProposals?: SqlEditProposalItem[];
  chartProposals?: ChartProposalItem[];
  uiRequests?: UiRequestItem[];
  evidence?: string[];
  failed?: boolean;
  /** 本轮实际作用域快照:回答隔天再看也说得清数据来自哪个库 */
  scope?: { label: string; kind: 'local' | 'connection' }[];
  /** 拒答里点名的范围外表:渲染成「加入该表并重问」按钮 */
  missingTables?: string[];
  /** 触发本轮的问题,供「加入并重问」原样重发 */
  question?: string;
}

/** 生成可审计分析底稿 Markdown（纯函数，便于单测）。 */
export function buildAuditWorkpaperMarkdown(
  messages: DrawerMsg[],
  meta?: { title?: string; generatedAt?: string },
): string {
  const title = meta?.title || 'CPA Audit Analysis Workpaper';
  const generatedAt = meta?.generatedAt || new Date().toISOString();
  const lines: string[] = [
    `# ${title}`,
    '',
    `- Generated At: ${generatedAt}`,
    '',
  ];

  let turn = 0;
  for (const msg of messages) {
    if (msg.role === 'user') {
      turn += 1;
      lines.push(`## Turn ${turn} — Question`, '', msg.content.trim(), '');
      continue;
    }
    lines.push(`### Turn ${turn || 1} — Analysis & Conclusion`, '');
    if (msg.scope?.length) {
      lines.push(
        `**Data Scope**: ${msg.scope.map((s) => s.label).join(', ')}`,
        '',
      );
    }
    if (msg.content.trim()) {
      lines.push(msg.content.trim(), '');
    }
    if (msg.steps?.length) {
      lines.push('#### Executed Tool Steps', '');
      for (const step of msg.steps) {
        const status = step.running ? 'running' : step.ok ? 'ok' : 'error';
        lines.push(`- \`${step.tool}\` (${status}): ${step.summary}`);
      }
      lines.push('');
    }
    if (msg.sql?.trim()) {
      lines.push('#### Executed SQL', '', '```sql', msg.sql.trim(), '```', '');
    }
    if (msg.sqlProposals?.length) {
      lines.push('#### Proposed SQL Edits', '');
      for (const proposal of msg.sqlProposals) {
        if (proposal.summary) {
          lines.push(`- ${proposal.summary}`);
        }
        lines.push('```sql', proposal.sql.trim(), '```', '');
      }
    }
    if (msg.evidence?.length) {
      lines.push(
        `#### Evidence Tables & References`,
        '',
        msg.evidence.map((ev) => `- \`${ev}\``).join('\n'),
        '',
      );
    }
  }
  return lines.join('\n').trim() + '\n';
}

/** 本轮作用域小卡:把"这次查了哪些库"变成可审计的事实。 */
function ScopeCard({ scope, label }: { scope: DrawerMsg['scope']; label: string }) {
  if (!scope?.length) return null;
  return (
    <div className="mb-1.5 flex flex-wrap items-center gap-1.5 rounded border border-border/60 bg-background/40 px-2 py-1 text-xs text-muted-foreground">
      <span>{label}</span>
      {scope.map((s) => (
        <span key={s.label} className="inline-flex items-center gap-1 text-foreground">
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              s.kind === 'local' ? 'bg-foreground' : 'bg-info'
            }`}
          />
          {s.label}
        </span>
      ))}
    </div>
  );
}

/** 统一的 SQL 卡片底部三按钮（预览 Diff / 新建标签 / 在结果区运行）。 */
function SqlCardActions({
  sql,
  onPreviewApply,
  previewLabel,
  onOpenInNewTab,
  newTabLabel,
  onRunInResultPanel,
  runLabel,
}: {
  sql: string;
  onPreviewApply?: () => void;
  previewLabel: string;
  onOpenInNewTab?: (sql: string) => void;
  newTabLabel: string;
  onRunInResultPanel?: (sql: string) => void | Promise<void>;
  runLabel: string;
}) {
  if (!onPreviewApply && !onOpenInNewTab && !onRunInResultPanel) return null;
  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border px-2 py-1.5">
      {onPreviewApply && (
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
      {onOpenInNewTab && (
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
      {onRunInResultPanel && (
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

/** 可折叠的思考过程块（消费 thinking_delta）。 */
function ThinkingBlock({
  thinking,
  streaming,
  title,
  runningTitle,
}: {
  thinking: string;
  streaming: boolean;
  title: string;
  runningTitle: string;
}) {
  const [open, setOpen] = useState(streaming);
  const prevStreaming = useRef(streaming);
  useEffect(() => {
    if (streaming) setOpen(true);
    else if (prevStreaming.current) setOpen(false);
    prevStreaming.current = streaming;
  }, [streaming]);

  if (!thinking) return null;
  return (
    <div className="mb-1.5 rounded border border-border/60 bg-background/60">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        <Brain className="h-3 w-3 shrink-0 text-primary-ink" />
        <ChevronRight
          className={`h-3 w-3 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
        />
        <span className="truncate">{streaming ? runningTitle : title}</span>
      </button>
      {open && (
        <div className="max-h-40 overflow-auto border-t border-border/60 px-2 py-1.5 text-xs whitespace-pre-wrap text-muted-foreground">
          {thinking}
        </div>
      )}
    </div>
  );
}

/** assistant 文本按 Markdown 渲染；代码块使用 SQLHighlight（colorize 静态着色）并带三动作按钮。 */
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
        h1: ({ node: _n, ...p }) => <h3 className="mb-1 mt-2 text-sm font-semibold" {...p} />,
        h2: ({ node: _n, ...p }) => <h3 className="mb-1 mt-2 text-sm font-semibold" {...p} />,
        h3: ({ node: _n, ...p }) => <h3 className="mb-1 mt-2 text-sm font-semibold" {...p} />,
        p: ({ node: _n, ...p }) => <p className="my-1 leading-relaxed" {...p} />,
        ul: ({ node: _n, ...p }) => <ul className="my-1 list-disc space-y-0.5 pl-5" {...p} />,
        ol: ({ node: _n, ...p }) => <ol className="my-1 list-decimal space-y-0.5 pl-5" {...p} />,
        strong: ({ node: _n, ...p }) => <strong className="font-semibold" {...p} />,
        a: ({ node: _n, ...p }) => (
          <a className="text-primary-ink underline underline-offset-2" target="_blank" rel="noreferrer" {...p} />
        ),
        hr: () => <hr className="my-2 border-border" />,
        blockquote: ({ node: _n, ...p }) => (
          <blockquote className="border-l-2 border-border pl-2 text-muted-foreground" {...p} />
        ),
        // 跨源结果常是 4 列以上,抽屉再宽也可能放不下:表格自身按内容取宽,由外层横向滚动,
        // 否则列会被挤成竖排(实测 420px 抽屉必现)。
        table: ({ node: _n, ...p }) => (
          <div className="my-1 overflow-x-auto rounded border border-border">
            <table className="w-max min-w-full border-collapse text-xs" {...p} />
          </div>
        ),
        th: ({ node: _n, ...p }) => (
          <th
            className="whitespace-nowrap border-b border-border bg-muted/40 px-2 py-1 text-left font-medium"
            {...p}
          />
        ),
        td: ({ node: _n, ...p }) => (
          <td className="whitespace-nowrap border-b border-border/60 px-2 py-1" {...p} />
        ),
        pre: ({ children }) => <>{children}</>,
        code: ({ node: _n, className, children, ...rest }) => {
          const isBlock = /language-/.test(className || '');
          const text = String(children).replace(/\n$/, '');
          if (!isBlock) {
            return (
              <code className="rounded bg-background px-1 py-0.5 text-xs" {...rest}>
                {children}
              </code>
            );
          }
          return (
            <div className="my-1.5 overflow-hidden rounded-md border border-border bg-background">
              <SQLHighlight
                sql={text}
                compact
                scrollable
                minHeight="36px"
                maxHeight="220px"
                className="border-0 rounded-none"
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

/** 智能体探查过程步骤条:运行中展开显示当前轨迹,答案到达后自动折叠成"使用了 N 个工具"摘要
 * (向 Claude 看齐);点击标题可再展开查看 search/inspect/run_query 明细。 */
function AgentSteps({
  steps,
  streaming,
  runningTitle,
  doneTitle,
}: {
  steps: AgentStep[];
  streaming: boolean;
  runningTitle: string;
  doneTitle: string;
}) {
  const [open, setOpen] = useState(streaming);
  const prevStreaming = useRef(streaming);
  useEffect(() => {
    if (streaming) setOpen(true);
    else if (prevStreaming.current) setOpen(false);
    prevStreaming.current = streaming;
  }, [streaming]);

  if (!steps.length) return null;
  return (
    <div className="mb-1.5 rounded border border-border/60 bg-background/60">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        {streaming ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-primary-ink" />
        ) : (
          <ChevronRight
            className={`h-3 w-3 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
          />
        )}
        <span className="truncate">{streaming ? runningTitle : doneTitle}</span>
      </button>
      {open && (
        <div className="space-y-0.5 px-2 pb-1.5">
          {steps.map((s) => (
            <div key={s.id} className="flex items-center gap-1.5 text-xs">
              {s.running ? (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-primary-ink" />
              ) : s.ok ? (
                <Check className="h-3 w-3 shrink-0 text-success" />
              ) : (
                <CircleAlert className="h-3 w-3 shrink-0 text-destructive" />
              )}
              <span className="font-mono text-muted-foreground">{s.tool}</span>
              <span className="truncate text-muted-foreground/80">{s.summary}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 交互式审批/输入卡片（用于 Extension ui_request，如 propose_save_table）。 */
function UiRequestCard({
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
      className="my-2 rounded-md border border-border bg-background p-2.5 text-xs"
    >
      <div className="flex items-center gap-1.5 font-medium text-foreground">
        <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-primary-ink" />
        <span>{request.title || t('query.ai.uiRequestConfirmTitle', '需要确认操作')}</span>
      </div>
      {request.message && (
        <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{request.message}</p>
      )}

      {!resolved && request.method === 'confirm' && (
        <div className="mt-2 flex items-center justify-end gap-1.5">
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
        <div className="mt-2 flex flex-wrap gap-1.5">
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
        <div className="mt-2 flex items-center gap-1.5">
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
            className="h-7 px-2 text-xs"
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

/** 内嵌图表提案预览卡片（支持一键打开下方 ChartView）。 */
function ChartProposalCard({
  proposal,
  onOpenChart,
}: {
  proposal: ChartProposalItem;
  onOpenChart?: (spec: Record<string, unknown>, queryId?: string) => void;
}) {
  const { t } = useTranslation('common');
  const { spec, query_id } = proposal;
  return (
    <div className="my-2 rounded-md border border-border bg-background p-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-medium text-foreground">
          <BarChart3 className="h-3.5 w-3.5 text-primary-ink" />
          {t('query.ai.chartProposalTitle', '推荐图表')}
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
        <div className="mt-2 flex justify-end">
          <Button
            type="button"
            variant="subtle"
            size="sm"
            className="h-7 gap-1 px-2.5 text-xs"
            onClick={() => onOpenChart(spec as unknown as Record<string, unknown>, query_id ?? undefined)}
          >
            <BarChart3 className="h-3.5 w-3.5" />
            <span>{t('query.ai.openInChartView', '在下方图表区打开')}</span>
          </Button>
        </div>
      )}
    </div>
  );
}

/** 输入框 @ 提及的表选择浮层触发正则:末尾 "@前缀"。 */
const MENTION_RE = /(^|\s)@([^\s@]*)$/;
/** 输入框 / Skill 快捷选择正则：以 / 开头且无空格。 */
const SLASH_SKILL_RE = /^\/([^\s]*)$/;

export function AiChatDrawer({
  open,
  onClose,
  selectedTables,
  attachDatabases,
  onInsertSQL,
  onOpenInNewTab,
  onRunInResultPanel,
  onOpenChart,
  currentSql,
  currentSelection,
  lastExecution,
  configured = true,
  onOpenAiSettings,
  locale = 'zh',
}: AiChatDrawerProps) {
  const { t } = useTranslation('common');
  const queryClient = useContext(QueryClientContext);
  const chatBus = useAgentChatBus();

  const [messages, setMessages] = useState<DrawerMsg[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<AiSessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [skills, setSkills] = useState<AiSkillItem[]>([]);
  const [activeSkill, setActiveSkill] = useState<AiSkillItem | null>(null);
  const [pinnedSelection, setPinnedSelection] = useState<AgentSelectionContext | null>(null);

  // 作用域:抽屉自己的一份状态(默认继承编辑器选择),改它不影响左侧表格选择
  const [scope, setScope] = useState<ScopeEntry[] | null>(null);
  const [connections, setConnections] = useState<ConnectionLite[]>([]);
  const [candidates, setCandidates] = useState<ScopeCandidate[] | null>(null);
  const [scopeOpen, setScopeOpen] = useState(false);
  // 范围编辑器:按来源缓存表清单(展开时才拉),三态区分"没拉过/拉失败/空清单"
  const [sourceTables, setSourceTables] = useState<
    Record<string, { items: ScopeCandidate[] | null; loading: boolean; failed: boolean }>
  >({});
  const [expandedSource, setExpandedSource] = useState<string | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);

  const listRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const typewriterRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const skillsLoadedRef = useRef(false);
  const confirmedSaveTableRef = useRef(false);
  // 停靠位：工作台右侧分栏（宽度由分栏拖拽决定，不再自管宽度/上边距）
  const dock = useAiDock();

  const effectiveSelection = pinnedSelection ?? currentSelection ?? null;
  const effectiveLastExecution = lastExecution ?? chatBus.lastExecution ?? null;

  const resizeComposer = () => {
    const element = composerRef.current;
    if (!element) return;
    element.style.height = '0px';
    // leading-5 (20px) and p-1 (8px): two initial lines, five visible lines maximum.
    element.style.height = `${Math.min(Math.max(element.scrollHeight, 48), 108)}px`;
    element.style.overflowY = element.scrollHeight > 108 ? 'auto' : 'hidden';
  };
  useLayoutEffect(resizeComposer, [input, open, dock]);
  useEffect(() => {
    const element = composerRef.current;
    if (!element) return;
    let width = element.getBoundingClientRect().width;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      resizeComposer();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, dock]);

  const clearTypewriter = () => {
    if (typewriterRef.current) {
      clearInterval(typewriterRef.current);
      typewriterRef.current = null;
    }
  };

  // 内容渐进流式(B):仅在未收到真实 text_delta（旧版 builtin 非流式回包）时作为平滑兜底
  const startTypewriter = (index: number, full: string) => {
    clearTypewriter();
    if (!full) return;
    const stepLen = Math.max(4, Math.ceil(full.length / 60));
    let pos = 0;
    typewriterRef.current = setInterval(() => {
      pos = Math.min(full.length, pos + stepLen);
      const shown = full.slice(0, pos);
      setMessages((prev) => {
        if (index >= prev.length) return prev;
        const next = [...prev];
        next[index] = { ...next[index], content: shown };
        return next;
      });
      if (pos >= full.length) clearTypewriter();
    }, 16);
  };

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages, loading]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      clearTypewriter();
    },
    [],
  );

  const mentionMatch = MENTION_RE.exec(input);
  const slashMatch = SLASH_SKILL_RE.exec(input);

  // 作用域跟随编辑器实时选择,直到用户在面板/@ 里手动定制过(此后独立演化)
  const scopeCustomizedRef = useRef(false);
  const seedKey = JSON.stringify([
    selectedTables || [],
    (attachDatabases || []).map((d) => [d.alias, d.connectionId]),
  ]);
  useEffect(() => {
    if (!open || scopeCustomizedRef.current) return;
    const seeded: ScopeEntry[] = [localEntry(selectedTables || [])];
    for (const d of attachDatabases || []) {
      seeded.push({
        id: d.connectionId,
        kind: 'connection',
        label: d.alias,
        alias: d.alias,
        connectionId: d.connectionId,
        mode: 'all',
        tables: [],
      });
    }
    setScope(seeded);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, seedKey]);

  // 懒加载可用 CPA 审计 Skills
  useEffect(() => {
    if (!open || skillsLoadedRef.current) return;
    if (typeof listAiSkills !== 'function') return;
    skillsLoadedRef.current = true;
    listAiSkills()
      .then((items) => setSkills(Array.isArray(items) ? items : []))
      .catch(() => setSkills([]));
  }, [open]);

  // 连接清单:打开作用域面板或 @ 时才拉(只读结构,不加载数据)
  const needSources = scopeOpen || !!mentionMatch;
  useEffect(() => {
    if (!needSources || connections.length) return;
    if (typeof listDatabaseConnections !== 'function') return;
    listDatabaseConnections()
      .then((res) =>
        setConnections(
          (res?.connections || []).map((c) => ({
            id: c.id,
            name: c.name,
            type: String(c.type),
          })),
        ),
      )
      .catch(() => setConnections([]));
  }, [needSources, connections.length]);

  useEffect(() => {
    if (!mentionMatch || candidates !== null) return;
    loadScopeCandidates(connections).then(setCandidates).catch(() => setCandidates([]));
  }, [mentionMatch, candidates, connections]);

  // 展开某个来源才去拉它的表清单
  useEffect(() => {
    if (!expandedSource) return;
    const cur = sourceTables[expandedSource];
    if (cur && (cur.items !== null || cur.loading)) return;
    const entry = (scope ?? []).find((e) => e.id === expandedSource);
    if (!entry) return;
    setSourceTables((prev) => ({
      ...prev,
      [expandedSource]: { items: null, loading: true, failed: false },
    }));
    loadSourceTables(entry, connections)
      .then((items) =>
        setSourceTables((prev) => ({
          ...prev,
          [expandedSource]: { items, loading: false, failed: false },
        })),
      )
      .catch(() =>
        setSourceTables((prev) => ({
          ...prev,
          [expandedSource]: { items: null, loading: false, failed: true },
        })),
      );
  }, [expandedSource, sourceTables, scope, connections]);

  const scopeEntries = scope ?? [localEntry(selectedTables || [])];
  const agentScope = buildAgentScopeContext(scopeEntries);
  const historyForBackend = (list: DrawerMsg[]): AgentMessage[] =>
    list.map((m) => ({ role: m.role, content: m.content }));

  const termText = useCallback(
    (reason: string, message: string) => {
      const map: Record<string, string> = {
        protocol_violation: t('query.ai.termProtocol', '模型未遵守协议，已如实终止'),
        ungrounded_final: t(
          'query.ai.termUngrounded',
          '答案未基于实际查询结果，已如实终止（未采信未落地的结论）',
        ),
        output_invalid: t('query.ai.termOutputInvalid', '模型输出不符合结果规范，已如实终止'),
        budget_llm: t('query.ai.termBudget', '已达步数预算，给出当前结论前终止'),
        budget_time: t('query.ai.termTime', '已达时间预算终止'),
        cancelled: t('query.ai.termCancelled', '已停止'),
        provider_error: t('query.ai.termProvider', '模型服务调用失败'),
        internal_error: t('query.ai.termInternal', '内部错误'),
      };
      if (message || !map[reason]) {
        console.warn('[agent] termination', reason, message);
      }
      return map[reason] || t('query.ai.termUnknown', '运行未正常结束，请重试');
    },
    [t],
  );

  const sendAgent = useCallback(
    async (
      text: string,
      options?: {
        scopeOverride?: ScopeEntry[];
        selectionOverride?: AgentSelectionContext | null;
      },
    ) => {
      clearTypewriter();
      confirmedSaveTableRef.current = false;
      const activeScope = options?.scopeOverride ?? scopeEntries;
      const activeAgentScope = options?.scopeOverride
        ? buildAgentScopeContext(options.scopeOverride)
        : agentScope;
      const selectionPayload =
        options?.selectionOverride !== undefined
          ? options.selectionOverride
          : effectiveSelection;

      const userMsg: DrawerMsg = { role: 'user', content: text };
      const pending: DrawerMsg = {
        role: 'assistant',
        content: '',
        thinking: '',
        steps: [],
        sqlProposals: [],
        chartProposals: [],
        uiRequests: [],
        scope: activeScope.map((e) => ({ label: scopeChipLabel(e), kind: e.kind })),
      };
      const history = historyForBackend(messages);
      const pendingIndex = messages.length + 1;
      setMessages((prev) => [...prev, userMsg, pending]);
      setLoading(true);
      const controller = new AbortController();
      abortRef.current = controller;

      const patchPending = (fn: (m: DrawerMsg) => DrawerMsg) =>
        setMessages((prev) => {
          if (!prev.length) return prev;
          const next = [...prev];
          next[next.length - 1] = fn(next[next.length - 1]);
          return next;
        });

      let sawTerminal = false;
      let sawTextDelta = false;

      const onEvent = (ev: AgentEvent) => {
        if (ev.event === 'run_started') {
          if (ev.session_id) setActiveSessionId(ev.session_id);
          return;
        }
        if (ev.event === 'text_delta') {
          sawTextDelta = true;
          clearTypewriter();
          patchPending((m) => ({ ...m, content: `${m.content}${ev.delta}` }));
          return;
        }
        if (ev.event === 'thinking_delta') {
          patchPending((m) => ({ ...m, thinking: `${m.thinking ?? ''}${ev.delta}` }));
          return;
        }
        if (ev.event === 'tool_started') {
          patchPending((m) => ({
            ...m,
            steps: [
              ...(m.steps || []),
              { id: ev.tool_call_id, tool: ev.tool, summary: ev.args_summary, running: true },
            ],
          }));
          return;
        }
        if (ev.event === 'tool_update') {
          patchPending((m) => {
            const existing = m.steps || [];
            const found = existing.some((s) => s.id === ev.tool_call_id);
            const updated = found
              ? existing.map((s) =>
                  s.id === ev.tool_call_id ? { ...s, summary: ev.summary } : s,
                )
              : [
                  ...existing,
                  { id: ev.tool_call_id, tool: ev.tool, summary: ev.summary, running: true },
                ];
            return { ...m, steps: updated };
          });
          return;
        }
        if (ev.event === 'tool_completed') {
          patchPending((m) => ({
            ...m,
            steps: (m.steps || []).map((s) =>
              s.id === ev.tool_call_id
                ? { ...s, running: false, ok: ev.ok, summary: ev.ui_summary }
                : s,
            ),
          }));
          if (
            ev.ok &&
            (ev.tool === 'propose_save_table' || ev.tool === 'save_table') &&
            queryClient
          ) {
            void invalidateAfterTableCreate(queryClient);
          }
          return;
        }
        if (ev.event === 'sql_edit_proposal') {
          patchPending((m) => ({
            ...m,
            sqlProposals: [
              ...(m.sqlProposals || []),
              {
                proposal_id: ev.proposal_id,
                target: ev.target,
                sql: ev.sql,
                summary: ev.summary,
                validated: ev.validated,
              },
            ],
          }));
          return;
        }
        if (ev.event === 'chart_proposal') {
          patchPending((m) => ({
            ...m,
            chartProposals: [
              ...(m.chartProposals || []),
              { spec: ev.spec, query_id: ev.query_id },
            ],
          }));
          return;
        }
        if (ev.event === 'ui_request') {
          patchPending((m) => ({
            ...m,
            uiRequests: [
              ...(m.uiRequests || []),
              {
                run_id: ev.run_id,
                request_id: ev.request_id,
                method: ev.method,
                title: ev.title,
                message: ev.message,
                options: ev.options,
                payload: ev.payload,
                status: 'pending',
              },
            ],
          }));
          return;
        }
        if (ev.event === 'answer') {
          sawTerminal = true;
          const r = (ev.result ?? {}) as unknown as DataQaResult;
          if (sawTextDelta) {
            patchPending((m) => ({
              ...m,
              content: m.content || (r.content ?? ''),
              sql: r.sql ?? m.sql ?? null,
              evidence: r.evidence ?? m.evidence ?? [],
              missingTables: ev.scope_suggestions || [],
              question: text,
            }));
          } else {
            patchPending((m) => ({
              ...m,
              content: '',
              sql: r.sql ?? null,
              evidence: r.evidence ?? [],
              missingTables: ev.scope_suggestions || [],
              question: text,
            }));
            startTypewriter(pendingIndex, r.content ?? '');
          }
          return;
        }
        if (ev.event === 'error') {
          sawTerminal = true;
          patchPending((m) => ({
            ...m,
            failed: true,
            content: termText(ev.termination_reason, ev.message),
          }));
          return;
        }
        if (ev.event === 'done') {
          if (ev.session_id) setActiveSessionId(ev.session_id);
          if (confirmedSaveTableRef.current && queryClient) {
            void invalidateAfterTableCreate(queryClient);
          }
        }
      };

      try {
        await streamAgent(
          {
            mode: 'data_qa',
            ...(activeSessionId ? { session_id: activeSessionId } : {}),
            input: { messages: [...history, { role: 'user', content: text }] },
            context: {
              tables: activeAgentScope.tables,
              attach_databases: activeAgentScope.attachDatabases.map((d) => ({
                alias: d.alias,
                connection_id: d.connectionId,
              })),
              scope: activeAgentScope.scope,
              current_sql: currentSql,
              ...(selectionPayload ? { selection: selectionPayload } : {}),
              ...(effectiveLastExecution ? { last_execution: effectiveLastExecution } : {}),
              ...(activeSkill ? { skill: activeSkill.name } : {}),
              locale,
            },
          },
          { onEvent, signal: controller.signal },
        );
        if (!sawTerminal) {
          clearTypewriter();
          patchPending((m) => ({
            ...m,
            failed: true,
            content:
              m.content || t('query.ai.termIncomplete', '连接中断，未收到完整结果，请重试'),
          }));
        }
      } catch (e) {
        if ((e as Error).name === 'AbortError') {
          patchPending((m) => ({
            ...m,
            failed: true,
            content: m.content || t('query.ai.termCancelled', '已停止'),
          }));
        } else {
          console.warn('[agent] request failed', e);
          showErrorToast(t, e as Error, t('query.ai.agentFailed', '智能体运行失败'));
          patchPending((m) => ({
            ...m,
            failed: true,
            content: m.content || t('query.ai.agentFailed', '智能体运行失败'),
          }));
        }
      } finally {
        abortRef.current = null;
        setLoading(false);
      }
    },
    [
      activeSessionId,
      activeSkill,
      agentScope,
      currentSql,
      effectiveLastExecution,
      effectiveSelection,
      locale,
      messages,
      queryClient,
      scopeEntries,
      t,
      termText,
    ],
  );

  // 消费来自编辑器右键/结果区报错升级的 pendingPrompt
  const pendingPrompt = chatBus.pendingPrompt;
  const sendAgentRef = useRef(sendAgent);
  sendAgentRef.current = sendAgent;
  useEffect(() => {
    if (!open || !pendingPrompt) return;
    agentChatBus.clearPendingPrompt(pendingPrompt.nonce);
    if (pendingPrompt.selection) {
      setPinnedSelection(pendingPrompt.selection);
    }
    if (pendingPrompt.autoSend && pendingPrompt.prompt.trim()) {
      void sendAgentRef.current(pendingPrompt.prompt.trim(), {
        selectionOverride: pendingPrompt.selection ?? undefined,
      });
    } else {
      if (pendingPrompt.prompt) {
        setInput(pendingPrompt.prompt);
      }
      window.setTimeout(() => composerRef.current?.focus(), 0);
    }
  }, [open, pendingPrompt]);

  if (!open) return null;

  const refreshSessions = async () => {
    if (typeof listAiSessions !== 'function') return;
    setSessionsLoading(true);
    try {
      const list = await listAiSessions();
      setSessions(Array.isArray(list) ? list : []);
    } catch (e) {
      showErrorToast(t, e as Error, t('query.ai.sessionLoadFailed', '加载会话列表失败'));
    } finally {
      setSessionsLoading(false);
    }
  };

  const handleNewChat = () => {
    abortRef.current?.abort();
    clearTypewriter();
    setMessages([]);
    setActiveSessionId(null);
    setPinnedSelection(null);
    scopeCustomizedRef.current = false;
    setScope(null);
  };

  const handleSwitchSession = async (sessionId: string) => {
    if (typeof getAiSession !== 'function') return;
    abortRef.current?.abort();
    clearTypewriter();
    try {
      const detail = await getAiSession(sessionId);
      const restored: DrawerMsg[] = (detail.entries || [])
        .filter((e) => e.role === 'user' || e.role === 'assistant')
        .map((e) => ({
          role: e.role === 'user' ? 'user' : 'assistant',
          content: e.content,
          sql: e.sql ?? null,
          evidence: e.evidence ?? [],
        }));
      setActiveSessionId(detail.session_id);
      setMessages(restored);
    } catch (e) {
      showErrorToast(t, e as Error, t('query.ai.sessionLoadFailed', '加载会话失败'));
    }
  };

  const handleForkSession = async (sessionId: string) => {
    if (typeof forkAiSession !== 'function') return;
    try {
      const forked = await forkAiSession(sessionId);
      setActiveSessionId(forked.session_id);
      toast.success(t('query.ai.sessionForked', '已分叉出新会话'));
      await refreshSessions();
    } catch (e) {
      showErrorToast(t, e as Error, t('query.ai.sessionActionFailed', '会话操作失败'));
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    if (typeof deleteAiSession !== 'function') return;
    try {
      await deleteAiSession(sessionId);
      setSessions((prev) => prev.filter((s) => s.session_id !== sessionId));
      if (activeSessionId === sessionId) {
        setActiveSessionId(null);
        setMessages([]);
      }
      toast.success(t('query.ai.sessionDeleted', '已删除会话'));
    } catch (e) {
      showErrorToast(t, e as Error, t('query.ai.sessionActionFailed', '会话操作失败'));
    }
  };

  const handleExportWorkpaper = () => {
    if (!messages.length) {
      toast.info(t('query.ai.exportWorkpaperEmpty', '当前对话暂无可导出的内容'));
      return;
    }
    const markdown = buildAuditWorkpaperMarkdown(messages, {
      title: t('query.ai.agentTitle', '数据智能体'),
    });
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    link.href = url;
    link.download = `audit-workpaper-${stamp}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast.success(t('query.ai.exportWorkpaperSuccess', '已导出审计分析底稿'));
  };

  const handleUiRequestRespond = async (
    request: UiRequestItem,
    response: { confirmed?: boolean; value?: string; cancelled?: boolean },
  ) => {
    const updateStatus = (status: UiRequestItem['status'], submittedValue?: string) => {
      setMessages((prev) =>
        prev.map((m) =>
          m.uiRequests?.some((u) => u.request_id === request.request_id)
            ? {
                ...m,
                uiRequests: m.uiRequests.map((u) =>
                  u.request_id === request.request_id ? { ...u, status, submittedValue } : u,
                ),
              }
            : m,
        ),
      );
    };

    updateStatus('submitting');
    try {
      await sendAgentUiResponse({
        run_id: request.run_id,
        request_id: request.request_id,
        ...response,
      });
      if (response.cancelled || response.confirmed === false) {
        updateStatus('cancelled');
      } else if (response.confirmed) {
        confirmedSaveTableRef.current = true;
        updateStatus('confirmed');
        if (queryClient) {
          void invalidateAfterTableCreate(queryClient);
        }
      } else {
        updateStatus('submitted', response.value);
      }
    } catch (e) {
      updateStatus('pending');
      showErrorToast(t, e as Error, t('query.ai.uiRequestFailed', '提交确认结果失败'));
    }
  };

  const send = async (override?: string) => {
    if (!configured) {
      onOpenAiSettings?.();
      return;
    }
    const text = (override ?? input).trim();
    if (!text || loading) return;
    if (text === '/fork' && activeSessionId) {
      if (override == null) setInput('');
      await handleForkSession(activeSessionId);
      return;
    }
    if (override == null) setInput('');
    await sendAgent(text);
  };

  // 选中候选:加入作用域(远端表会连带授权它所属连接),并清掉输入框里的 @ 片段
  const pickMention = (cand: ScopeCandidate) => {
    scopeCustomizedRef.current = true;
    setScope((prev) => {
      const cur = prev ?? scopeEntries;
      if (cur.some((e) => e.tables.includes(cand.ref))) {
        return removeTableFromScope(cur, cand.sourceId, cand.ref);
      }
      return addCandidateToScope(cur, cand, connections);
    });
    setInput((prev) => prev.replace(MENTION_RE, '$1'));
    composerRef.current?.focus();
  };

  const pickSkill = (skill: AiSkillItem) => {
    setActiveSkill(skill);
    setInput('');
    composerRef.current?.focus();
  };

  const matchedSkills = slashMatch
    ? skills.filter((s) => {
        const q = slashMatch[1].toLowerCase();
        return (
          s.name.toLowerCase().includes(q) ||
          s.title.toLowerCase().includes(q) ||
          s.description.toLowerCase().includes(q)
        );
      })
    : [];

  const pickedRefs = new Set(scopeEntries.flatMap((e) => e.tables));
  const mentionQuota = quotaBySource(
    mentionMatch && candidates
      ? candidates.filter((c) => c.ref.toLowerCase().includes(mentionMatch[2].toLowerCase()))
      : [],
    8,
  );
  const mentionCandidates = mentionQuota.items;
  const mentionGroups: { label: string; kind: 'local' | 'connection'; items: ScopeCandidate[] }[] = [];
  for (const c of mentionCandidates) {
    let g = mentionGroups.find((x) => x.label === c.sourceLabel);
    if (!g) {
      g = { label: c.sourceLabel, kind: c.kind, items: [] };
      mentionGroups.push(g);
    }
    g.items.push(c);
  }

  const toggleSource = (conn: ConnectionLite) => {
    scopeCustomizedRef.current = true;
    setScope((prev) => {
      const cur = prev ?? scopeEntries;
      return cur.some((e) => e.id === conn.id)
        ? cur.filter((e) => e.id !== conn.id)
        : [...cur, connectionEntry(conn, 'all')];
    });
  };

  const removeScopeEntry = (id: string) => {
    scopeCustomizedRef.current = true;
    setScope((prev) => (prev ?? scopeEntries).filter((e) => e.id !== id));
  };

  const customize = (fn: (cur: ScopeEntry[]) => ScopeEntry[]) => {
    scopeCustomizedRef.current = true;
    setScope((prev) => fn(prev ?? scopeEntries));
  };
  const handleSetMode = (id: string, mode: 'all' | 'tables') =>
    customize((cur) => setSourceMode(cur, id, mode));
  const handleToggleTable = (id: string, ref: string) =>
    customize((cur) => toggleTableInScope(cur, id, ref));
  const handlePickAll = (id: string, refs: string[]) =>
    customize((cur) =>
      cur.map((e) =>
        e.id === id
          ? { ...e, mode: 'tables' as const, tables: Array.from(new Set([...e.tables, ...refs])) }
          : e,
      ),
    );
  const handleClearTables = (id: string) =>
    customize((cur) =>
      cur.map((e) => (e.id === id ? { ...e, mode: 'tables' as const, tables: [] } : e)),
    );
  const reloadSource = (id: string) =>
    setSourceTables((prev) => ({ ...prev, [id]: { items: null, loading: false, failed: false } }));

  const addTableAndRetry = (table: string, question?: string) => {
    const cands = candidates || [];
    const hit = cands.find((c) => c.display === table || c.ref === table);
    scopeCustomizedRef.current = true;
    const cur = scope ?? scopeEntries;
    let next: ScopeEntry[];
    if (hit) {
      next = addCandidateToScope(cur, hit, connections);
    } else {
      const local = cur.find((e) => e.id === LOCAL_SOURCE_ID);
      next = local
        ? cur.map((e) =>
            e.id === LOCAL_SOURCE_ID
              ? { ...e, mode: 'tables' as const, tables: Array.from(new Set([...e.tables, table])) }
              : e,
          )
        : [localEntry([table], 'tables'), ...cur];
    }
    setScope(next);
    if (question) void sendAgent(question, { scopeOverride: next });
  };

  const openSourceEditor = (id: string) => {
    setScopeOpen(true);
    setExpandedSource((cur) => (cur === id ? cur : id));
  };

  const knownAliases = scopeEntries.map((e) => e.alias).filter(Boolean) as string[];
  const sqlSources = (sql: string) => sqlSourcesFrom(sql, knownAliases);

  const sqlActionPrompt = (action: 'explain' | 'optimize') =>
    `${action === 'explain'
      ? t('query.ai.qaExplainLead', '请解释这段 SQL 在做什么（用中文，分点说明）：')
      : t('query.ai.qaOptimizeLead', '请帮我优化这段 SQL，并说明优化点和原因：')}\n\`\`\`sql\n${(currentSql || '').trim()}\n\`\`\``;
  const fillSqlAction = (action: 'explain' | 'optimize') => {
    setInput(sqlActionPrompt(action));
    composerRef.current?.focus();
  };

  const handleOpenChartCallback =
    onOpenChart ??
    ((spec: Record<string, unknown>, queryId?: string) => {
      agentChatBus.openChartInResultPanel(spec, queryId);
    });

  const panel = (
    <section
      aria-label={t('query.ai.agentTitle', '数据智能体')}
      className="flex h-full min-h-0 w-full flex-col bg-surface"
    >
      {/* 头 */}
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <span className="flex items-center gap-1.5 text-sm font-medium">
          <Sparkles className="h-4 w-4 text-primary-ink" />
          {t('query.ai.agentTitle', '数据智能体')}
        </span>
        <div className="flex items-center gap-1">
          {/* 会话历史下拉 */}
          <DropdownMenu
            onOpenChange={(nextOpen) => {
              if (nextOpen) void refreshSessions();
            }}
          >
            <DropdownMenuTrigger asChild>
              <Button
                variant="quiet"
                size="sm"
                title={t('query.ai.sessions', '会话历史')}
                aria-label={t('query.ai.sessions', '会话历史')}
              >
                <History className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuLabel className="flex items-center justify-between text-xs">
                <span>{t('query.ai.sessions', '会话历史')}</span>
                {activeSessionId && (
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 font-normal text-primary-ink hover:underline"
                    onClick={() => void handleForkSession(activeSessionId)}
                  >
                    <GitFork className="h-3 w-3" />
                    {t('query.ai.sessionFork', '分叉会话')}
                  </button>
                )}
              </DropdownMenuLabel>
              <DropdownMenuItem onSelect={handleNewChat} className="gap-2 text-xs">
                <MessageSquarePlus className="h-3.5 w-3.5" />
                {t('query.ai.newChat', '新对话')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {sessionsLoading && (
                <div className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {t('query.ai.sessionsLoading', '正在加载会话…')}
                </div>
              )}
              {!sessionsLoading && sessions.length === 0 && (
                <div className="px-2 py-2 text-xs text-muted-foreground">
                  {t('query.ai.sessionsEmpty', '暂无历史会话')}
                </div>
              )}
              {!sessionsLoading &&
                sessions.map((sess) => {
                  const isCurrent = sess.session_id === activeSessionId;
                  return (
                    <div
                      key={sess.session_id}
                      className={`flex items-center gap-1 rounded-sm px-2 py-1.5 text-xs hover:bg-accent ${
                        isCurrent ? 'bg-muted font-medium' : ''
                      }`}
                    >
                      <button
                        type="button"
                        className="min-w-0 flex-1 truncate text-left"
                        onClick={() => void handleSwitchSession(sess.session_id)}
                      >
                        {sess.title || sess.session_id}
                      </button>
                      <button
                        type="button"
                        aria-label={`${t('query.ai.sessionFork', '分叉会话')}: ${sess.title || sess.session_id}`}
                        title={t('query.ai.sessionFork', '分叉会话')}
                        className="rounded p-1 text-muted-foreground hover:text-foreground"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleForkSession(sess.session_id);
                        }}
                      >
                        <GitFork className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        aria-label={`${t('query.ai.sessionDelete', '删除会话')}: ${sess.title || sess.session_id}`}
                        title={t('query.ai.sessionDelete', '删除会话')}
                        className="rounded p-1 text-muted-foreground hover:text-destructive"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteSession(sess.session_id);
                        }}
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  );
                })}
            </DropdownMenuContent>
          </DropdownMenu>

          {messages.length > 0 && (
            <>
              <Button
                variant="quiet"
                size="sm"
                onClick={handleExportWorkpaper}
                title={t('query.ai.exportWorkpaper', '导出审计底稿 (.md)')}
                aria-label={t('query.ai.exportWorkpaper', '导出审计底稿 (.md)')}
              >
                <FileDown className="h-4 w-4" />
              </Button>
              <Button
                variant="quiet"
                size="sm"
                onClick={handleNewChat}
                title={t('query.ai.newChat', '新对话')}
                aria-label={t('query.ai.newChat', '新对话')}
              >
                <MessageSquarePlus className="h-4 w-4" />
              </Button>
            </>
          )}
          <Button
            variant="quiet"
            size="sm"
            onClick={onClose}
            title={t('common.close', '关闭')}
            aria-label={t('common.close', '关闭')}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* 作用域常驻条:它是"能问什么"的前置条件,所以放在标题下方第一行 */}
      <div className="relative flex items-center gap-1 border-b border-border bg-surface-elevated px-2 py-1">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {scopeEntries.length === 0 && (
            <span className="text-xs text-muted-foreground">
              {t('query.ai.scopeEmpty', '未选任何数据源 · 仅普通对话')}
            </span>
          )}
          {scopeEntries.map((e) => {
            const sourceLabel = e.kind === 'local' ? t('query.ai.scopeLocalSource', '本地 DuckDB') : e.label;
            const tableLabel = e.mode === 'all' ? t('query.ai.scopeAllTables', '全部表') : e.tables[0] || t('query.ai.scopeNoTables', '未选表');
            return (
              <span key={e.id} className="inline-flex min-w-0 max-w-full items-stretch overflow-hidden rounded-md border border-border-strong bg-surface-elevated text-xs">
                <button
                  type="button"
                  onClick={() => openSourceEditor(e.id)}
                  className="flex h-7 min-w-0 items-center gap-1 px-2 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  aria-label={`${t('query.ai.scopeEdit', '编辑该数据源的范围')}: ${sourceLabel}: ${e.mode === 'tables' && e.tables.length ? e.tables.join(', ') : tableLabel}`}
                  title={e.mode === 'tables' && e.tables.length ? e.tables.join('\n') : `${sourceLabel}: ${tableLabel}`}
                >
                  <span className="flex min-w-0 items-center gap-1 whitespace-nowrap">
                    <span className="truncate text-muted-foreground">{sourceLabel}</span>
                    <span aria-hidden="true" className="shrink-0 text-muted-foreground">·</span>
                    <span className="flex min-w-0 items-center gap-1 text-foreground">
                      <span className={e.mode === 'tables' && e.tables.length ? 'truncate font-mono' : 'truncate'}>
                        {tableLabel}
                      </span>
                      {e.mode === 'tables' && e.tables.length > 1 && <span className="shrink-0 text-muted-foreground">+{e.tables.length - 1}</span>}
                    </span>
                  </span>
                  <ChevronRight className="h-3 w-3 shrink-0 rotate-90 text-muted-foreground" />
                </button>
                <button
                  type="button"
                  onClick={() => removeScopeEntry(e.id)}
                  aria-label={t('query.ai.scopeRemoveOne', '移出作用域：{{name}}', { name: sourceLabel })}
                  title={t('query.ai.scopeRemoveOne', '移出作用域：{{name}}', { name: sourceLabel })}
                  className="grid w-7 shrink-0 place-items-center border-l border-border text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            );
          })}
          <TooltipProvider delayDuration={300}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => setScopeOpen((v) => !v)}
                  aria-label={t('query.ai.scopeAdd', '添加数据源')}
                  className="grid h-7 w-7 shrink-0 place-items-center rounded-md border border-dashed border-border text-muted-foreground hover:border-primary/50 hover:text-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t('query.ai.scopeAdd', '添加数据源')}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>

        {scopeOpen && (
          <div className="absolute left-2 right-2 top-full z-30 mt-1 overflow-hidden rounded-md border border-border bg-surface-elevated shadow-lg">
            <div className="border-b border-border px-3 py-2">
              <div className="text-xs font-medium">{t('query.ai.scopeTitle', '选择问数范围')}</div>
              <div className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                {t(
                  'query.ai.scopePromise',
                  '只读取库结构（表名、字段名），不加载数据；取值一律通过带行数上限的只读查询。',
                )}
              </div>
            </div>
            <div className="max-h-72 overflow-auto">
              {scopeEntries.map((e) => {
                const st = sourceTables[e.id] || { items: null, loading: false, failed: false };
                return (
                  <ScopeSourceRow
                    key={e.id}
                    entry={e}
                    tables={st.items}
                    loading={st.loading}
                    failed={st.failed}
                    expanded={expandedSource === e.id}
                    onToggleExpand={() =>
                      setExpandedSource((cur) => (cur === e.id ? null : e.id))
                    }
                    onReload={() => reloadSource(e.id)}
                    onSetMode={(mode) => handleSetMode(e.id, mode)}
                    onToggleTable={(ref) => handleToggleTable(e.id, ref)}
                    onPickAll={(refs) => handlePickAll(e.id, refs)}
                    onClear={() => handleClearTables(e.id)}
                  />
                );
              })}
              {connections
                .filter((c) => !scopeEntries.some((e) => e.id === c.id))
                .map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => toggleSource(c)}
                    className="flex w-full items-center gap-2 border-b border-border px-2 py-1.5 text-left text-xs last:border-b-0 hover:bg-accent"
                  >
                    <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate font-medium text-muted-foreground">{c.name}</span>
                    <span className="text-xs uppercase text-muted-foreground">{c.type}</span>
                    <span className="ml-auto text-xs text-primary-ink">
                      {t('query.ai.scopeJoin', '加入')}
                    </span>
                  </button>
                ))}
              {!scopeEntries.length && !connections.length && (
                <div className="px-3 py-3 text-xs text-muted-foreground">
                  {t('query.ai.scopeNoConn', '还没有数据库连接；本地 DuckDB 表始终可问。')}
                </div>
              )}
              {!scopeEntries.some((e) => e.id === LOCAL_SOURCE_ID) && (
                <button
                  type="button"
                  onClick={() =>
                    customize((cur) => [localEntry(selectedTables || []), ...cur])
                  }
                  className="flex w-full items-center gap-2 border-b border-border px-2 py-1.5 text-left text-xs last:border-b-0 hover:bg-accent"
                >
                  <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate font-medium text-muted-foreground">
                    {t('query.ai.scopeLocalSource', '本地 DuckDB')}
                  </span>
                  <span className="ml-auto text-xs text-primary-ink">
                    {t('query.ai.scopeJoin', '加入')}
                  </span>
                </button>
              )}
            </div>
            <div className="flex items-center gap-2 border-t border-border px-3 py-1.5">
              <span className="flex-1 text-xs text-muted-foreground">
                {t('query.ai.scopeFoot', '作用域只影响智能体能查什么，不改变左侧表格选择。')}
              </span>
              <Button size="sm" onClick={() => setScopeOpen(false)}>
                {t('query.ai.scopeDone', '完成')}
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* 消息区 */}
      <div ref={listRef} className="min-h-0 min-w-0 flex-1 space-y-3 overflow-auto p-3">
        {!configured && (
          <div className="rounded-lg border border-border bg-surface-elevated p-3 space-y-2">
            <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
              <Sparkles className="h-4 w-4 text-primary shrink-0" />
              <span>{t('query.ai.unconfiguredTitle', '尚未配置 AI 模型')}</span>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(
                'query.ai.unconfiguredDesc',
                '请在「设置 → AI / 模型」开启 AI、添加一个模型供应商（如 OpenAI / Anthropic / 内网兼容模型）并点击「保存」，即可开始对话。',
              )}
            </p>
            {onOpenAiSettings && (
              <Button type="button" size="sm" onClick={onOpenAiSettings} className="gap-1.5">
                <Settings className="h-3.5 w-3.5" />
                <span>{t('query.ai.openSettings', '前往 AI 设置')}</span>
              </Button>
            )}
          </div>
        )}
        {configured && messages.length === 0 && (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">{t('query.ai.emptyLead', '从当前 SQL 开始，或直接提问。')}</p>
            <div className="flex flex-col items-start gap-2">
              <Button variant="subtle" size="sm" className="h-8 w-full justify-start" disabled={!currentSql?.trim() || loading} onClick={() => fillSqlAction('explain')}>
                <BookOpen className="h-3.5 w-3.5" />{t('query.ai.qaExplain', '解释当前 SQL')}
              </Button>
              <Button variant="subtle" size="sm" className="h-8 w-full justify-start" disabled={!currentSql?.trim() || loading} onClick={() => fillSqlAction('optimize')}>
                <Wand2 className="h-3.5 w-3.5" />{t('query.ai.qaOptimizeCurrent', '优化当前 SQL')}
              </Button>
            </div>
            {!currentSql?.trim() && <p className="text-xs text-muted-foreground">{t('query.ai.qaNeedSql', '编辑器里有 SQL 时可用')}</p>}
            {skills.length > 0 && (
              <div className="space-y-1.5 pt-1">
                <div className="text-xs font-medium text-muted-foreground">
                  {t('query.ai.skillsTitle', 'CPA 审计技能')}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {skills.slice(0, 6).map((skill) => (
                    <button
                      key={skill.name}
                      type="button"
                      onClick={() => pickSkill(skill)}
                      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                        activeSkill?.name === skill.name
                          ? 'border-primary bg-primary/10 text-primary-ink'
                          : 'border-border bg-background text-foreground hover:bg-accent'
                      }`}
                    >
                      <SlidersHorizontal className="h-3 w-3" />
                      <span>/{skill.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
        {messages.map((m, i) => {
          const isUser = m.role === 'user';
          const isStreamingThis = loading && i === messages.length - 1;
          return (
            <div key={i} className={`flex gap-2 ${isUser ? 'flex-row-reverse' : 'flex-row'}`}>
              {/* 头像 */}
              <div
                className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
                  isUser ? 'bg-foreground text-background' : 'bg-muted text-foreground'
                }`}
              >
                {isUser ? <User className="h-3.5 w-3.5" /> : <Sparkles className="h-3.5 w-3.5" />}
              </div>
              {/* 气泡 */}
              <div
                className={`min-w-0 max-w-full wrap-anywhere rounded-2xl px-3 py-2 text-sm ${
                  isUser
                    ? 'rounded-tr-sm border border-border bg-muted text-foreground'
                    : 'rounded-tl-sm bg-muted text-foreground'
                }`}
              >
                {isUser ? (
                  <p className="whitespace-pre-wrap">{m.content}</p>
                ) : (
                  <>
                    <ScopeCard scope={m.scope} label={t('query.ai.scopeThisTurn', '本轮范围')} />
                    {m.thinking && (
                      <ThinkingBlock
                        thinking={m.thinking}
                        streaming={isStreamingThis}
                        title={t('query.ai.thinking', '思考过程')}
                        runningTitle={t('query.ai.thinkingRunning', '正在思考…')}
                      />
                    )}
                    <AgentSteps
                      steps={m.steps || []}
                      streaming={isStreamingThis}
                      runningTitle={t('query.ai.agentStepsRunning', '正在探查数据…')}
                      doneTitle={t('query.ai.agentStepsDone', '使用了 {{count}} 个工具', {
                        count: (m.steps || []).length,
                      })}
                    />
                    {m.content ? (
                      m.failed ? (
                        <p className="flex items-start gap-1.5 text-destructive">
                          <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span>{m.content}</span>
                        </p>
                      ) : (
                        <AssistantMarkdown
                          content={m.content}
                          onInsertSQL={onInsertSQL ? (sql) => onInsertSQL(sql) : undefined}
                          onOpenInNewTab={onOpenInNewTab}
                          onRunInResultPanel={onRunInResultPanel}
                          insertLabel={t('query.ai.previewChanges', '预览修改')}
                          newTabLabel={t('query.ai.openInNewTab', '新建 SQL 标签打开')}
                          runLabel={t('query.ai.runInResultPanel', '在结果区运行')}
                        />
                      )
                    ) : (
                      !m.steps?.length && !m.thinking && !m.uiRequests?.length && (
                        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                      )
                    )}

                    {/* Extension UI 交互确认卡片 */}
                    {!!m.uiRequests?.length &&
                      m.uiRequests.map((req) => (
                        <UiRequestCard
                          key={req.request_id}
                          request={req}
                          onRespond={handleUiRequestRespond}
                        />
                      ))}

                    {/* SQL 编辑提案卡片 */}
                    {!!m.sqlProposals?.length &&
                      m.sqlProposals.map((proposal) => (
                        <div
                          key={proposal.proposal_id}
                          className="my-1.5 overflow-hidden rounded-md border border-border bg-background"
                        >
                          <div className="flex items-center justify-between gap-2 border-b border-border px-2 py-1 text-xs text-muted-foreground">
                            <span className="truncate">{proposal.summary || t('query.ai.previewChanges', '预览修改')}</span>
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.5 text-xs ${
                                proposal.validated
                                  ? 'bg-success/10 text-success'
                                  : 'bg-warning/10 text-warning'
                              }`}
                            >
                              {proposal.validated
                                ? t('query.ai.sqlValidated', '已校验')
                                : t('query.ai.sqlUnvalidated', '未校验')}
                            </span>
                          </div>
                          <SQLHighlight
                            sql={proposal.sql}
                            compact
                            scrollable
                            minHeight="36px"
                            maxHeight="220px"
                            className="border-0 rounded-none"
                          />
                          <SqlCardActions
                            sql={proposal.sql}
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
                            previewLabel={
                              proposal.target === 'selection'
                                ? t('query.ai.applySelection', '应用到选区')
                                : t('query.ai.previewChanges', '预览修改')
                            }
                            onOpenInNewTab={onOpenInNewTab}
                            newTabLabel={t('query.ai.openInNewTab', '新建 SQL 标签打开')}
                            onRunInResultPanel={onRunInResultPanel}
                            runLabel={t('query.ai.runInResultPanel', '在结果区运行')}
                          />
                        </div>
                      ))}

                    {/* 内嵌图表提案卡片 */}
                    {!!m.chartProposals?.length &&
                      m.chartProposals.map((cp, idx) => (
                        <ChartProposalCard
                          key={`${cp.query_id ?? 'chart'}-${idx}`}
                          proposal={cp}
                          onOpenChart={handleOpenChartCallback}
                        />
                      ))}

                    {/* 拒答里点名的范围外表:一键加进作用域并原样重问 */}
                    {!!m.missingTables?.length && !loading && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {m.missingTables.map((tbl) => (
                          <button
                            key={tbl}
                            type="button"
                            onClick={() => addTableAndRetry(tbl, m.question)}
                            className="inline-flex items-center gap-1 rounded-full border border-border-strong bg-surface-elevated px-2 py-0.5 text-xs text-foreground hover:bg-primary/20"
                          >
                            <Plus className="h-3 w-3" />
                            {t('query.ai.scopeAddTable', '加入「{{name}}」并重问', { name: tbl })}
                          </button>
                        ))}
                      </div>
                    )}

                    {/* 本次实际执行的 SQL（使用 SQLHighlight colorize，禁止实例化 Monaco editor） */}
                    {m.sql && (
                      <div className="my-1.5 overflow-hidden rounded-md border border-border bg-background">
                        <div className="flex items-center gap-1.5 border-b border-border px-2 py-1 text-xs text-muted-foreground">
                          {sqlSources(m.sql).length > 1 && (
                            <span className="inline-flex items-center gap-1 rounded-full border border-border-strong bg-surface-elevated px-1.5 py-0.5 text-foreground">
                              {t('query.ai.crossSource', '跨源查询 · {{list}}', {
                                list: sqlSources(m.sql).join(' × '),
                              })}
                            </span>
                          )}
                          <span className="ml-auto">
                            {t('query.ai.sqlExecuted', '本次实际执行的查询')}
                          </span>
                        </div>
                        <SQLHighlight
                          sql={m.sql}
                          compact
                          scrollable
                          minHeight="36px"
                          maxHeight="220px"
                          className="border-0 rounded-none"
                        />
                        <SqlCardActions
                          sql={m.sql}
                          onPreviewApply={onInsertSQL ? () => onInsertSQL(m.sql!) : undefined}
                          previewLabel={t('query.ai.previewChanges', '预览修改')}
                          onOpenInNewTab={onOpenInNewTab}
                          newTabLabel={t('query.ai.openInNewTab', '新建 SQL 标签打开')}
                          onRunInResultPanel={onRunInResultPanel}
                          runLabel={t('query.ai.runInResultPanel', '在结果区运行')}
                        />
                      </div>
                    )}

                    {!!m.evidence?.length && (
                      <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                        {t('query.ai.evidence', '依据')}:
                        {m.evidence.map((id) => {
                          const remote = id.includes('.');
                          return (
                            <span
                              key={id}
                              className="inline-flex items-center gap-1 rounded bg-background px-1 py-0.5 font-mono"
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
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Composer */}
      <div className="shrink-0 border-t border-border p-3">
        {/* 已附加选区 / 激活 Skill 上下文标签 */}
        {(effectiveSelection || activeSkill) && (
          <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
            {effectiveSelection && (
              <span className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-xs text-foreground">
                <span className="font-mono text-muted-foreground">
                  {t('query.ai.selectionBadge', '选区 L{{start}}-L{{end}}', {
                    start: effectiveSelection.start_line,
                    end: effectiveSelection.end_line,
                  })}
                </span>
                {pinnedSelection && (
                  <button
                    type="button"
                    aria-label={t('query.ai.clearSelection', '清除选区上下文')}
                    onClick={() => setPinnedSelection(null)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </span>
            )}
            {activeSkill && (
              <span className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 py-0.5 text-xs text-primary-ink">
                <SlidersHorizontal className="h-3 w-3" />
                <span>/{activeSkill.name}</span>
                <button
                  type="button"
                  aria-label={t('query.ai.skillClear', '清除技能')}
                  onClick={() => setActiveSkill(null)}
                  className="hover:text-foreground"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}
          </div>
        )}

        <div className="relative rounded-md border border-border bg-background p-2 focus-within:border-border-strong focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-1 focus-within:ring-offset-surface">
          {actionsOpen && (
            <div className="absolute bottom-full left-0 z-30 mb-2 min-w-48 overflow-hidden rounded-md border border-border bg-surface-elevated shadow-lg">
              <button
                type="button"
                disabled={!currentSql?.trim() || loading}
                onClick={() => {
                  setActionsOpen(false);
                  void send(sqlActionPrompt('explain'));
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-accent disabled:opacity-40"
              >
                <BookOpen className="h-3.5 w-3.5" />
                {t('query.ai.qaExplain', '解释当前 SQL')}
              </button>
              <button
                type="button"
                disabled={!currentSql?.trim() || loading}
                onClick={() => {
                  setActionsOpen(false);
                  void send(sqlActionPrompt('optimize'));
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-accent disabled:opacity-40"
              >
                <Wand2 className="h-3.5 w-3.5" />
                {t('query.ai.qaOptimize', '优化建议')}
              </button>
              {!currentSql?.trim() && (
                <div className="border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
                  {t('query.ai.qaNeedSql', '编辑器里有 SQL 时可用')}
                </div>
              )}
            </div>
          )}

          <div className="relative">
            {/* / Skill 快捷选择浮层 */}
            {slashMatch && matchedSkills.length > 0 && (
              <div className="absolute bottom-full left-0 z-20 mb-1 max-h-56 w-full overflow-auto rounded-md border border-border bg-surface shadow-lg">
                <div className="bg-surface-elevated px-2 py-1 text-xs font-medium text-muted-foreground">
                  {t('query.ai.skillsTitle', 'CPA 审计技能')}
                </div>
                {matchedSkills.map((skill) => (
                  <button
                    key={skill.name}
                    type="button"
                    onClick={() => pickSkill(skill)}
                    className="flex w-full flex-col items-start gap-0.5 px-2.5 py-1.5 text-left text-xs hover:bg-accent"
                  >
                    <span className="font-mono font-medium text-foreground">
                      /{skill.name}
                      {skill.title && skill.title !== skill.name ? ` · ${skill.title}` : ''}
                    </span>
                    {skill.description && (
                      <span className="line-clamp-1 text-muted-foreground">
                        {skill.description}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}

            {/* @ 选表浮层 */}
            {mentionCandidates.length > 0 && (
              <div className="absolute bottom-full left-0 z-10 mb-1 max-h-56 w-full overflow-auto rounded-md border border-border bg-surface shadow-lg">
                {mentionGroups.map((g) => (
                  <div key={g.label}>
                    <div className="flex items-center gap-1.5 bg-surface-elevated px-2 py-1 text-xs text-muted-foreground">
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          g.kind === 'local' ? 'bg-foreground' : 'bg-info'
                        }`}
                      />
                      {g.label}
                    </div>
                    {g.items.map((c) => {
                      const on = pickedRefs.has(c.ref);
                      return (
                        <button
                          key={c.ref}
                          type="button"
                          onClick={() => pickMention(c)}
                          className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs hover:bg-accent"
                        >
                          <span
                            className={`grid h-3.5 w-3.5 shrink-0 place-items-center rounded-sm border text-xs text-background ${
                              on ? 'border-foreground bg-foreground' : 'border-border'
                            }`}
                            aria-hidden
                          >
                            {on ? '✓' : ''}
                          </span>
                          <span className="truncate font-mono text-xs">{c.display}</span>
                          {!!c.rowCount && (
                            <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                              {c.kind === 'connection'
                                ? t('query.ai.mentionRowsApprox', '约 {{n}} 行', { n: c.rowCount })
                                : t('query.ai.mentionRows', '{{n}} 行', { n: c.rowCount })}
                            </span>
                          )}
                        </button>
                      );
                    })}
                    {!!mentionQuota.overflow[g.items[0].sourceId] && (
                      <div className="px-2 py-1 text-xs text-muted-foreground">
                        {t('query.ai.mentionMore', '还有 {{n}} 张，继续输入以缩小范围', {
                          n: mentionQuota.overflow[g.items[0].sourceId],
                        })}
                      </div>
                    )}
                  </div>
                ))}
                <div className="border-t border-border px-2 py-1 text-xs text-muted-foreground">
                  {t('query.ai.mentionFoot', '选中数据库表会自动把该连接加入本轮范围')}
                </div>
              </div>
            )}

            <Textarea
              ref={composerRef}
              rows={2}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onFocus={() => setActionsOpen(false)}
              onCompositionStart={() => { composingRef.current = true; }}
              onCompositionEnd={() => { composingRef.current = false; }}
              onKeyDown={(e) => {
                if (composingRef.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                if (e.key !== 'Enter' || e.shiftKey) return;
                e.preventDefault();
                if (slashMatch && matchedSkills.length) pickSkill(matchedSkills[0]);
                else if (mentionCandidates.length) pickMention(mentionCandidates[0]);
                else void send();
              }}
              placeholder={
                configured
                  ? t('query.ai.composerPlaceholder', '问数据智能体…')
                  : t('query.ai.unconfiguredTitle', '尚未配置 AI 模型')
              }
              aria-label={t('query.ai.composerLabel', '向数据智能体提问')}
              className="min-h-0 resize-none border-0 bg-transparent p-1 leading-5 caret-primary focus-visible:ring-0 focus-visible:ring-offset-0"
              disabled={loading || !configured}
            />
            <div className="mt-2 flex items-center justify-between gap-2">
              <Button
                type="button"
                variant="quiet"
                size="icon"
                onClick={() => setActionsOpen((v) => !v)}
                disabled={!configured}
                title={t('query.ai.moreActions', '更多动作')}
                aria-label={t('query.ai.moreActions', '更多动作')}
                aria-expanded={actionsOpen}
              >
                <Plus className="h-4 w-4" />
              </Button>
              {loading ? (
                <Button
                  type="button"
                  size="icon"
                  variant="subtle"
                  onClick={() => abortRef.current?.abort()}
                  title={t('query.ai.stop', '停止')}
                  aria-label={t('query.ai.stop', '停止')}
                >
                  <Square className="h-4 w-4" />
                </Button>
              ) : (
                <Button
                  type="button"
                  size="icon"
                  disabled={!configured || !input.trim()}
                  onClick={() => void send()}
                  title={t('query.ai.send', '发送')}
                  aria-label={t('query.ai.send', '发送')}
                >
                  <Send className="h-4 w-4" />
                </Button>
              )}
            </div>
          </div>
        </div>
        <details className="mt-2 text-xs text-muted-foreground">
          <summary className="w-fit cursor-pointer rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
            {t('query.ai.usageHelp', '使用说明')}
          </summary>
          <div className="mt-2 space-y-2 leading-relaxed">
            <p>{t('query.ai.agentEmpty', '问我关于你数据的任何问题。我会查看表结构、验证真实取值、试跑只读查询后再回答;输入 @ 可指定表。')}</p>
            <p>{t('query.ai.agentHint', '智能体会执行只读、限行、可取消的探查查询；最终 SQL 先预览差异，确认后写入编辑器')}</p>
          </div>
        </details>
      </div>
    </section>
  );
  return dock ? createPortal(panel, dock) : panel;
}
