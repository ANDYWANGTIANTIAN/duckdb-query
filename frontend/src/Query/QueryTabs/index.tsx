import * as React from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Code, FileText, GitMerge, Layers, Table2, Plus, X, ScanSearch, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import type { AgentWorkbenchTab } from "@/api";
import { SQLPreview } from "../components/SQLPreview";
import { SQLQueryPanel } from "../SQLQuery";
import type { SqlTabImperativeHandler } from "../SQLQuery/SQLQueryPanel";
import { MarkdownPagePanel } from "../MarkdownPage/MarkdownPagePanel";
import { JoinQueryPanel } from "../JoinQuery";
import { SetOperationsPanel } from "../SetOperations";
import { PivotPanel } from "../PivotTable/PivotPanel";
import { InsightsPanel } from '../Insights/InsightsPanel';
import { useGlobalHistory } from "../hooks/useGlobalHistory";
import type { SelectedTable } from "@/types/SelectedTable";
import type {
  JoinRestoreRequest,
  TableSource,
  UseQueryWorkspaceReturn,
} from "@/hooks/useQueryWorkspace";
import type { JoinWorkspacePersistence } from "@/Query/JoinQuery/joinWorkspaceSnapshot";
import { extractJoinWorkspaceFromSql } from "@/Query/JoinQuery/joinWorkspaceSnapshot";
import type { GlobalHistoryItem } from "../hooks/useGlobalHistory";
import { useDatabaseConnections } from "@/hooks/useDatabaseConnections";
import { detectFederatedPreviewSource } from "./detectFederatedPreviewSource";
import { SQLChangePreviewDialog } from "../SQLQuery/ai/SQLChangePreviewDialog";
import { AiChatDrawer } from "../SQLQuery/ai/AiChatDrawer";
import {
  agentChatBus,
  useAgentChatBus,
  type AgentSelectionContext,
  type SelectionRangePayload,
  type WorkbenchTabId,
} from "../SQLQuery/ai/agentChatBus";
import { useAiStatus } from "@/hooks/useAiStatus";
import { useFederatedQueryDetection } from "@/hooks/useFederatedQueryDetection";
import { getTableName } from "@/utils/tableUtils";
import { registerWorkbenchCommand, queueWorkbenchCommand } from "../workbenchCommands";
import { IS_DEMO } from '@/demo/isDemo';

/**
 * 查询标签组件（graphite redesign）
 *
 * - 标签即编辑器：可同时开多个 SQL / Markdown 标签；JOIN / 集合 / 透视是「构建器」标签，
 *   各一个实例，可关闭、可从「+」重新打开（默认全部打开，功能入口不减少）。
 * - 标签内容 KeepAlive：首次激活才挂载，切走只隐藏，保留编辑器与构建器状态。
 * - 历史 / 收藏 / 运行记录移到左侧资源面板，经 QueryTabsHandle.loadSql 回填。
 */

export type QueryTabKind = WorkbenchTabId;

interface WorkbenchTab {
  id: string;
  kind: QueryTabKind;
  /** SQL 或 Markdown 标签序号（标题 SQL 1、SQL 2… / Markdown 1…） */
  seq?: number;
  /** 自定义标签标题（AI 创建或用户重命名 Markdown/SQL 页时设置） */
  title?: string;
  source?: TableSource;
}

function normalizeTabTitle(value?: string | null): string {
  return (value ?? '').trim().toLowerCase().replace(/\s+/g, '');
}

const KIND_META: Record<QueryTabKind, { labelKey: string; icon: React.ComponentType<{ className?: string }> }> = {
  sql: { labelKey: "query.tabs.sql", icon: Code },
  markdown: { labelKey: "query.tabs.markdown", icon: FileText },
  join: { labelKey: "query.tabs.join", icon: GitMerge },
  set: { labelKey: "query.tabs.set", icon: Layers },
  pivot: { labelKey: "query.tabs.pivot", icon: Table2 },
  explore: { labelKey: "insights.title", icon: ScanSearch },
};

const DEFAULT_TABS: WorkbenchTab[] = [
  { id: "sql-1", kind: "sql", seq: 1 },
  { id: "join", kind: "join" },
  { id: "set", kind: "set" },
  { id: "pivot", kind: "pivot" },
  ...(!IS_DEMO ? [{ id: 'explore', kind: 'explore' as const }] : []),
];

interface QueryTabsProps {
  onResultViewRequest?: (view: 'metrics' | 'table') => void;
  taskActions?: React.ReactNode;
  isWorkspaceActive?: boolean;
  onRestoreSqlTables?: (tables: SelectedTable[]) => void;
  /** 当前激活标签的类型（驱动左侧选表模式），与 useQueryWorkspace.currentTab 同步 */
  activeTab: string;
  onTabChange: (tab: string) => void;
  selectedTablesByTab: Record<string, SelectedTable[]>;
  onExecute: (
    sql: string,
    source?: TableSource,
    options?: {
      baseSql?: string;
      propagateError?: boolean;
      batch?: import('@/types/queryWorkspace').ExecutionBatchInfo;
    }
  ) => Promise<void>;
  onDisplayPreview?: UseQueryWorkspaceReturn['displayQueryPreview'];
  onRemoveTable?: (table: SelectedTable) => void;
  /** 取消回调 */
  onCancel?: () => void;
  /** 是否正在取消 */
  isCancelling?: boolean;
  /** 预览 SQL（来自异步任务等） */
  previewSQL?: string;
  previewNonce?: number;
  joinRestoreRequest?: JoinRestoreRequest | null;
  restoreJoinWorkspace?: (snapshot: JoinRestoreRequest['snapshot']) => void;
  onClearJoinRestoreRequest?: () => void;
  onOpenAiSettings?: () => void;
}

/** 供外部(资源面板的历史/收藏、图表下钻、命令面板)把 SQL 回填进编辑器。 */
export interface QueryTabsHandle {
  loadSql: (
    sql: string,
    type?: string,
    options?: { joinSnapshot?: GlobalHistoryItem['joinSnapshot']; source?: TableSource }
  ) => void;
  openQuackQuery: (service: { id: string; name: string }, sql?: string) => void;
}

