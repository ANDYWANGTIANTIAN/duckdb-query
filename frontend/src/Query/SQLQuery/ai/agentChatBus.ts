/**
 * 全局数据智能体对话总线。
 *
 * 抽屉从 4 个查询面板各自挂载改为 QueryTabs 单例挂载(对话全局共用)后,
 * 面板与抽屉之间不再有 props 通道:开关状态、各面板的当前 SQL、
 * "插入编辑器"回填函数都经这里流转。极简 useSyncExternalStore 外部
 * store,不引状态库。
 */
import { useSyncExternalStore } from 'react';
import type { AgentReferencedTable } from '@/api';

export type WorkbenchTabId = 'sql' | 'markdown' | 'join' | 'set' | 'pivot' | 'explore';

export const DUCKQUERY_TABLE_DRAG_MIME = 'application/x-duckquery-table';

export interface AgentSelectionContext {
  sql: string;
  start_line: number;
  start_column: number;
  end_line: number;
  end_column: number;
}

export interface AgentLastExecutionContext {
  sql: string;
  status: 'success' | 'error';
  row_count?: number;
  columns?: { name: string; type: string }[];
  sample_rows?: Record<string, unknown>[];
  error_message?: string;
}

export interface PendingChatPrompt {
  prompt: string;
  autoSend?: boolean;
  selection?: AgentSelectionContext | null;
  nonce: number;
}

export interface SelectionRangePayload {
  start_line: number;
  start_column: number;
  end_line: number;
  end_column: number;
}

interface AgentChatBusState {
  open: boolean;
  /** 各面板最近的 SQL(编辑器内容/构建器生成),供「解释/优化当前 SQL」快捷动作用 */
  sqlByTab: Partial<Record<WorkbenchTabId, string>>;
  /** 各面板当前选区 SQL 与行列坐标 */
  selectionByTab: Partial<Record<WorkbenchTabId, AgentSelectionContext | null>>;
  /** 最近一次查询执行摘要（成功前 10 行样例或报错） */
  lastExecution: AgentLastExecutionContext | null;
  /** 外部（编辑器右键 / 结果区报错升级）发往对话栏的待消费请求 */
  pendingPrompt: PendingChatPrompt | null;
  /** 外部（数据源右键「引用到 AI 对话」）推送的待消费引用表 */
  pendingReferencedTables: AgentReferencedTable[];
}

const initialState = (): AgentChatBusState => ({
  open: false,
  sqlByTab: {},
  selectionByTab: {},
  lastExecution: null,
  pendingPrompt: null,
  pendingReferencedTables: [],
});

let state: AgentChatBusState = initialState();
let promptNonce = 0;
const listeners = new Set<() => void>();
let inserter: ((sql: string) => void) | null = null;
let selectionReplacer: ((sql: string, range: SelectionRangePayload) => boolean) | null = null;
let resultRunner: ((sql: string) => void | Promise<void>) | null = null;
let chartOpener: ((spec: Record<string, unknown>, queryId?: string) => void) | null = null;
let promptListener: ((payload: PendingChatPrompt) => void) | null = null;
let openRequester: (() => void) | null = null;

function emit() {
  listeners.forEach((l) => l());
}

function selectionsEqual(
  a: AgentSelectionContext | null | undefined,
  b: AgentSelectionContext | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.sql === b.sql &&
    a.start_line === b.start_line &&
    a.start_column === b.start_column &&
    a.end_line === b.end_line &&
    a.end_column === b.end_column
  );
}

