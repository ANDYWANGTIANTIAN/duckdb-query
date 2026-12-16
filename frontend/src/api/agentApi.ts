/**
 * 统一 Agent API：一个 Engine + 多个 mode + 两个 transport。
 *
 * - streamAgent → POST /api/ai/agent/stream (SSE)，主要供 data_qa 展示步骤/取消。
 * - runAgent    → POST /api/ai/agent/run (JSON)，供 generate_sql/repair_sql/
 *   explain_sql/suggest_chart 等一次性 mode。
 * 请求统一为 {mode, session_id?, input, context}；组件只调这两个函数,不各自拼协议。
 * 契约见 docs/API_CONTRACT_FE_BE.md §9.3。
 */

import { apiClient, normalizeResponse, handleApiError } from './client';
import { isTauri } from '../desktop/openExternal';

export interface AgentMessage {
  role: 'user' | 'assistant';
  content: string;
}

export type AgentMode =
  | 'data_qa'
  | 'generate_sql'
  | 'repair_sql'
  | 'explain_sql'
  | 'suggest_chart';

/** 用户选定的问数范围;缺省 = 不限制。后端据此裁目录并让 SQL 闸拒掉越界表。 */
export interface AgentScopePayload {
  local_mode: 'all' | 'tables' | 'none';
  local_tables: string[];
  /** 别名 → 选中表名(不含别名前缀);未列出的别名 = 该库整库 */
  alias_tables: Record<string, string[]>;
}

export interface AgentSelectionContext {
  sql: string;
  start_line: number;
  start_column: number;
  end_line: number;
  end_column: number;
}

export interface AgentLastExecutionColumn {
  name: string;
  type: string;
}

export interface AgentLastExecutionContext {
  sql: string;
  status: 'success' | 'error';
  row_count?: number;
  columns?: AgentLastExecutionColumn[];
  sample_rows?: Record<string, unknown>[];
  error_message?: string;
}

export interface AgentWorkbenchTab {
  id: string;
  title: string;
  kind: 'sql' | 'markdown' | 'join' | 'set' | 'pivot' | 'explore';
  active: boolean;
  content?: string;
}

export interface AgentReferencedTable {
  ref: string;
  display?: string;
  source: 'local' | 'external';
  connection_id?: string;
  connection_name?: string;
  db_type?: string;
  alias?: string;
  schema?: string;
}

export interface AgentContext {
  tables?: string[];
  attach_databases?: { alias: string; connection_id: string }[];
  scope?: AgentScopePayload;
  include_all_datasources?: boolean;
  workbench_tabs?: AgentWorkbenchTab[];
  active_tab_id?: string | null;
  referenced_tables?: AgentReferencedTable[];
  current_sql?: string;
  locale?: 'zh' | 'en';
  chart_goal?: 'auto' | 'trend' | 'compare' | 'share' | 'metric';
  chart_summary?: Record<string, unknown>;
  selection?: AgentSelectionContext;
  last_execution?: AgentLastExecutionContext;
  engine_override?: 'builtin' | 'pi';
  skill?: string;
}

export interface AgentRequest {
  mode: AgentMode;
  session_id?: string | null;
  input: Record<string, unknown>;
  context?: AgentContext;
}

export interface AgentLimitsInfo {
  steps: number;
  sql_calls: number;
  seconds: number;
  llm_calls: number;
}

/** data_qa 的 result 形状(其它 mode 的 result 结构见各自 output_model)。 */
export interface DataQaResult {
  content: string;
  sql: string | null;
  evidence: string[];
}

export interface AgentChartSpec {
  type: 'bar' | 'line' | 'area' | 'pie' | 'donut' | 'kpi';
  x: string | null;
  y: string[];
  agg: 'sum' | 'count' | 'avg' | 'min' | 'max';
  xBin?: 'day' | 'month' | null;
  stacked?: boolean;
  dataMode?: 'rows' | 'aggregate';
  reason?: string;
}

