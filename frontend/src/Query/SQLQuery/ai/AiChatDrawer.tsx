import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { QueryClientContext } from '@tanstack/react-query';
import {
  BookOpen,
  FileCode2,
  FileDown,
  FileText,
  GitFork,
  History,
  Loader2,
  MessageSquarePlus,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Table2,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useDatabaseConnections } from '@/hooks/useDatabaseConnections';
import { showErrorToast } from '@/utils/toastHelpers';
import { invalidateAfterTableCreate } from '@/utils/cacheInvalidation';
import {
  deleteAiSession,
  forkAiSession,
  getAiSession,
  listAiSessions,
  listAiSkills,
  sendAgentUiResponse,
  streamAgent,
  type AgentEvent,
  type AgentLastExecutionContext,
  type AgentMessage,
  type AgentReferencedTable,
  type AgentSelectionContext,
  type AgentWorkbenchTab,
  type AiSessionSummary,
  type AiSkillItem,
  type DataQaResult,
} from '@/api';
import {
  buildAllAttachDatabases,
  candidateToReferencedTable,
  loadScopeCandidates,
  mergeReferencedTables,
  parseDroppedTablePayload,
  sqlSourcesFrom,
  type ConnectionLite,
  type ScopeCandidate,
} from './agentScope';
import { useAiDock } from './aiDockContext';
import {
  agentChatBus,
  DUCKQUERY_TABLE_DRAG_MIME,
  useAgentChatBus,
} from './agentChatBus';
import { AiComposer } from './AiComposer';
import { AiMessageItem } from './AiMessageItem';
import { SQLChangePreviewDialog } from './SQLChangePreviewDialog';
import {
  buildAuditWorkpaperMarkdown,
  deriveMarkdownTitle,
  exportMarkdownDocument,
  type DrawerMsg,
  type MarkdownPageActionPayload,
  type MarkdownPageActionResult,
  type SqlInsertOptions,
  type SqlTabActionItem,
  type SqlTabActionPayload,
  type SqlTabActionResult,
  type UiRequestItem,
} from './aiTypes';

export { buildAuditWorkpaperMarkdown, type SqlInsertOptions };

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