export const agentChatBus = {
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  getState(): AgentChatBusState {
    return state;
  },
  setOpen(open: boolean) {
    if (state.open === open) return;
    state = { ...state, open };
    emit();
  },
  toggle() {
    state = { ...state, open: !state.open };
    emit();
  },
  setSql(tab: WorkbenchTabId, sql: string) {
    if (state.sqlByTab[tab] === sql) return;
    state = { ...state, sqlByTab: { ...state.sqlByTab, [tab]: sql } };
    emit();
  },
  setSelection(tab: WorkbenchTabId, selection: AgentSelectionContext | null) {
    if (selectionsEqual(state.selectionByTab[tab], selection)) return;
    state = {
      ...state,
      selectionByTab: { ...state.selectionByTab, [tab]: selection },
    };
    emit();
  },
  setLastExecution(execution: AgentLastExecutionContext | null) {
    state = { ...state, lastExecution: execution };
    emit();
  },
  openChatWithPrompt(options: {
    prompt: string;
    autoSend?: boolean;
    selection?: AgentSelectionContext | null;
  }) {
    promptNonce += 1;
    const payload: PendingChatPrompt = {
      prompt: options.prompt,
      autoSend: options.autoSend,
      selection: options.selection ?? null,
      nonce: promptNonce,
    };
    state = { ...state, open: true, pendingPrompt: payload };
    emit();
    openRequester?.();
    promptListener?.(payload);
  },
  sendToChat(
    prompt: string,
    options?: { autoSend?: boolean; selection?: AgentSelectionContext | null },
  ) {
    this.openChatWithPrompt({
      prompt,
      autoSend: options?.autoSend,
      selection: options?.selection,
    });
  },
  clearPendingPrompt(nonce?: number) {
    if (!state.pendingPrompt) return;
    if (nonce !== undefined && state.pendingPrompt.nonce !== nonce) return;
    state = { ...state, pendingPrompt: null };
    emit();
  },
  addReferencedTable(table: AgentReferencedTable) {
    const normalizedRef = table.ref.trim();
    if (!normalizedRef) return;
    const exists = state.pendingReferencedTables.some((item) => item.ref === normalizedRef);
    const nextPending = exists
      ? state.pendingReferencedTables.map((item) =>
          item.ref === normalizedRef ? { ...item, ...table, ref: normalizedRef } : item,
        )
      : [...state.pendingReferencedTables, { ...table, ref: normalizedRef }];
    state = {
      ...state,
      open: true,
      pendingReferencedTables: nextPending,
    };
    emit();
    openRequester?.();
  },
  consumeReferencedTables(): AgentReferencedTable[] {
    if (state.pendingReferencedTables.length === 0) return [];
    const consumed = state.pendingReferencedTables;
    state = { ...state, pendingReferencedTables: [] };
    emit();
    return consumed;
  },
  registerOpenRequester(fn: (() => void) | null) {
    openRequester = fn;
    return () => {
      if (openRequester === fn) openRequester = null;
    };
  },
  registerPromptListener(fn: ((payload: PendingChatPrompt) => void) | null) {
    promptListener = fn;
    return () => {
      if (promptListener === fn) promptListener = null;
    };
  },
  /** SQL 编辑器面板挂载时注册回填函数,卸载时传 null */
  registerInserter(fn: ((sql: string) => void) | null) {
    inserter = fn;
    return () => {
      if (inserter === fn) inserter = null;
    };
  },
  insertSql(sql: string) {
    inserter?.(sql);
  },
  registerSelectionReplacer(
    fn: ((sql: string, range: SelectionRangePayload) => boolean) | null,
  ) {
    selectionReplacer = fn;
    return () => {
      if (selectionReplacer === fn) selectionReplacer = null;
    };
  },
  applySelectionReplace(sql: string, range: SelectionRangePayload): boolean {
    if (!selectionReplacer) return false;
    return selectionReplacer(sql, range);
  },
  registerResultRunner(fn: ((sql: string) => void | Promise<void>) | null) {
    resultRunner = fn;
    return () => {
      if (resultRunner === fn) resultRunner = null;
    };
  },
  runSqlInResultPanel(sql: string) {
    return resultRunner?.(sql);
  },
  registerChartOpener(
    fn: ((spec: Record<string, unknown>, queryId?: string) => void) | null,
  ) {
    chartOpener = fn;
    return () => {
      if (chartOpener === fn) chartOpener = null;
    };
  },
  openChartInResultPanel(spec: Record<string, unknown>, queryId?: string) {
    chartOpener?.(spec, queryId);
  },
  /** 测试用:恢复初始状态 */
  __reset() {
    state = initialState();
    promptNonce = 0;
    inserter = null;
    selectionReplacer = null;
    resultRunner = null;
    chartOpener = null;
    promptListener = null;
    openRequester = null;
    emit();
  },
};

export function useAgentChatBus(): AgentChatBusState {
  return useSyncExternalStore(agentChatBus.subscribe, agentChatBus.getState);
}