export type AgentEvent =
  | { event: 'run_started'; run_id: string; session_id: string | null; limits: AgentLimitsInfo }
  | { event: 'text_delta'; run_id: string; delta: string }
  | { event: 'thinking_delta'; run_id: string; delta: string }
  | { event: 'tool_started'; run_id: string; tool_call_id: string; tool: string; args_summary: string }
  | { event: 'tool_update'; run_id: string; tool_call_id: string; tool: string; summary: string }
  | {
      event: 'tool_completed';
      run_id: string;
      tool_call_id: string;
      tool: string;
      ok: boolean;
      ui_summary: string;
      truncated: boolean;
      elapsed_ms: number;
    }
  | {
      event: 'sql_edit_proposal';
      run_id: string;
      proposal_id: string;
      target: 'selection' | 'full' | 'new_tab';
      sql: string;
      summary: string;
      validated: boolean;
    }
  | {
      event: 'sql_tab_action';
      run_id?: string;
      action_id: string;
      operation: 'create' | 'update' | 'execute';
      tab_id?: string | null;
      title: string;
      sql: string;
      summary?: string;
      validated?: boolean;
      safe?: boolean;
      auto_execute?: boolean;
    }
  | {
      event: 'markdown_page_action';
      run_id?: string;
      action_id: string;
      operation: 'create' | 'update';
      tab_id?: string | null;
      title: string;
      content: string;
      mode?: 'replace' | 'append';
      summary?: string;
    }
  | {
      event: 'chart_proposal';
      run_id: string;
      spec: AgentChartSpec;
      query_id?: string | null;
    }
  | {
      event: 'ui_request';
      run_id: string;
      request_id: string;
      method: 'confirm' | 'select' | 'input';
      title: string;
      message: string;
      options?: string[];
      payload?: Record<string, unknown>;
    }
  | {
      event: 'answer';
      run_id: string;
      result: Record<string, unknown> | null;
      termination_reason: string;
      /** 答复里点名、但不在本轮范围内的真实表名 → UI 给「加入该表」入口 */
      scope_suggestions?: string[];
    }
  | { event: 'error'; run_id: string; termination_reason: string; message: string }
  | {
      event: 'done';
      run_id: string;
      session_id: string | null;
      usage: { steps: number; llm_calls: number; tool_calls: number; sql_calls: number; elapsed_ms: number };
    };

/** 非流式结果:result 为对应 mode 的 output_model,或 null(校验失败/回退)。 */
export interface AgentRunResult<T = Record<string, unknown>> {
  result: T | null;
  termination_reason: string;
  message: string;
  run_id: string;
  session_id: string | null;
}

export interface AgentUiResponsePayload {
  run_id: string;
  request_id: string;
  confirmed?: boolean;
  value?: string;
  cancelled?: boolean;
}

export interface AgentUiResponseResult {
  accepted: boolean;
}

export interface AiSessionSummary {
  session_id: string;
  title: string;
  created_at: string;
  updated_at: string;
  message_count?: number;
  parent_session_id?: string | null;
}

export interface AiSessionEntry {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  timestamp?: string;
  sql?: string | null;
  evidence?: string[];
  parent_id?: string | null;
}

export interface AiSessionDetail extends AiSessionSummary {
  entries: AiSessionEntry[];
}

/** 增量 SSE 解析器:按空行分事件,容忍事件跨 chunk;注释行(心跳)忽略。 */
export class AgentSseParser {
  private buffer = '';

  push(chunk: string): AgentEvent[] {
    this.buffer += chunk.replace(/\r\n/g, '\n');
    const events: AgentEvent[] = [];
    let idx: number;
    while ((idx = this.buffer.indexOf('\n\n')) >= 0) {
      const block = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      let name = '';
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) name = line.slice(6).trim();
        else if (line.startsWith('data:')) {
          const piece = line.slice(5);
          data += piece.startsWith(' ') ? piece.slice(1) : piece;
        }
        // 以 ":" 开头的注释行(心跳)与空行忽略
      }
      if (!name || !data) continue;
      try {
        events.push({ event: name, ...JSON.parse(data) } as AgentEvent);
      } catch {
        // 单条事件损坏不拖垮整个流
      }
    }
    return events;
  }
}

/**
 * 流式 Agent（SSE）。onEvent 逐事件回调;返回时流已结束。
 * 取消:传入 AbortSignal 并 abort——服务端检测断连后会中断在跑的探查查询。
 */