export const QueryTabs = React.forwardRef<QueryTabsHandle, QueryTabsProps>(({
  onResultViewRequest,
  taskActions,
  isWorkspaceActive = true,
  onRestoreSqlTables,
  activeTab,
  onTabChange,
  selectedTablesByTab,
  onExecute,
  onDisplayPreview,
  onRemoveTable,
  onCancel,
  isCancelling,
  previewSQL: externalPreviewSQL,
  previewNonce: externalPreviewNonce,
  joinRestoreRequest,
  restoreJoinWorkspace,
  onClearJoinRestoreRequest,
  onOpenAiSettings,
}, ref) => {
  const joinPersistenceRef = React.useRef<JoinWorkspacePersistence | null>(null);
  const { t, i18n } = useTranslation('common');

  // ===== 标签模型 =====
  const [tabs, setTabs] = React.useState<WorkbenchTab[]>(DEFAULT_TABS);
  const tabsRef = React.useRef<WorkbenchTab[]>(DEFAULT_TABS);
  tabsRef.current = tabs;
  const [activeTabId, setActiveTabId] = React.useState<string>(() =>
    DEFAULT_TABS.find((tab) => tab.kind === activeTab)?.id ?? DEFAULT_TABS[0].id
  );
  const activeTabIdRef = React.useRef<string>(activeTabId);
  activeTabIdRef.current = activeTabId;
  const [visited, setVisited] = React.useState<Set<string>>(() => new Set([activeTabId]));
  /** 最近一次激活的 SQL 标签：历史/下钻回填的目标 */
  const lastSqlTabIdRef = React.useRef<string>("sql-1");
  const sqlSeqRef = React.useRef(1);
  const mdSeqRef = React.useRef(0);
  const sqlDraftsRef = React.useRef<Record<string, string>>({ 'sql-1': '' });
  const initialSqlByTabRef = React.useRef<Record<string, string>>({});
  const sqlTabHandlersRef = React.useRef<Map<string, SqlTabImperativeHandler>>(new Map());
  const sqlChangeCallbacksRef = React.useRef<Map<string, (sql: string) => void>>(new Map());
  const sqlTabRegisterCallbacksRef = React.useRef<
    Map<string, (handler: SqlTabImperativeHandler | null) => void>
  >(new Map());
  const markdownDraftsRef = React.useRef<Record<string, string>>({});
  const [markdownDrafts, setMarkdownDrafts] = React.useState<Record<string, string>>({});
  const [draftRevision, setDraftRevision] = React.useState(0);
  const activeTabObj = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];
  const [sqlTablesById, setSqlTablesById] = React.useState<Record<string, SelectedTable[]>>(() => ({ 'sql-1': selectedTablesByTab.sql || [] }));
  const incomingSqlTables = selectedTablesByTab.sql;
  React.useEffect(() => {
    if (activeTabObj?.kind === 'sql' && activeTabObj.source?.type !== 'quack') {
      setSqlTablesById((previous) => ({ ...previous, [activeTabId]: incomingSqlTables || [] }));
    }
  }, [incomingSqlTables]);
  const selectedTables = activeTabObj?.kind === 'sql'
    ? sqlTablesById[activeTabId] || [] : selectedTablesByTab[activeTab] || [];

  const tabLabel = React.useCallback(
    (tab: WorkbenchTab): string => {
      if (tab.title?.trim()) return tab.title.trim();
      if (tab.kind === 'sql') {
        return `${tab.source?.type === 'quack' ? `${tab.source.connectionName} · ` : ''}SQL ${tab.seq ?? ''}`.trim();
      }
      if (tab.kind === 'markdown') {
        const base = t('query.tabs.markdown', 'Markdown');
        return tab.seq ? `${base} ${tab.seq}` : base;
      }
      return t(KIND_META[tab.kind].labelKey);
    },
    [t],
  );

  const getSqlChangeHandler = React.useCallback((tabId: string) => {
    let cb = sqlChangeCallbacksRef.current.get(tabId);
    if (!cb) {
      cb = (sql: string) => {
        if (sqlDraftsRef.current[tabId] === sql) return;
        sqlDraftsRef.current[tabId] = sql;
        setDraftRevision((v) => v + 1);
      };
      sqlChangeCallbacksRef.current.set(tabId, cb);
    }
    return cb;
  }, []);

  const getSqlTabRegisterHandler = React.useCallback((tabId: string) => {
    let cb = sqlTabRegisterCallbacksRef.current.get(tabId);
    if (!cb) {
      cb = (handler: SqlTabImperativeHandler | null) => {
        if (handler) {
          sqlTabHandlersRef.current.set(tabId, handler);
        } else {
          sqlTabHandlersRef.current.delete(tabId);
        }
      };
      sqlTabRegisterCallbacksRef.current.set(tabId, cb);
    }
    return cb;
  }, []);

  const activate = React.useCallback(
    (id: string, list: WorkbenchTab[] = tabsRef.current) => {
      const target = list.find((tab) => tab.id === id);
      if (!target) return;
      activeTabIdRef.current = id;
      setActiveTabId(id);
      setVisited((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
      if (target.kind === 'sql') {
        lastSqlTabIdRef.current = id;
        onRestoreSqlTables?.(sqlTablesById[id] || []);
      }
      if (target.kind !== activeTab) onTabChange(target.kind);
    },
    [activeTab, onTabChange, onRestoreSqlTables, sqlTablesById]
  );

  /** 打开（或聚焦）某类标签；SQL / Markdown 每次新建。返回目标标签 id。 */
  const openTab = React.useCallback(
    (kind: QueryTabKind, options?: { title?: string }): string => {
      const currentTabs = tabsRef.current;
      if (kind === 'sql') {
        sqlSeqRef.current += 1;
        const id = `sql-${sqlSeqRef.current}`;
        const trimmedTitle = options?.title?.trim();
        const newTab: WorkbenchTab = {
          id,
          kind: 'sql',
          seq: sqlSeqRef.current,
          ...(trimmedTitle ? { title: trimmedTitle } : {}),
        };
        const next = [...currentTabs, newTab];
        sqlDraftsRef.current[id] = '';
        tabsRef.current = next;
        setTabs(next);
        activate(id, next);
        return id;
      }
      if (kind === 'markdown') {
        mdSeqRef.current += 1;
        const id = `md-${mdSeqRef.current}`;
        const trimmedTitle = options?.title?.trim();
        const newTab: WorkbenchTab = {
          id,
          kind: 'markdown',
          seq: mdSeqRef.current,
          ...(trimmedTitle ? { title: trimmedTitle } : {}),
        };
        const next = [...currentTabs, newTab];
        markdownDraftsRef.current[id] = '';
        setMarkdownDrafts((prev) => ({ ...prev, [id]: '' }));
        tabsRef.current = next;
        setTabs(next);
        activate(id, next);
        return id;
      }
      const existing = currentTabs.find((tab) => tab.kind === kind);
      if (existing) {
        activate(existing.id, currentTabs);
        return existing.id;
      }
      const next = [...currentTabs, { id: kind, kind }];
      tabsRef.current = next;
      setTabs(next);
      activate(kind, next);
      return kind;
    },
    [activate]
  );

  const closeTab = React.useCallback(
    (id: string) => {
      const currentTabs = tabsRef.current;
      const index = currentTabs.findIndex((tab) => tab.id === id);
      if (index < 0) return;
      let next = currentTabs.filter((tab) => tab.id !== id);
      if (next.length === 0) {
        sqlSeqRef.current += 1;
        const fallbackId = `sql-${sqlSeqRef.current}`;
        sqlDraftsRef.current[fallbackId] = '';
        next = [{ id: fallbackId, kind: 'sql', seq: sqlSeqRef.current }];
      }
      tabsRef.current = next;
      setTabs(next);
      delete sqlDraftsRef.current[id];
      delete initialSqlByTabRef.current[id];
      sqlTabHandlersRef.current.delete(id);
      sqlChangeCallbacksRef.current.delete(id);
      sqlTabRegisterCallbacksRef.current.delete(id);
      if (id in markdownDraftsRef.current) {
        delete markdownDraftsRef.current[id];
        setMarkdownDrafts((prev) => {
          if (!(id in prev)) return prev;
          const copy = { ...prev };
          delete copy[id];
          return copy;
        });
      }
      setVisited((prev) => {
        const copy = new Set(prev);
        copy.delete(id);
        return copy;
      });
      if (lastSqlTabIdRef.current === id) {
        lastSqlTabIdRef.current = next.find((tab) => tab.kind === 'sql')?.id ?? '';
      }
      if (id === activeTabIdRef.current) activate(next[Math.max(0, index - 1)].id, next);
    },
    [activate]
  );

  // 外部改变模式（JOIN 恢复、AI 插入要求回到 SQL、单测受控）→ 激活该类标签
  React.useEffect(() => {
    if (activeTabObj?.kind === activeTab) return;
    const kind = activeTab as QueryTabKind;
    if (!KIND_META[kind]) return;
    const preferred =
      kind === 'sql'
        ? tabs.find((tab) => tab.id === lastSqlTabIdRef.current) ?? tabs.find((tab) => tab.kind === 'sql')
        : tabs.find((tab) => tab.kind === kind);
    if (preferred) {
      activate(preferred.id);
    } else {
      openTab(kind);
    }
    // eslint 规则未开启 exhaustive-deps；仅响应外部模式变化
  }, [activeTab]);

  // ===== 全局数据智能体对话:单例挂载,四个查询 Tab 共用同一份对话上下文 =====
  const chatStatus = useAiStatus('data_qa');
  const chatBus = useAgentChatBus();
  const aiLocale: 'zh' | 'en' = i18n.language?.startsWith('zh') ? 'zh' : 'en';
  const activeSql = chatBus.sqlByTab[activeTab as WorkbenchTabId];
  const { attachDatabases: chatAttachDatabases } = useFederatedQueryDetection({
    sql: activeSql ?? '',
    selectedTables,
    debounceMs: 300,
    enabled: chatStatus.configured && activeTabObj?.source?.type !== 'quack',
  });
  const [agentPreview, setAgentPreview] = React.useState<{
    targetId: string | null;
    target: 'full' | 'selection';
    selectionRange?: SelectionRangePayload | null;
    summary?: string;
    beforeSql: string;
    afterSql: string;
    stale: boolean;
  } | null>(null);
  const [pendingAgentSql, setPendingAgentSql] = React.useState<{
    targetId: string;
    sql: string;
    selectionRange?: SelectionRangePayload | null;
  } | null>(null);

  const handleOpenSqlInNewTab = React.useCallback((sql: string) => {
    const newId = openTab('sql');
    sqlDraftsRef.current[newId] = sql;
    initialSqlByTabRef.current[newId] = sql;
    setPreviewTargetId(newId);
    setLoadedSqlPreview(sql);
    setPreviewSeq((s) => s + 1);
    setDraftRevision((v) => v + 1);
  }, [openTab]);

  const handleAgentInsertSql = React.useCallback(
    (
      sql: string,
      options?: {
        target?: 'full' | 'selection' | 'new_tab';
        selection?: AgentSelectionContext | null;
        summary?: string;
      },
    ) => {
      if (options?.target === 'new_tab') {
        handleOpenSqlInNewTab(sql);
        return;
      }
      const target =
        activeTabObj?.kind === 'sql'
          ? activeTabObj
          : tabs.find((tab) => tab.id === lastSqlTabIdRef.current && tab.kind === 'sql') ??
            tabs.find((tab) => tab.kind === 'sql');
      const activeSelection = options?.selection ?? chatBus.selectionByTab.sql ?? null;
      if (options?.target === 'selection' && activeSelection?.sql) {
        setAgentPreview({
          targetId: target?.id ?? null,
          target: 'selection',
          selectionRange: {
            start_line: activeSelection.start_line,
            start_column: activeSelection.start_column,
            end_line: activeSelection.end_line,
            end_column: activeSelection.end_column,
          },
          summary: options.summary,
          beforeSql: activeSelection.sql,
          afterSql: sql,
          stale: false,
        });
        return;
      }
      setAgentPreview({
        targetId: target?.id ?? null,
        target: 'full',
        summary: options?.summary,
        beforeSql: target ? sqlDraftsRef.current[target.id] ?? '' : '',
        afterSql: sql,
        stale: false,
      });
    },
    [activeTabObj, tabs, chatBus.selectionByTab.sql, handleOpenSqlInNewTab],
  );

  const applyAgentPreview = () => {
    if (!agentPreview) return;
    if (agentPreview.targetId && !tabs.some((tab) => tab.id === agentPreview.targetId)) return;
    if (agentPreview.target === 'selection' && agentPreview.selectionRange) {
      const targetId = agentPreview.targetId ?? openTab('sql');
      if (agentPreview.targetId) activate(targetId);
      setPendingAgentSql({
        targetId,
        sql: agentPreview.afterSql,
        selectionRange: agentPreview.selectionRange,
      });
      setAgentPreview(null);
      return;
    }
    const currentSql = agentPreview.targetId ? sqlDraftsRef.current[agentPreview.targetId] ?? '' : '';
    if (currentSql !== agentPreview.beforeSql) {
      setAgentPreview({ ...agentPreview, beforeSql: currentSql, stale: true });
      return;
    }
    const targetId = agentPreview.targetId ?? openTab('sql');
    if (agentPreview.targetId) activate(targetId);
    setPendingAgentSql({ targetId, sql: agentPreview.afterSql });
    setAgentPreview(null);
  };

  React.useEffect(() => {
    if (!pendingAgentSql || activeTabObj?.id !== pendingAgentSql.targetId || !isWorkspaceActive) return;
    // Keep the existing inserter, including system LIMIT provenance, after the target registers.
    const timer = window.setTimeout(() => {
      if (pendingAgentSql.selectionRange) {
        const replaced = agentChatBus.applySelectionReplace(
          pendingAgentSql.sql,
          pendingAgentSql.selectionRange,
        );
        if (!replaced) {
          agentChatBus.insertSql(pendingAgentSql.sql);
        }
      } else {
        agentChatBus.insertSql(pendingAgentSql.sql);
      }
      setPendingAgentSql(null);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [pendingAgentSql, activeTabObj?.id, isWorkspaceActive]);

  // Hooks
  const { addToHistory } = useGlobalHistory();
  const { connections } = useDatabaseConnections();

  const handleRunSqlInResultPanel = React.useCallback(
    async (sql: string) => {
      const trimmed = sql.trim();
      if (!trimmed) return;
      const source = detectFederatedPreviewSource(trimmed, connections);
      await onExecute(trimmed, source, { baseSql: trimmed });
    },
    [connections, onExecute],
  );

  React.useEffect(
    () => agentChatBus.registerResultRunner(handleRunSqlInResultPanel),
    [handleRunSqlInResultPanel],
  );

  // SQL 预览状态：只回填给目标 SQL 标签
  const [loadedSqlPreview, setLoadedSqlPreview] = React.useState<string | undefined>(undefined);
  const [previewTargetId, setPreviewTargetId] = React.useState<string>("sql-1");
  // 同一串 SQL 重复加载（如重复下钻同一桶）时,字符串 prop 不变不会触发回填,用序号强制触发
  const [previewSeq, setPreviewSeq] = React.useState(0);
  const [previewDialogOpen, setPreviewDialogOpen] = React.useState(false);
  const [previewDialogSql, setPreviewDialogSql] = React.useState<string | null>(null);
  const [previewSource, setPreviewSource] = React.useState<TableSource | undefined>(undefined);
  const [isPreviewExecuting, setIsPreviewExecuting] = React.useState(false);

  /** 查找可复用的非 Quack SQL 标签（不触发激活） */
  const findReusableSqlTab = React.useCallback((): string | null => {
    if (activeTabObj?.kind === 'sql' && activeTabObj.source?.type !== 'quack') return activeTabObj.id;
    const last = tabs.find((tab) => tab.id === lastSqlTabIdRef.current && tab.kind === 'sql' && tab.source?.type !== 'quack')
      ?? tabs.find((tab) => tab.kind === 'sql' && tab.source?.type !== 'quack');
    return last?.id ?? null;
  }, [activeTabObj, tabs]);

  /** 回填目标：当前 SQL 标签 > 最近的 SQL 标签 > 新建 */
  const resolveSqlTarget = React.useCallback((): string => {
    const reusableId = findReusableSqlTab();
    if (reusableId) {
      if (reusableId !== activeTabObj?.id) {
        activate(reusableId);
      }
      return reusableId;
    }
    return openTab('sql');
  }, [findReusableSqlTab, activeTabObj?.id, activate, openTab]);

  const openQuackQuery = React.useCallback((service: { id: string; name: string }, sql = '') => {
    const currentTabs = tabsRef.current;
    const existing = sql.trim() ? currentTabs.find((tab) => tab.kind === 'sql'
      && tab.source?.type === 'quack' && tab.source.connectionId === service.id
      && sqlDraftsRef.current[tab.id] === sql) : undefined;
    if (existing) {
      activate(existing.id, currentTabs);
      setPreviewDialogOpen(false);
      agentChatBus.setOpen(false);
      return;
    }
    const seq = ++sqlSeqRef.current;
    const tab: WorkbenchTab = { id: `sql-${seq}`, kind: 'sql', seq,
      source: { type: 'quack', connectionId: service.id, connectionName: service.name } };
    const next = [...currentTabs, tab];
    sqlDraftsRef.current[tab.id] = sql;
    initialSqlByTabRef.current[tab.id] = sql;
    tabsRef.current = next;
    setTabs(next);
    activate(tab.id, next);
    setPreviewTargetId(tab.id);
    setLoadedSqlPreview(sql);
    setPreviewSeq((value) => value + 1);
    setPreviewDialogOpen(false);
    agentChatBus.setOpen(false);
  }, [activate]);

  React.useEffect(() => registerWorkbenchCommand('openQuackQuery', openQuackQuery), [openQuackQuery]);

  const handleLoadSQL = (
    sql: string,
    type: string = 'sql',
    options?: {
      joinSnapshot?: GlobalHistoryItem['joinSnapshot'];
      source?: TableSource;
      newTabIfDirty?: boolean;
    },
    showPreviewDialog = true,
  ) => {
    if (options?.source?.type === 'quack' && options.source.connectionId) {
      openQuackQuery({ id: options.source.connectionId, name: options.source.connectionName ?? options.source.connectionId }, sql);
      return;
    }
    if (type === 'join' && options?.joinSnapshot && restoreJoinWorkspace) {
      restoreJoinWorkspace(options.joinSnapshot);
      return;
    }

    const { sql: sqlBody, snapshot } = extractJoinWorkspaceFromSql(sql);

    if (type === 'join' && snapshot && restoreJoinWorkspace) {
      restoreJoinWorkspace(snapshot);
      return;
    }

    let targetId: string;
    if (options?.newTabIfDirty) {
      const candidateId = findReusableSqlTab();
      if (!candidateId || sqlDraftsRef.current[candidateId]?.trim()) {
        targetId = openTab('sql');
      } else {
        if (candidateId !== activeTabObj?.id) {
          activate(candidateId);
        }
        targetId = candidateId;
      }
    } else {
      targetId = resolveSqlTarget();
    }

    setPreviewTargetId(targetId);
    setLoadedSqlPreview(sqlBody);
    setPreviewSeq((s) => s + 1);
    setPreviewDialogSql(sqlBody);
    setPreviewSource(undefined);
    setPreviewDialogOpen(showPreviewDialog);
  };

  // 外部(资源面板、图表下钻)回填 SQL 的入口
  React.useImperativeHandle(ref, () => ({
    loadSql: (sql, type, options) => handleLoadSQL(sql, type, options),
    openQuackQuery,
  }));

  // 命令面板：新建标签 / 载入 SQL；非 SQL 标签激活时，SQL 专属命令给出提示而不是排队到别的标签
  const handleLoadRef = React.useRef(handleLoadSQL);
  handleLoadRef.current = handleLoadSQL;
  React.useEffect(() => {
    const offs = [
      registerWorkbenchCommand('newTab', (kind = 'sql') => void openTab(kind)),
      registerWorkbenchCommand('loadSql', (sql: string) => handleLoadRef.current(sql)),
      registerWorkbenchCommand('openTableQuery', (sql: string) =>
        handleLoadRef.current(sql, 'sql', { newTabIfDirty: true }, false)
      ),
    ];
    if (activeTabObj?.kind !== 'sql') {
      const sqlOnly = () => toast.info(t('command.sqlOnly', '该操作用于 SQL 标签'));
      offs.push(
        registerWorkbenchCommand('run', sqlOnly),
        registerWorkbenchCommand('runAsync', sqlOnly),
        registerWorkbenchCommand('format', sqlOnly),
        registerWorkbenchCommand('insertText', (text: string) => {
          resolveSqlTarget();
          // 目标 SQL 标签激活后会注册 insertText，排队补发
          window.setTimeout(() => queueWorkbenchCommand('insertText', text), 0);
        }),
      );
    }
    return () => offs.forEach((off) => off());
  }, [openTab, activeTabObj?.kind, resolveSqlTarget, t]);

  // 联邦数据源推断较慢，弹窗打开后再算，避免阻塞 Dialog 显示
  React.useEffect(() => {
    if (!previewDialogOpen || !previewDialogSql) return;
    const source = detectFederatedPreviewSource(previewDialogSql, connections);
    setPreviewSource(source);
  }, [previewDialogOpen, previewDialogSql, connections]);

  const handlePreviewDialogExecute = React.useCallback(
    async (sql: string) => {
      setIsPreviewExecuting(true);
      try {
        await onExecute(sql, previewSource);
        setPreviewDialogOpen(false);
      } finally {
        setIsPreviewExecuting(false);
      }
    },
    [onExecute, previewSource]
  );

  // 外部预填(数据源页"去查询"、异步任务预览)与内部加载合并为同一通道,后写者生效。
  // 不能用 externalPreviewSQL ?? loadedSqlPreview:App 层 previewQuery 初始是 ''(非 nullish),
  // 且一旦设置过就不清空,会永久遮住内部通道的回填。
  React.useEffect(() => {
    if (externalPreviewSQL) {
      setPreviewTargetId(resolveSqlTarget());
      setLoadedSqlPreview(externalPreviewSQL);
      setPreviewSeq((s) => s + 1);
    }
  }, [externalPreviewSQL, externalPreviewNonce]);

  // 创建包装后的执行函数，自动记录到全局历史
  const createWrappedExecute = React.useCallback(
    (type: 'join' | 'set' | 'pivot' | 'sql') =>
      async (
        sql: string,
        source?: TableSource,
        options?: {
          baseSql?: string;
          propagateError?: boolean;
          batch?: import('@/types/queryWorkspace').ExecutionBatchInfo;
        }
      ) => {
        if (!onExecute) return;
        const startTime = Date.now();
        const joinSnapshot =
          type === 'join' ? joinPersistenceRef.current?.getSnapshot() : undefined;
        try {
          await onExecute(sql, source, options);
          addToHistory({
            type,
            sql,
            executionTime: Date.now() - startTime,
            ...(joinSnapshot ? { joinSnapshot } : {}),
          });
        } catch (err) {
          addToHistory({
            type,
            sql,
            error: (err as Error)?.message || String(err),
            ...(joinSnapshot ? { joinSnapshot } : {}),
          });
          throw err; // 重新抛出，让 Panel 处理错误 UI
        }
      },
    [onExecute, addToHistory]
  );

  // 为各面板创建特定的执行函数（memoized 避免不必要的重渲染）
  const handleJoinExecute = React.useMemo(
    () => createWrappedExecute('join'),
    [createWrappedExecute]
  );

  // 仅记录历史、不重跑：服务端/联邦 JOIN 走 onDisplayPreview 展示已取结果，
  // 绕过了 createWrappedExecute 的历史包装，需在执行成功后单独补记。
  const recordJoinHistory = React.useCallback(
    (sql: string, executionTime: number) => {
      const joinSnapshot = joinPersistenceRef.current?.getSnapshot();
      addToHistory({
        type: 'join',
        sql,
        executionTime,
        ...(joinSnapshot ? { joinSnapshot } : {}),
      });
    },
    [addToHistory]
  );
  const handleSetExecute = React.useMemo(
    () => createWrappedExecute('set'),
    [createWrappedExecute]
  );
  const handlePivotExecute = React.useMemo(
    () => createWrappedExecute('pivot'),
    [createWrappedExecute]
  );
  const handleInsightsExecute = React.useMemo(() => createWrappedExecute('sql'), [createWrappedExecute]);

  const handleUpdateTabTitle = React.useCallback((tabId: string, nextTitle: string) => {
    const trimmed = nextTitle.trim();
    const next = tabsRef.current.map((tab) =>
      tab.id === tabId ? { ...tab, title: trimmed || undefined } : tab,
    );
    tabsRef.current = next;
    setTabs(next);
  }, []);

  const handleMarkdownContentChange = React.useCallback((tabId: string, nextContent: string) => {
    markdownDraftsRef.current[tabId] = nextContent;
    setMarkdownDrafts((prev) =>
      prev[tabId] === nextContent ? prev : { ...prev, [tabId]: nextContent },
    );
  }, []);

  const resolveEditableSqlTab = React.useCallback(
    (tabId?: string | null, title?: string | null): WorkbenchTab | undefined => {
      const sqlTabs = tabsRef.current.filter(
        (tab) => tab.kind === 'sql' && tab.source?.type !== 'quack',
      );
      if (tabId) {
        const byId = sqlTabs.find((tab) => tab.id === tabId);
        if (byId) return byId;
      }
      const normTitle = normalizeTabTitle(title);
      if (normTitle) {
        const byTitle = sqlTabs.find((tab) => normalizeTabTitle(tabLabel(tab)) === normTitle);
        if (byTitle) return byTitle;
      }
      const activeSqlTab = sqlTabs.find((tab) => tab.id === activeTabIdRef.current);
      if (activeSqlTab) return activeSqlTab;
      const lastSqlTab = sqlTabs.find((tab) => tab.id === lastSqlTabIdRef.current);
      return lastSqlTab ?? sqlTabs[0];
    },
    [tabLabel],
  );

  const handleSqlTabAction = React.useCallback(
    (action: {
      actionId: string;
      operation: 'create' | 'update' | 'execute';
      tabId?: string | null;
      title: string;
      sql: string;
      autoExecute?: boolean;
    }): { tabId: string; title: string; previousSql?: string; executed: boolean } => {
      if (action.operation === 'create') {
        const newId = openTab('sql', { title: action.title });
        const createdTab = tabsRef.current.find((tab) => tab.id === newId);
        sqlDraftsRef.current[newId] = action.sql;
        initialSqlByTabRef.current[newId] = action.sql;
        const handler = sqlTabHandlersRef.current.get(newId);
        if (handler) {
          handler.setSql(action.sql);
        } else {
          setPreviewTargetId(newId);
          setLoadedSqlPreview(action.sql);
          setPreviewSeq((s) => s + 1);
        }
        setDraftRevision((v) => v + 1);
        const shouldExecute = Boolean(action.autoExecute && action.sql.trim());
        if (shouldExecute) {
          void handleRunSqlInResultPanel(action.sql);
        }
        return {
          tabId: newId,
          title: createdTab ? tabLabel(createdTab) : action.title || 'SQL',
          executed: shouldExecute,
        };
      }

      if (action.operation === 'update') {
        const target = resolveEditableSqlTab(action.tabId, action.title);
        if (!target) {
          const newId = openTab('sql', { title: action.title });
          const createdTab = tabsRef.current.find((tab) => tab.id === newId);
          sqlDraftsRef.current[newId] = action.sql;
          initialSqlByTabRef.current[newId] = action.sql;
          setPreviewTargetId(newId);
          setLoadedSqlPreview(action.sql);
          setPreviewSeq((s) => s + 1);
          setDraftRevision((v) => v + 1);
          const shouldExecute = Boolean(action.autoExecute && action.sql.trim());
          if (shouldExecute) {
            void handleRunSqlInResultPanel(action.sql);
          }
          return {
            tabId: newId,
            title: createdTab ? tabLabel(createdTab) : action.title || 'SQL',
            previousSql: '',
            executed: shouldExecute,
          };
        }

        const handler = sqlTabHandlersRef.current.get(target.id);
        const previousSql = handler?.getSql() ?? sqlDraftsRef.current[target.id] ?? '';
        sqlDraftsRef.current[target.id] = action.sql;
        initialSqlByTabRef.current[target.id] = action.sql;
        if (handler) {
          handler.setSql(action.sql);
        } else {
          setPreviewTargetId(target.id);
          setLoadedSqlPreview(action.sql);
          setPreviewSeq((s) => s + 1);
        }
        activate(target.id, tabsRef.current);
        setDraftRevision((v) => v + 1);
        const shouldExecute = Boolean(action.autoExecute && action.sql.trim());
        if (shouldExecute) {
          void handleRunSqlInResultPanel(action.sql);
        }
        return {
          tabId: target.id,
          title: tabLabel(target),
          previousSql,
          executed: shouldExecute,
        };
      }

      // operation === 'execute'
      const target = resolveEditableSqlTab(action.tabId, action.title);
      if (target) {
        activate(target.id, tabsRef.current);
      }
      const currentTabSql = target
        ? sqlTabHandlersRef.current.get(target.id)?.getSql() ?? sqlDraftsRef.current[target.id] ?? ''
        : '';
      const sqlToRun = action.sql?.trim() ? action.sql : currentTabSql;
      const shouldExecute = action.autoExecute !== false && Boolean(sqlToRun.trim());
      if (shouldExecute) {
        void handleRunSqlInResultPanel(sqlToRun);
      }
      return {
        tabId: target?.id ?? activeTabIdRef.current,
        title: target ? tabLabel(target) : action.title || 'SQL',
        executed: shouldExecute,
      };
    },
    [activate, handleRunSqlInResultPanel, openTab, resolveEditableSqlTab, tabLabel],
  );

  const handleUndoSqlTabAction = React.useCallback(
    (tabId: string, previousSql: string) => {
      const target = tabsRef.current.find((tab) => tab.id === tabId && tab.kind === 'sql');
      if (!target) return;
      sqlDraftsRef.current[tabId] = previousSql;
      initialSqlByTabRef.current[tabId] = previousSql;
      const handler = sqlTabHandlersRef.current.get(tabId);
      if (handler) {
        handler.setSql(previousSql);
      } else {
        setPreviewTargetId(tabId);
        setLoadedSqlPreview(previousSql);
        setPreviewSeq((s) => s + 1);
      }
      activate(tabId, tabsRef.current);
      setDraftRevision((v) => v + 1);
    },
    [activate],
  );

  const handleFocusTab = React.useCallback(
    (tabId: string) => {
      activate(tabId, tabsRef.current);
    },
    [activate],
  );

  const handleMarkdownPageAction = React.useCallback(
    (action: {
      actionId: string;
      operation: 'create' | 'update';
      tabId?: string | null;
      title: string;
      content: string;
      mode?: 'replace' | 'append';
    }): { tabId: string; title: string } => {
      const mdTabs = tabsRef.current.filter((tab) => tab.kind === 'markdown');
      const byId = action.tabId ? mdTabs.find((tab) => tab.id === action.tabId) : undefined;
      const normTitle = normalizeTabTitle(action.title);
      const byTitle = normTitle
        ? mdTabs.find((tab) => normalizeTabTitle(tabLabel(tab)) === normTitle)
        : undefined;
      const activeMd =
        action.operation === 'update'
          ? mdTabs.find((tab) => tab.id === activeTabIdRef.current)
          : undefined;
      const target = byId ?? byTitle ?? activeMd;

      if (target) {
        const existingContent = markdownDraftsRef.current[target.id] ?? '';
        const nextContent =
          action.mode === 'append' && existingContent.trim()
            ? `${existingContent.trimEnd()}\n\n${action.content}`
            : action.content;
        markdownDraftsRef.current[target.id] = nextContent;
        setMarkdownDrafts((prev) => ({ ...prev, [target.id]: nextContent }));
        const trimmedTitle = action.title?.trim();
        let nextTabs = tabsRef.current;
        if (trimmedTitle && target.title !== trimmedTitle) {
          nextTabs = tabsRef.current.map((tab) =>
            tab.id === target.id ? { ...tab, title: trimmedTitle } : tab,
          );
          tabsRef.current = nextTabs;
          setTabs(nextTabs);
        }
        activate(target.id, nextTabs);
        return {
          tabId: target.id,
          title: trimmedTitle || tabLabel(target),
        };
      }

      const newId = openTab('markdown', { title: action.title });
      markdownDraftsRef.current[newId] = action.content;
      setMarkdownDrafts((prev) => ({ ...prev, [newId]: action.content }));
      const createdTab = tabsRef.current.find((tab) => tab.id === newId);
      return {
        tabId: newId,
        title: createdTab ? tabLabel(createdTab) : action.title || t('query.markdown.defaultTitle', 'Markdown'),
      };
    },
    [activate, openTab, t, tabLabel],
  );

  const workbenchTabs = React.useMemo<AgentWorkbenchTab[]>(() => {
    void draftRevision;
    return tabs.map((tab) => {
      const item: AgentWorkbenchTab = {
        id: tab.id,
        title: tabLabel(tab),
        kind: tab.kind,
        active: tab.id === activeTabObj?.id,
      };
      if (tab.kind === 'sql') {
        item.content =
          sqlTabHandlersRef.current.get(tab.id)?.getSql() ?? sqlDraftsRef.current[tab.id] ?? '';
      } else if (tab.kind === 'markdown') {
        item.content = markdownDraftsRef.current[tab.id] ?? markdownDrafts[tab.id] ?? '';
      }
      return item;
    });
  }, [tabs, activeTabObj?.id, markdownDrafts, draftRevision, tabLabel]);

  const renderPanel = (tab: WorkbenchTab) => {
    const isActive = tab.id === activeTabObj?.id;
    switch (tab.kind) {
      case 'explore':
        return <InsightsPanel selectedTables={selectedTablesByTab.explore || []} onExecute={handleInsightsExecute} onResultViewRequest={onResultViewRequest} onCancel={onCancel} isCancelling={isCancelling} />;
      case 'sql':
        return (
          <SQLQueryPanel
            isActive={isActive && isWorkspaceActive}
            editorFill
            initialSQL={initialSqlByTabRef.current[tab.id] ?? ''}
            onSqlChange={getSqlChangeHandler(tab.id)}
            onRegisterTabHandler={getSqlTabRegisterHandler(tab.id)}
            selectedTables={tab.source?.type === 'quack' ? [] : sqlTablesById[tab.id] || []}
            executionSource={tab.source}
            onExecute={onExecute}
            onCancel={onCancel}
            isCancelling={isCancelling}
            previewSQL={tab.id === previewTargetId ? loadedSqlPreview : undefined}
            previewNonce={tab.id === previewTargetId ? previewSeq : undefined}
            onOpenAiSettings={onOpenAiSettings}
          />
        );
      case 'markdown':
        return (
          <MarkdownPagePanel
            title={tabLabel(tab)}
            content={markdownDrafts[tab.id] ?? ''}
            onTitleChange={(nextTitle) => handleUpdateTabTitle(tab.id, nextTitle)}
            onContentChange={(nextContent) => handleMarkdownContentChange(tab.id, nextContent)}
            onOpenSqlInNewTab={handleOpenSqlInNewTab}
            onRunSql={handleRunSqlInResultPanel}
          />
        );
      case 'join':
        return (
          <JoinQueryPanel
            selectedTables={selectedTablesByTab.join || []}
            onExecute={handleJoinExecute}
            onDisplayPreview={onDisplayPreview}
            onRecordHistory={recordJoinHistory}
            onRemoveTable={onRemoveTable}
            onCancel={onCancel}
            isCancelling={isCancelling}
            persistenceRef={joinPersistenceRef}
            joinRestoreRequest={joinRestoreRequest}
            onClearJoinRestoreRequest={onClearJoinRestoreRequest}
          />
        );
      case 'set':
        return (
          <SetOperationsPanel
            selectedTables={selectedTablesByTab.set || []}
            onExecute={handleSetExecute}
            onRemoveTable={onRemoveTable}
          />
        );
      case 'pivot':
        return (
          <PivotPanel
            selectedTables={selectedTablesByTab.pivot || []}
            onExecute={handlePivotExecute}
          />
        );
    }
  };

  return (
    <>
      {agentPreview && <SQLChangePreviewDialog
        beforeSql={agentPreview.beforeSql}
        afterSql={agentPreview.afterSql}
        target={agentPreview.target}
        selectionRange={agentPreview.selectionRange}
        summary={agentPreview.summary}
        targetLabel={(() => {
          if (!agentPreview.targetId) return t('command.newSqlTab', '新建 SQL 标签');
          const found = tabs.find((tab) => tab.id === agentPreview.targetId);
          return found ? tabLabel(found) : `SQL ${agentPreview.targetId}`;
        })()}
        stale={agentPreview.stale}
        targetClosed={!!agentPreview.targetId && !tabs.some((tab) => tab.id === agentPreview.targetId)}
        onCancel={() => setAgentPreview(null)}
        onApply={applyAgentPreview}
      />}
      <SQLPreview
        sql={previewDialogSql}
        open={previewDialogOpen}
        onOpenChange={setPreviewDialogOpen}
        onExecute={handlePreviewDialogExecute}
        isExecuting={isPreviewExecuting}
      />

      <div className="flex h-full flex-col bg-background">
        <div className="flex h-10 shrink-0 items-stretch border-b border-border bg-surface">
        <div
          role="tablist"
          aria-label={t('query.tabs.label', '查询标签')}
          className="flex h-full min-w-0 flex-1 items-stretch overflow-x-auto overflow-y-hidden pl-1"
        >
          {tabs.map((tab) => {
            const Icon = KIND_META[tab.kind].icon;
            const active = tab.id === activeTabObj?.id;
            return (
              <div
                key={tab.id}
                className={cn(
                  'group relative flex max-w-56 shrink-0 items-center border-r border-border text-sm',
                  active ? 'bg-background text-foreground' : 'text-muted-foreground hover:bg-surface-hover hover:text-foreground'
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  onKeyDown={(event) => {
                    const index = tabs.findIndex((item) => item.id === tab.id);
                    const nextIndex = event.key === 'ArrowRight' ? (index + 1) % tabs.length
                      : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
                      : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
                    if (nextIndex < 0) return;
                    event.preventDefault();
                    activate(tabs[nextIndex].id);
                    document.getElementById(`query-tab-${tabs[nextIndex].id}`)?.focus();
                  }}
                  aria-controls={`query-tabpanel-${tab.id}`}
                  id={`query-tab-${tab.id}`}
                  onClick={() => activate(tab.id)}
                  onAuxClick={(e) => {
                    if (e.button === 1) closeTab(tab.id);
                  }}
                  className="flex h-full min-w-0 items-center gap-2 pl-3 pr-1 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{tabLabel(tab)}</span>
                </button>
                <button
                  type="button"
                  onClick={() => closeTab(tab.id)}
                  aria-label={`${t('query.result.closeTab', '关闭')} ${tabLabel(tab)}`}
                  className={cn(
                    'mr-1.5 grid h-5 w-5 place-items-center rounded text-muted-foreground hover:bg-surface-active hover:text-foreground focus-visible:opacity-100',
                    active ? 'opacity-100' : 'opacity-100 sm:opacity-0 group-hover:opacity-100'
                  )}
                >
                  <X className="h-3 w-3" />
                </button>
                {active && (
                  <>
                    <span aria-hidden className="absolute inset-x-0 -bottom-px h-px bg-background" />
                    <span aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 bg-primary" />
                  </>
                )}
              </div>
            );
          })}
        </div>
          <div className="flex shrink-0 items-center gap-1 px-2" data-aligned-row>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t('query.tabs.new', '新建标签')}
                title={t('query.tabs.new', '新建标签')}
                className="grid h-7 w-7 shrink-0 place-items-center text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <Plus className="h-4 w-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-48">
              {(Object.keys(KIND_META) as QueryTabKind[]).filter((kind) => !IS_DEMO || kind !== 'explore').map((kind) => {
                const Icon = KIND_META[kind].icon;
                const label =
                  kind === 'sql'
                    ? t('command.newSqlTab', '新建 SQL 标签')
                    : kind === 'markdown'
                      ? t('query.tabs.newMarkdown', '新建 Markdown 页')
                      : t(KIND_META[kind].labelKey);
                return (
                  <DropdownMenuItem key={kind} onSelect={() => openTab(kind)} className="gap-2">
                    <Icon className="h-4 w-4 text-muted-foreground" />
                    {label}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
          {taskActions && <><span className="mx-1 h-4 w-px bg-border" />{taskActions}</>}
          {!IS_DEMO && activeTabObj?.source?.type !== 'quack' && (
            <>
              <span className="mx-1 h-4 w-px bg-border" />
              <Button
                type="button"
                variant={chatBus.open ? 'subtle' : 'quiet'}
                size="sm"
                className={cn(
                  'h-7 gap-1.5 px-2 text-xs font-medium',
                  chatBus.open && 'text-primary'
                )}
                onClick={() => agentChatBus.toggle()}
                aria-pressed={chatBus.open}
                aria-label={t('query.ai.assistant', 'AI 助手')}
                title={t('query.ai.assistantTooltip', '打开 / 关闭右侧 AI 对话栏 (⌘L / Ctrl+L)')}
              >
                <Sparkles className="h-3.5 w-3.5 shrink-0" />
                <span>{t('query.ai.assistant', 'AI 助手')}</span>
              </Button>
            </>
          )}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-hidden">
          {tabs.map((tab) =>
            visited.has(tab.id) || tab.id === activeTabObj?.id ? (
              <div
                key={tab.id}
                id={`query-tabpanel-${tab.id}`}
                role="tabpanel"
                aria-labelledby={`query-tab-${tab.id}`}
                data-state={tab.id === activeTabObj?.id ? 'active' : 'inactive'}
                className={cn('h-full overflow-auto', tab.id !== activeTabObj?.id && 'hidden')}
              >
                {renderPanel(tab)}
              </div>
            ) : null
          )}
        </div>
      </div>

      {/* 全局数据智能体:单例挂载,对话与滚动位置跨标签保留;经停靠位渲染到工作台右侧 */}
      {!IS_DEMO && (
        <AiChatDrawer
          open={chatBus.open && activeTabObj?.source?.type !== 'quack'}
          onClose={() => agentChatBus.setOpen(false)}
          selectedTables={(selectedTables || []).map((tbl) => getTableName(tbl))}
          attachDatabases={chatAttachDatabases}
          workbenchTabs={workbenchTabs}
          activeTabId={activeTabObj?.id ?? null}
          onInsertSQL={handleAgentInsertSql}
          onOpenInNewTab={handleOpenSqlInNewTab}
          onRunInResultPanel={handleRunSqlInResultPanel}
          onSqlTabAction={handleSqlTabAction}
          onUndoSqlTabAction={handleUndoSqlTabAction}
          onFocusTab={handleFocusTab}
          onMarkdownPageAction={handleMarkdownPageAction}
          onOpenChart={(spec, queryId) => agentChatBus.openChartInResultPanel(spec, queryId)}
          currentSql={activeSql}
          currentSelection={chatBus.selectionByTab[activeTab as WorkbenchTabId] ?? null}
          lastExecution={chatBus.lastExecution}
          configured={chatStatus.configured}
          onOpenAiSettings={onOpenAiSettings}
          locale={aiLocale}
        />
      )}
    </>
  );
});
QueryTabs.displayName = 'QueryTabs';