export interface AiChatDrawerProps {
  open: boolean;
  onClose: () => void;
  /** 选中表名，作为辅助提示（不限制全局数据源访问） */
  selectedTables: string[];
  /** 联邦表所属外部库；与 useDatabaseConnections() 合并后自动全部可用 */
  attachDatabases?: { alias: string; connectionId: string }[];
  /** 当前工作台打开的标签页快照（供 AI 识别 SQL 1 / Markdown 页等） */
  workbenchTabs?: AgentWorkbenchTab[];
  /** 当前激活标签页 ID */
  activeTabId?: string | null;
  /** 把 assistant 给出的 SQL 插入编辑器；可视化构建面板(JOIN/集合/透视)无编辑器时可不传 */
  onInsertSQL?: (sql: string, options?: SqlInsertOptions) => void;
  /** 在新建 SQL 标签中打开 SQL */
  onOpenInNewTab?: (sql: string) => void;
  /** 直接在下方结果区运行 SQL（进入运行记录 / DataGrid / ChartView / 财务级 Excel 导出） */
  onRunInResultPanel?: (sql: string) => void | Promise<void>;
  /** 在下方图表区打开 AI 推荐的图表 */
  onOpenChart?: (spec: Record<string, unknown>, queryId?: string) => void;
  /** AI 直接创建/修改/执行 SQL 标签页 */
  onSqlTabAction?: (action: SqlTabActionPayload) => SqlTabActionResult;
  /** 撤销某次 AI 对 SQL 标签页的修改 */
  onUndoSqlTabAction?: (tabId: string, previousSql: string) => void;
  /** 切换聚焦到指定工作台标签页 */
  onFocusTab?: (tabId: string) => void;
  /** AI 创建/更新 Markdown 页面（也用于普通回复「生成 Markdown 页面」） */
  onMarkdownPageAction?: (action: MarkdownPageActionPayload) => MarkdownPageActionResult;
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

function isTableDragEvent(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false;
  const types = Array.from(dt.types || []);
  if (types.includes(DUCKQUERY_TABLE_DRAG_MIME)) return true;
  if (types.includes('text/plain') && !types.includes('Files')) return true;
  return false;
}

export function AiChatDrawer({
  open,
  onClose,
  selectedTables,
  attachDatabases,
  workbenchTabs,
  activeTabId,
  onInsertSQL,
  onOpenInNewTab,
  onRunInResultPanel,
  onOpenChart,
  onSqlTabAction,
  onUndoSqlTabAction,
  onFocusTab,
  onMarkdownPageAction,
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
  const { connections: dbConnections } = useDatabaseConnections();

  const [messages, setMessages] = useState<DrawerMsg[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [typing, setTyping] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<AiSessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [skills, setSkills] = useState<AiSkillItem[]>([]);
  const [activeSkill, setActiveSkill] = useState<AiSkillItem | null>(null);
  const [pinnedSelection, setPinnedSelection] = useState<AgentSelectionContext | null>(null);
  const [referencedTables, setReferencedTables] = useState<AgentReferencedTable[]>([]);
  const [candidates, setCandidates] = useState<ScopeCandidate[] | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [diffPreviewAction, setDiffPreviewAction] = useState<SqlTabActionItem | null>(null);

  const listRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const typewriterRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const skillsLoadedRef = useRef(false);
  const confirmedSaveTableRef = useRef(false);
  const dragDepthRef = useRef(0);
  const handledActionIdsRef = useRef<Set<string>>(new Set());
  const candidatesLoadingRef = useRef(false);

  const onSqlTabActionRef = useRef(onSqlTabAction);
  onSqlTabActionRef.current = onSqlTabAction;
  const onMarkdownPageActionRef = useRef(onMarkdownPageAction);
  onMarkdownPageActionRef.current = onMarkdownPageAction;

  const dock = useAiDock();

  const effectiveSelection = pinnedSelection ?? currentSelection ?? null;
  const effectiveLastExecution = lastExecution ?? chatBus.lastExecution ?? null;

  const connectionLites: ConnectionLite[] = useMemo(
    () =>
      (dbConnections || []).map((c) => ({
        id: c.id,
        name: c.name,
        type: String(c.type),
        status: c.status,
      })),
    [dbConnections],
  );

  const allAttachDatabases = useMemo(
    () => buildAllAttachDatabases(connectionLites, attachDatabases),
    [connectionLites, attachDatabases],
  );

  const clearTypewriter = () => {
    if (typewriterRef.current) {
      clearInterval(typewriterRef.current);
      typewriterRef.current = null;
    }
    setTyping(false);
  };

  // 内容渐进流式：仅在未收到真实 text_delta（旧版非流式回包）时作为平滑兜底
  const startTypewriter = (index: number, full: string) => {
    clearTypewriter();
    if (!full) return;
    setTyping(true);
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

  // 懒加载可用 CPA 审计 Skills
  useEffect(() => {
    if (!open || skillsLoadedRef.current) return;
    if (typeof listAiSkills !== 'function') return;
    skillsLoadedRef.current = true;
    listAiSkills()
      .then((items) => setSkills(Array.isArray(items) ? items : []))
      .catch(() => setSkills([]));
  }, [open]);

  // 消费来自数据源右键「引用到 AI 对话」推送的引用表
  useEffect(() => {
    if (!open || chatBus.pendingReferencedTables.length === 0) return;
    const incoming = agentChatBus.consumeReferencedTables();
    if (incoming.length > 0) {
      setReferencedTables((prev) => mergeReferencedTables(prev, incoming));
      window.setTimeout(() => composerRef.current?.focus(), 0);
    }
  }, [open, chatBus.pendingReferencedTables]);

  const requestCandidates = useCallback(() => {
    if (candidates !== null || candidatesLoadingRef.current) return;
    candidatesLoadingRef.current = true;
    loadScopeCandidates(connectionLites)
      .then((items) => setCandidates(items))
      .catch(() => setCandidates([]))
      .finally(() => {
        candidatesLoadingRef.current = false;
      });
  }, [candidates, connectionLites]);

  // 连接列表变动时允许 @ 候选重新加载
  useEffect(() => {
    setCandidates(null);
  }, [connectionLites]);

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
        selectionOverride?: AgentSelectionContext | null;
      },
    ) => {
      clearTypewriter();
      confirmedSaveTableRef.current = false;

      const selectionPayload =
        options?.selectionOverride !== undefined
          ? options.selectionOverride
          : effectiveSelection;

      const turnReferencedTables = [...referencedTables];
      setReferencedTables([]);

      // 确保本轮引用的外部表所属连接也在 attach_databases 中
      const attachMap = new Map(allAttachDatabases.map((d) => [d.connection_id, d]));
      for (const tb of turnReferencedTables) {
        if (tb.source === 'external' && tb.connection_id && tb.alias && !attachMap.has(tb.connection_id)) {
          attachMap.set(tb.connection_id, { alias: tb.alias, connection_id: tb.connection_id });
        }
      }
      const mergedAttachDatabases = Array.from(attachMap.values());

      const userMsg: DrawerMsg = {
        role: 'user',
        content: text,
        ...(turnReferencedTables.length ? { referencedTables: turnReferencedTables } : {}),
      };
      const pending: DrawerMsg = {
        role: 'assistant',
        content: '',
        thinking: '',
        steps: [],
        sqlProposals: [],
        sqlTabActions: [],
        markdownPageActions: [],
        chartProposals: [],
        uiRequests: [],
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
        if (ev.event === 'sql_tab_action') {
          if (handledActionIdsRef.current.has(ev.action_id)) return;
          handledActionIdsRef.current.add(ev.action_id);
          const autoExecute = Boolean(ev.auto_execute && ev.safe && ev.validated);
          const result = onSqlTabActionRef.current?.({
            actionId: ev.action_id,
            operation: ev.operation,
            tabId: ev.tab_id,
            title: ev.title,
            sql: ev.sql,
            autoExecute,
          });
          const actionItem: SqlTabActionItem = {
            action_id: ev.action_id,
            operation: ev.operation,
            tab_id: ev.tab_id,
            resolvedTabId: result?.tabId ?? ev.tab_id ?? undefined,
            title: result?.title || ev.title,
            sql: ev.sql,
            summary: ev.summary,
            validated: ev.validated,
            safe: ev.safe,
            auto_execute: ev.auto_execute,
            executed: result?.executed ?? autoExecute,
            previousSql: result?.previousSql,
            undone: false,
          };
          patchPending((m) => ({
            ...m,
            sqlTabActions: [...(m.sqlTabActions || []), actionItem],
          }));
          return;
        }
        if (ev.event === 'markdown_page_action') {
          if (handledActionIdsRef.current.has(ev.action_id)) return;
          handledActionIdsRef.current.add(ev.action_id);
          const result = onMarkdownPageActionRef.current?.({
            actionId: ev.action_id,
            operation: ev.operation,
            tabId: ev.tab_id,
            title: ev.title,
            content: ev.content,
            mode: ev.mode,
          });
          patchPending((m) => ({
            ...m,
            markdownPageActions: [
              ...(m.markdownPageActions || []),
              {
                action_id: ev.action_id,
                operation: ev.operation,
                tab_id: ev.tab_id,
                resolvedTabId: result?.tabId ?? ev.tab_id ?? undefined,
                title: result?.title || ev.title,
                content: ev.content,
                mode: ev.mode,
                summary: ev.summary,
              },
            ],
          }));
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
            }));
          } else {
            patchPending((m) => ({
              ...m,
              content: '',
              sql: r.sql ?? null,
              evidence: r.evidence ?? [],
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

      const hintTables = Array.from(
        new Set([
          ...(selectedTables || []),
          ...turnReferencedTables.map((tb) => tb.ref),
        ]),
      );

      try {
        await streamAgent(
          {
            mode: 'data_qa',
            ...(activeSessionId ? { session_id: activeSessionId } : {}),
            input: { messages: [...history, { role: 'user', content: text }] },
            context: {
              include_all_datasources: true,
              tables: hintTables,
              attach_databases: mergedAttachDatabases,
              ...(workbenchTabs ? { workbench_tabs: workbenchTabs } : {}),
              ...(activeTabId !== undefined ? { active_tab_id: activeTabId } : {}),
              ...(turnReferencedTables.length
                ? { referenced_tables: turnReferencedTables }
                : {}),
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
      activeTabId,
      allAttachDatabases,
      currentSql,
      effectiveLastExecution,
      effectiveSelection,
      locale,
      messages,
      queryClient,
      referencedTables,
      selectedTables,
      t,
      termText,
      workbenchTabs,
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
      showErrorToast(t, e as Error, t('query.ai.sessionLoadFailed', '加载会话失败'));
    } finally {
      setSessionsLoading(false);
    }
  };

  const handleNewChat = () => {
    abortRef.current?.abort();
    clearTypewriter();
    handledActionIdsRef.current.clear();
    setMessages([]);
    setActiveSessionId(null);
    setPinnedSelection(null);
    setReferencedTables([]);
    setDiffPreviewAction(null);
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
      toast.success(t('query.ai.sessionForked', '已分叉为新会话'));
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
      toast.success(t('query.ai.sessionDeleted', '会话已删除'));
    } catch (e) {
      showErrorToast(t, e as Error, t('query.ai.sessionActionFailed', '会话操作失败'));
    }
  };

  const handleExportWorkpaper = async () => {
    if (!messages.length) {
      toast.info(t('query.ai.exportWorkpaperEmpty', '当前对话暂无可导出的内容'));
      return;
    }
    const markdown = buildAuditWorkpaperMarkdown(messages, {
      title: t('query.ai.agentTitle', '数据智能体'),
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    try {
      const exported = await exportMarkdownDocument(`audit-workpaper-${stamp}.md`, markdown);
      if (exported) {
        toast.success(t('query.ai.exportWorkpaperSuccess', '审计底稿已导出'));
      }
    } catch (e) {
      showErrorToast(t, e as Error, t('query.markdown.exportFailed', '导出 Markdown 失败'));
    }
  };

  const handleExportMarkdownPage = async (title: string, content: string) => {
    try {
      const exported = await exportMarkdownDocument(title, content);
      if (exported) {
        toast.success(t('query.ai.markdownPageExported', '已导出 Markdown 文件'));
      }
    } catch (e) {
      showErrorToast(t, e as Error, t('query.markdown.exportFailed', '导出 Markdown 失败'));
    }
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

  const handleToggleMentionCandidate = (cand: ScopeCandidate) => {
    setReferencedTables((prev) => {
      if (prev.some((tb) => tb.ref === cand.ref)) {
        return prev.filter((tb) => tb.ref !== cand.ref);
      }
      return mergeReferencedTables(prev, [candidateToReferencedTable(cand, connectionLites)]);
    });
  };

  const handleRemoveReferencedTable = (ref: string) => {
    setReferencedTables((prev) => prev.filter((tb) => tb.ref !== ref));
  };

  const handleUndoSqlAction = (action: SqlTabActionItem) => {
    const tabId = action.resolvedTabId ?? action.tab_id;
    if (!tabId || action.previousSql === undefined) return;
    onUndoSqlTabAction?.(tabId, action.previousSql);
    setMessages((prev) =>
      prev.map((m) =>
        m.sqlTabActions?.some((a) => a.action_id === action.action_id)
          ? {
              ...m,
              sqlTabActions: m.sqlTabActions.map((a) =>
                a.action_id === action.action_id ? { ...a, undone: true } : a,
              ),
            }
          : m,
      ),
    );
    toast.success(t('query.ai.sqlTabActionUndone', '已撤销修改'));
  };

  const handleRunSqlAction = (action: SqlTabActionItem) => {
    const tabId = action.resolvedTabId ?? action.tab_id;
    if (onSqlTabAction) {
      const result = onSqlTabAction({
        actionId: `${action.action_id}-run-${Date.now()}`,
        operation: 'execute',
        tabId,
        title: action.title,
        sql: action.sql,
        autoExecute: true,
      });
      setMessages((prev) =>
        prev.map((m) =>
          m.sqlTabActions?.some((a) => a.action_id === action.action_id)
            ? {
                ...m,
                sqlTabActions: m.sqlTabActions.map((a) =>
                  a.action_id === action.action_id
                    ? { ...a, executed: result.executed || true, resolvedTabId: result.tabId }
                    : a,
                ),
              }
            : m,
        ),
      );
      return;
    }
    if (onRunInResultPanel && action.sql.trim()) {
      void onRunInResultPanel(action.sql);
    }
  };

  const handleOpenReplyAsMarkdown = (content: string) => {
    if (!onMarkdownPageAction) return;
    const title = deriveMarkdownTitle(
      content,
      t('query.markdown.defaultTitle', '分析报告'),
    );
    const res = onMarkdownPageAction({
      actionId: `reply-md-${Date.now()}`,
      operation: 'create',
      title,
      content,
      mode: 'replace',
    });
    toast.success(
      t('query.ai.openAsMarkdownSuccess', '已打开 Markdown 页面：{{title}}', {
        title: res?.title || title,
      }),
    );
  };

  const knownAliases = allAttachDatabases.map((d) => d.alias);
  const sqlSources = (sql: string) => sqlSourcesFrom(sql, knownAliases);

  const sqlActionPrompt = (action: 'explain' | 'optimize') =>
    `${
      action === 'explain'
        ? t('query.ai.qaExplainLead', '请解释这段 SQL 在做什么（用中文，分点说明）：')
        : t('query.ai.qaOptimizeLead', '请帮我优化这段 SQL，并说明优化点和原因：')
    }\n\`\`\`sql\n${(currentSql || '').trim()}\n\`\`\``;

  const fillSqlAction = (action: 'explain' | 'optimize') => {
    setInput(sqlActionPrompt(action));
    composerRef.current?.focus();
  };

  const handleOpenChartCallback =
    onOpenChart ??
    ((spec: Record<string, unknown>, queryId?: string) => {
      agentChatBus.openChartInResultPanel(spec, queryId);
    });

  // 拖拽接收左侧表引用
  const handleDragEnter = (e: React.DragEvent<HTMLElement>) => {
    if (!isTableDragEvent(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLElement>) => {
    if (!isTableDragEvent(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!isDragOver) setIsDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLElement>) => {
    if (!isDragOver && dragDepthRef.current === 0) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLElement>) => {
    dragDepthRef.current = 0;
    setIsDragOver(false);
    const dropped = parseDroppedTablePayload(e.dataTransfer, connectionLites);
    if (!dropped) return;
    e.preventDefault();
    setReferencedTables((prev) => mergeReferencedTables(prev, [dropped]));
    composerRef.current?.focus();
  };

  const starterPrompts = [
    {
      key: 'tables',
      icon: Table2,
      label: t('query.ai.starterListTables', '查看当前库有哪些表'),
      prompt: t(
        'query.ai.starterListTablesPrompt',
        '请查看当前工作台有哪些可用的表，并简要说明各表内容',
      ),
    },
    {
      key: 'sql',
      icon: FileCode2,
      label: t('query.ai.starterWriteSql', '在 SQL 1 写一个汇总查询'),
      prompt: t(
        'query.ai.starterWriteSqlPrompt',
        '请在 SQL 1 中编写一个按关键维度汇总统计的 SQL 查询',
      ),
    },
    {
      key: 'markdown',
      icon: FileText,
      label: t('query.ai.starterMarkdownReport', '生成 Markdown 分析报告'),
      prompt: t(
        'query.ai.starterMarkdownReportPrompt',
        '请基于当前数据生成一份结构化的 Markdown 分析报告页面',
      ),
    },
  ];

  const panel = (
    <section
      aria-label={t('query.ai.agentTitle', '数据智能体')}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`relative flex h-full min-h-0 w-full flex-col bg-surface transition-shadow ${
        isDragOver ? 'ring-2 ring-inset ring-primary/60' : ''
      }`}
    >
      {/* 拖拽表引用遮罩 */}
      {isDragOver && (
        <div
          data-testid="ai-drop-overlay"
          className="pointer-events-none absolute inset-2 z-40 flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-primary/60 bg-primary/5 ring-2 ring-primary/60 backdrop-blur-xs"
        >
          <div className="flex h-10 w-10 items-center justify-center rounded-full border border-primary/40 bg-background text-primary-ink shadow-xs">
            <Table2 className="h-5 w-5" />
          </div>
          <p className="text-sm font-medium text-foreground">
            {t('query.ai.dropTableOverlayTitle', '松开以引用表到对话')}
          </p>
          <p className="px-4 text-center text-xs text-muted-foreground">
            {t('query.ai.dropTableOverlayHint', '仅作为重点参考，不限制访问其他数据源')}
          </p>
        </div>
      )}

      {/* 顶部标题栏：与 QueryTabs h-10 齐平 */}
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-border px-3">
        <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
          <Sparkles className="h-4 w-4 shrink-0 text-primary-ink" />
          <span className="truncate">{t('query.ai.agentTitle', '数据智能体')}</span>
        </span>
        <div className="flex items-center gap-0.5">
          {/* 会话历史下拉 */}
          <DropdownMenu
            onOpenChange={(nextOpen) => {
              if (nextOpen) void refreshSessions();
            }}
          >
            <DropdownMenuTrigger asChild>
              <Button
                variant="quiet"
                size="icon"
                className="h-7 w-7"
                title={t('query.ai.sessions', '历史会话')}
                aria-label={t('query.ai.sessions', '历史会话')}
              >
                <History className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuLabel className="flex items-center justify-between text-xs">
                <span>{t('query.ai.sessions', '历史会话')}</span>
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
                  {t('query.ai.sessionsLoading', '加载会话中…')}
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
                        className="rounded p-1 text-muted-foreground hover:text-error"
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
                size="icon"
                className="h-7 w-7"
                onClick={() => void handleExportWorkpaper()}
                title={t('query.ai.exportWorkpaper', '导出审计底稿 (.md)')}
                aria-label={t('query.ai.exportWorkpaper', '导出审计底稿 (.md)')}
              >
                <FileDown className="h-4 w-4" />
              </Button>
              <Button
                variant="quiet"
                size="icon"
                className="h-7 w-7"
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
            size="icon"
            className="h-7 w-7"
            onClick={onClose}
            title={t('common.close', '关闭')}
            aria-label={t('common.close', '关闭')}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* 消息滚动区 */}
      <div ref={listRef} className="min-h-0 min-w-0 flex-1 space-y-5 overflow-y-auto px-3.5 py-4">
        {!configured && (
          <div className="space-y-2.5 rounded-xl border border-border bg-surface-elevated p-4">
            <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
              <Sparkles className="h-4 w-4 shrink-0 text-primary-ink" />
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
          <div className="flex flex-col space-y-4 pt-3">
            <div className="space-y-1.5">
              <div className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface-elevated text-primary-ink">
                <Sparkles className="h-4 w-4" />
              </div>
              <h2 className="text-sm font-semibold text-foreground">
                {t('query.ai.emptyTitle', '数据智能体')}
              </h2>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t(
                  'query.ai.emptySubtitle',
                  '拖入左侧表即可引用，支持直接编辑 SQL 页与生成 Markdown 报告',
                )}
              </p>
            </div>

            {/* 推荐快捷提问卡片 */}
            <div className="space-y-1.5">
              {starterPrompts.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.key}
                    type="button"
                    disabled={loading}
                    onClick={() => void send(item.prompt)}
                    className="flex w-full items-center gap-2 rounded-lg border border-border/80 bg-surface-elevated px-3 py-2 text-left text-xs text-foreground transition-colors hover:border-border-strong hover:bg-surface-hover disabled:opacity-50"
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0 text-primary-ink" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>

            {/* 当前 SQL 快捷填充动作 */}
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                variant="subtle"
                size="sm"
                className="h-7 gap-1.5 px-2.5 text-xs"
                disabled={!currentSql?.trim() || loading}
                onClick={() => fillSqlAction('explain')}
              >
                <BookOpen className="h-3.5 w-3.5" />
                <span>{t('query.ai.qaExplain', '解释当前 SQL')}</span>
              </Button>
              <Button
                type="button"
                variant="subtle"
                size="sm"
                className="h-7 gap-1.5 px-2.5 text-xs"
                disabled={!currentSql?.trim() || loading}
                onClick={() => fillSqlAction('optimize')}
              >
                <Wand2 className="h-3.5 w-3.5" />
                <span>{t('query.ai.qaOptimizeCurrent', '优化当前 SQL')}</span>
              </Button>
            </div>

            {/* CPA 审计技能 */}
            {skills.length > 0 && (
              <div className="space-y-1.5 pt-1">
                <div className="text-xs font-medium text-muted-foreground">
                  {t('query.ai.skillsTitle', '审计技能')}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {skills.slice(0, 6).map((skill) => (
                    <button
                      key={skill.name}
                      type="button"
                      onClick={() => {
                        setActiveSkill(skill);
                        composerRef.current?.focus();
                      }}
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

        {messages.map((m, i) => (
          <AiMessageItem
            key={i}
            message={m}
            isStreaming={(loading || typing) && i === messages.length - 1}
            effectiveSelection={effectiveSelection}
            sqlSources={sqlSources}
            onInsertSQL={onInsertSQL}
            onOpenInNewTab={onOpenInNewTab}
            onRunInResultPanel={onRunInResultPanel}
            onOpenChart={handleOpenChartCallback}
            onFocusTab={onFocusTab}
            onOpenSqlDiff={(action) => setDiffPreviewAction(action)}
            onUndoSqlAction={onUndoSqlTabAction ? handleUndoSqlAction : undefined}
            onRunSqlAction={handleRunSqlAction}
            onExportMarkdown={handleExportMarkdownPage}
            onOpenReplyAsMarkdown={onMarkdownPageAction ? handleOpenReplyAsMarkdown : undefined}
            onRespondUiRequest={handleUiRequestRespond}
          />
        ))}
      </div>

      {/* 底部统一输入卡 */}
      <AiComposer
        input={input}
        onInputChange={setInput}
        loading={loading}
        configured={configured}
        currentSql={currentSql}
        referencedTables={referencedTables}
        onRemoveReferencedTable={handleRemoveReferencedTable}
        onToggleMentionCandidate={handleToggleMentionCandidate}
        candidates={candidates}
        onRequestCandidates={requestCandidates}
        skills={skills}
        activeSkill={activeSkill}
        onSelectSkill={(skill) => setActiveSkill(skill)}
        onClearSkill={() => setActiveSkill(null)}
        effectiveSelection={effectiveSelection}
        pinnedSelection={pinnedSelection}
        onClearPinnedSelection={() => setPinnedSelection(null)}
        onSend={send}
        onStop={() => abortRef.current?.abort()}
        onQuickSqlAction={(action) => void send(sqlActionPrompt(action))}
        composerRef={composerRef}
        dockKey={dock}
      />

      {/* SQL 标签页变更对比弹窗（单实例 Monaco Diff） */}
      {diffPreviewAction && diffPreviewAction.previousSql !== undefined && (
        <SQLChangePreviewDialog
          beforeSql={diffPreviewAction.previousSql}
          afterSql={diffPreviewAction.sql}
          targetLabel={diffPreviewAction.title}
          summary={diffPreviewAction.summary}
          stale={false}
          targetClosed={false}
          onCancel={() => setDiffPreviewAction(null)}
          onApply={() => {
            const tabId = diffPreviewAction.resolvedTabId ?? diffPreviewAction.tab_id;
            if (onSqlTabAction) {
              onSqlTabAction({
                actionId: `${diffPreviewAction.action_id}-reapply-${Date.now()}`,
                operation: 'update',
                tabId,
                title: diffPreviewAction.title,
                sql: diffPreviewAction.sql,
                autoExecute: false,
              });
            }
            setMessages((prev) =>
              prev.map((m) =>
                m.sqlTabActions?.some((a) => a.action_id === diffPreviewAction.action_id)
                  ? {
                      ...m,
                      sqlTabActions: m.sqlTabActions.map((a) =>
                        a.action_id === diffPreviewAction.action_id
                          ? { ...a, undone: false }
                          : a,
                      ),
                    }
                  : m,
              ),
            );
            setDiffPreviewAction(null);
          }}
        />
      )}
    </section>
  );

  return dock ? createPortal(panel, dock) : panel;
}