export async function streamAgent(
  req: AgentRequest,
  { onEvent, signal }: { onEvent: (event: AgentEvent) => void; signal?: AbortSignal },
): Promise<void> {
  try {
    const fetchStream = isTauri()
      ? (await import('@tauri-apps/plugin-http')).fetch
      : globalThis.fetch;
    const base = (apiClient.defaults.baseURL ?? '').replace(/\/$/, '');
    const resp = await fetchStream(`${base}/api/ai/agent/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(req),
      signal,
    });
    if (!resp.ok || !resp.body) {
      let code = 'OPERATION_FAILED';
      let message = `HTTP ${resp.status}`;
      try {
        const err = await resp.json();
        code = err?.error?.code || code;
        message = err?.error?.message || err?.message || message;
      } catch {
        /* 非 JSON 错误体 */
      }
      const error = new Error(message) as Error & { code?: string };
      error.code = code;
      throw error;
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    const parser = new AgentSseParser();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const event of parser.push(decoder.decode(value, { stream: true }))) {
        onEvent(event);
      }
    }
  } catch (error) {
    if (signal?.aborted && (error as Error).name !== 'AbortError') {
      const abortError = new Error('The operation was aborted');
      abortError.name = 'AbortError';
      throw abortError;
    }
    throw error;
  }
}

/** 非流式 Agent（JSON）。返回 {result, termination_reason, ...}。 */
export async function runAgent<T = Record<string, unknown>>(
  req: AgentRequest,
): Promise<AgentRunResult<T>> {
  const res = await apiClient.post('/api/ai/agent/run', req);
  return normalizeResponse<AgentRunResult<T>>(res).data;
}

/** POST /api/ai/agent/ui-response —— 回传 Extension UI 审批/输入结果 */
export async function sendAgentUiResponse(
  payload: AgentUiResponsePayload,
): Promise<AgentUiResponseResult> {
  try {
    const res = await apiClient.post('/api/ai/agent/ui-response', payload);
    return normalizeResponse<AgentUiResponseResult>(res).data;
  } catch (e) {
    throw handleApiError(e as never, 'Failed to submit agent UI response');
  }
}

/** GET /api/ai/sessions —— 获取会话列表 */
export async function listAiSessions(): Promise<AiSessionSummary[]> {
  try {
    const res = await apiClient.get('/api/ai/sessions');
    const normalized = normalizeResponse<{ items?: AiSessionSummary[] } | AiSessionSummary[]>(res);
    if (Array.isArray(normalized.items)) {
      return normalized.items as AiSessionSummary[];
    }
    if (Array.isArray(normalized.data)) {
      return normalized.data;
    }
    if (normalized.data && Array.isArray(normalized.data.items)) {
      return normalized.data.items;
    }
    return [];
  } catch (e) {
    throw handleApiError(e as never, 'Failed to list AI sessions');
  }
}

/** GET /api/ai/sessions/{sessionId} —— 获取单个会话详情与历史条目 */
export async function getAiSession(sessionId: string): Promise<AiSessionDetail> {
  try {
    const res = await apiClient.get(`/api/ai/sessions/${encodeURIComponent(sessionId)}`);
    return normalizeResponse<AiSessionDetail>(res).data;
  } catch (e) {
    throw handleApiError(e as never, 'Failed to get AI session');
  }
}

/** POST /api/ai/sessions/{sessionId}/fork —— 从指定节点分叉新会话 */
export async function forkAiSession(
  sessionId: string,
  entryId?: string,
): Promise<AiSessionSummary> {
  try {
    const res = await apiClient.post(
      `/api/ai/sessions/${encodeURIComponent(sessionId)}/fork`,
      entryId ? { entry_id: entryId } : {},
    );
    return normalizeResponse<AiSessionSummary>(res).data;
  } catch (e) {
    throw handleApiError(e as never, 'Failed to fork AI session');
  }
}

/** DELETE /api/ai/sessions/{sessionId} —— 删除会话 */
export async function deleteAiSession(
  sessionId: string,
): Promise<{ deleted: boolean }> {
  try {
    const res = await apiClient.delete(`/api/ai/sessions/${encodeURIComponent(sessionId)}`);
    return normalizeResponse<{ deleted: boolean }>(res).data;
  } catch (e) {
    throw handleApiError(e as never, 'Failed to delete AI session');
  }
}
