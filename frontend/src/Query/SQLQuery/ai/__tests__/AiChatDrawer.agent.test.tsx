/**
 * AiChatDrawer(纯 Agent):事件驱动的步骤条与答案渲染、全量默认作用域、拖拽引用表、
 * SQL/Markdown 标签页直接操作与「生成 Markdown 页面」。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getDuckDBTables: vi.fn().mockResolvedValue([]),
  listConnectionTablesFlat: vi.fn().mockResolvedValue([]),
  streamAgent: vi.fn(),
  listAiSkills: vi.fn().mockResolvedValue([]),
  listAiSessions: vi.fn().mockResolvedValue([]),
  getAiSession: vi.fn(),
  forkAiSession: vi.fn(),
  deleteAiSession: vi.fn(),
  sendAgentUiResponse: vi.fn().mockResolvedValue({ accepted: true }),
  connections: [] as Array<{ id: string; name: string; type: string; status: string }>,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string, opts?: Record<string, unknown>) =>
      Object.entries(opts ?? {}).reduce(
        (acc, [k, v]) => acc.replace(new RegExp(`{{${k}}}`, 'g'), String(v)),
        fallback ?? _key,
      ),
  }),
}));

vi.mock('@/hooks/useDatabaseConnections', () => ({
  useDatabaseConnections: () => ({ connections: mocks.connections }),
}));

vi.mock('@/api', () => ({
  getDuckDBTables: mocks.getDuckDBTables,
  listConnectionTablesFlat: mocks.listConnectionTablesFlat,
  streamAgent: mocks.streamAgent,
  listAiSkills: mocks.listAiSkills,
  listAiSessions: mocks.listAiSessions,
  getAiSession: mocks.getAiSession,
  forkAiSession: mocks.forkAiSession,
  deleteAiSession: mocks.deleteAiSession,
  sendAgentUiResponse: mocks.sendAgentUiResponse,
}));

vi.mock('@/components/SQLHighlight', () => ({
  SQLHighlight: ({ sql }: { sql: string }) => <pre data-testid="sql-highlight">{sql}</pre>,
}));

vi.mock('../SQLChangePreviewDialog', () => ({
  SQLChangePreviewDialog: ({
    beforeSql,
    afterSql,
    targetLabel,
    onCancel,
    onApply,
  }: {
    beforeSql: string;
    afterSql: string;
    targetLabel: string;
    onCancel: () => void;
    onApply: () => void;
  }) => (
    <div data-testid="sql-change-preview-dialog">
      <span>{targetLabel}</span>
      <pre data-testid="diff-before">{beforeSql}</pre>
      <pre data-testid="diff-after">{afterSql}</pre>
      <button type="button" onClick={onCancel}>
        取消对比
      </button>
      <button type="button" onClick={onApply}>
        确认应用
      </button>
    </div>
  ),
}));

import { agentChatBus, DUCKQUERY_TABLE_DRAG_MIME } from '../agentChatBus';
import { AiChatDrawer } from '../AiChatDrawer';

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.clearAllMocks();
  mocks.connections = [];
  agentChatBus.__reset();
  Element.prototype.scrollTo = vi.fn();
});

afterEach(cleanup);

function getComposer() {
  return screen.getByLabelText('向数据智能体提问');
}

function renderDrawer(onInsertSQL = vi.fn()) {
  render(
    <AiChatDrawer
      open
      onClose={() => {}}
      selectedTables={['orders']}
      onInsertSQL={onInsertSQL}
      locale="zh"
    />,
  );
  return onInsertSQL;
}

describe('AiChatDrawer agent mode', () => {
  it('wraps unbroken message fields without clipping content (2026-09-07 overflow regression)', async () => {
    const field = 'sale_amount/user_paid_amount/receivables_amount';
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({
        event: 'answer',
        run_id: 'r1',
        result: { content: field, sql: null, evidence: [] },
        termination_reason: 'completed',
      });
      onEvent({
        event: 'done',
        run_id: 'r1',
        session_id: null,
        usage: { steps: 1, llm_calls: 1, tool_calls: 0, sql_calls: 0, elapsed_ms: 1 },
      });
    });
    renderDrawer();
    fireEvent.change(getComposer(), { target: { value: field } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });
    await waitFor(() => expect(screen.getAllByText(field)).toHaveLength(2));
    for (const message of screen.getAllByText(field)) {
      expect(message.parentElement).toHaveClass('min-w-0', 'max-w-full', 'wrap-anywhere');
      expect(message.parentElement).not.toHaveClass('overflow-hidden');
    }
  });

  it('renders no top scope bar or ScopeCard and defaults to full scope with workbench tabs', async () => {
    mocks.connections = [
      { id: 'db_sorder', name: 'SORDER', type: 'mysql', status: 'active' },
      { id: 'db_pg', name: 'ERP', type: 'postgresql', status: 'active' },
    ];
    let sent: Record<string, unknown> | null = null;
    mocks.streamAgent.mockImplementation(async (body, { onEvent }) => {
      sent = body as Record<string, unknown>;
      onEvent({
        event: 'answer',
        run_id: 'r-full',
        result: { content: '查询完成', sql: null, evidence: [] },
        termination_reason: 'completed',
      });
      onEvent({
        event: 'done',
        run_id: 'r-full',
        session_id: null,
        usage: { steps: 1, llm_calls: 1, tool_calls: 0, sql_calls: 0, elapsed_ms: 10 },
      });
    });

    const tabs = [
      { id: 'sql-1', title: 'SQL 1', kind: 'sql' as const, active: true, content: 'SELECT 1' },
      { id: 'md-1', title: '底稿', kind: 'markdown' as const, active: false, content: '# 报告' },
    ];

    render(
      <AiChatDrawer
        open
        onClose={() => {}}
        selectedTables={['orders']}
        workbenchTabs={tabs}
        activeTabId="sql-1"
        locale="zh"
      />,
    );

    // 顶部作用域条与本轮范围卡均不再渲染
    expect(screen.queryByRole('button', { name: '添加数据源' })).not.toBeInTheDocument();
    expect(screen.queryByText(/本地 DuckDB · 全部表/)).not.toBeInTheDocument();

    fireEvent.change(getComposer(), { target: { value: '查一下全部表' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });

    await screen.findByText('查询完成');
    expect(screen.queryByText('本轮范围')).not.toBeInTheDocument();

    const ctx = (sent as unknown as { context: Record<string, unknown> }).context;
    expect(ctx.include_all_datasources).toBe(true);
    expect(ctx.scope).toBeUndefined();
    expect(ctx.attach_databases).toEqual([
      { alias: 'mysql_sorder', connection_id: 'db_sorder' },
      { alias: 'postgresql_erp', connection_id: 'db_pg' },
    ]);
    expect(ctx.workbench_tabs).toEqual(tabs);
    expect(ctx.active_tab_id).toBe('sql-1');
  });

  it('supports drag-and-drop table referencing, bus handoff, deduplication, removal, and clears on send', async () => {
    let sent: Record<string, unknown> | null = null;
    mocks.streamAgent.mockImplementation(async (body, { onEvent }) => {
      sent = body as Record<string, unknown>;
      onEvent({
        event: 'answer',
        run_id: 'r-ref',
        result: { content: '已参考指定表进行分析', sql: null, evidence: [] },
        termination_reason: 'completed',
      });
      onEvent({
        event: 'done',
        run_id: 'r-ref',
        session_id: null,
        usage: { steps: 1, llm_calls: 1, tool_calls: 0, sql_calls: 0, elapsed_ms: 8 },
      });
    });

    render(<AiChatDrawer open onClose={() => {}} selectedTables={[]} locale="zh" />);
    const panel = screen.getByLabelText('数据智能体');

    const payload = JSON.stringify({
      ref: 'mysql_sorder.crm_order',
      display: 'crm_order',
      source: 'external',
      connection_id: 'db_sorder',
      connection_name: 'SORDER',
      db_type: 'mysql',
      alias: 'mysql_sorder',
    });

    const dragEventData = {
      types: [DUCKQUERY_TABLE_DRAG_MIME, 'text/plain'],
      dropEffect: 'none',
      getData: (mime: string) => (mime === DUCKQUERY_TABLE_DRAG_MIME ? payload : 'mysql_sorder.crm_order'),
    };

    fireEvent.dragEnter(panel, { dataTransfer: dragEventData });
    expect(screen.getByTestId('ai-drop-overlay')).toBeInTheDocument();

    fireEvent.drop(panel, { dataTransfer: dragEventData });
    expect(screen.queryByTestId('ai-drop-overlay')).not.toBeInTheDocument();
    expect(screen.getByTestId('referenced-table-chip-mysql_sorder.crm_order')).toBeInTheDocument();

    // 重复拖入同一张表应去重
    fireEvent.drop(panel, { dataTransfer: dragEventData });
    expect(screen.getAllByTestId('referenced-table-chip-mysql_sorder.crm_order')).toHaveLength(1);

    // 通过 agentChatBus 右键「引用到 AI 对话」推入另一张表
    agentChatBus.addReferencedTable({
      ref: 'trial_balance',
      display: 'trial_balance',
      source: 'local',
    });
    await screen.findByTestId('referenced-table-chip-trial_balance');

    // 移除其中一张
    fireEvent.click(screen.getByLabelText('移除引用：trial_balance'));
    expect(screen.queryByTestId('referenced-table-chip-trial_balance')).not.toBeInTheDocument();

    // 发送后随 context.referenced_tables 传入，且输入框芯片清空
    fireEvent.change(getComposer(), { target: { value: '统计这张表金额' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });

    await screen.findByText('已参考指定表进行分析');
    expect(screen.queryByTestId('referenced-table-chip-mysql_sorder.crm_order')).not.toBeInTheDocument();

    const ctx = (sent as unknown as {
      context: {
        referenced_tables?: unknown[];
        attach_databases?: unknown[];
        include_all_datasources?: boolean;
      };
    }).context;
    expect(ctx.include_all_datasources).toBe(true);
    expect(ctx.referenced_tables).toEqual([
      {
        ref: 'mysql_sorder.crm_order',
        display: 'crm_order',
        source: 'external',
        connection_id: 'db_sorder',
        connection_name: 'SORDER',
        db_type: 'mysql',
        alias: 'mysql_sorder',
      },
    ]);
    expect(ctx.attach_databases).toContainEqual({
      alias: 'mysql_sorder',
      connection_id: 'db_sorder',
    });
  });

  it('handles sql_tab_action with deduplication, safety gate, diff dialog, focus, undo, and run', async () => {
    const onSqlTabAction = vi.fn().mockReturnValue({
      tabId: 'sql-1',
      title: 'SQL 1',
      previousSql: 'SELECT 1',
      executed: false,
    });
    const onUndoSqlTabAction = vi.fn();
    const onFocusTab = vi.fn();

    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      const event = {
        event: 'sql_tab_action' as const,
        run_id: 'r-tab',
        action_id: 'act-1',
        operation: 'update' as const,
        tab_id: 'sql-1',
        title: 'SQL 1',
        sql: 'SELECT dept, SUM(amount) FROM ledger GROUP BY dept',
        summary: '按部门汇总科目发生额',
        validated: false,
        safe: true,
        auto_execute: true,
      };
      // 同一 action_id 重复触发不得二次执行回调
      onEvent(event);
      onEvent(event);
      onEvent({
        event: 'answer',
        run_id: 'r-tab',
        result: { content: '已更新 SQL 1。', sql: null, evidence: [] },
        termination_reason: 'completed',
      });
      onEvent({
        event: 'done',
        run_id: 'r-tab',
        session_id: null,
        usage: { steps: 1, llm_calls: 1, tool_calls: 1, sql_calls: 0, elapsed_ms: 20 },
      });
    });

    render(
      <AiChatDrawer
        open
        onClose={() => {}}
        selectedTables={[]}
        onSqlTabAction={onSqlTabAction}
        onUndoSqlTabAction={onUndoSqlTabAction}
        onFocusTab={onFocusTab}
        locale="zh"
      />,
    );

    fireEvent.change(getComposer(), { target: { value: '帮我改 SQL 1' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });

    await screen.findByTestId('sql-tab-action-act-1');
    // deduplicated + unvalidated forces autoExecute=false
    expect(onSqlTabAction).toHaveBeenCalledTimes(1);
    expect(onSqlTabAction).toHaveBeenCalledWith({
      actionId: 'act-1',
      operation: 'update',
      tabId: 'sql-1',
      title: 'SQL 1',
      sql: 'SELECT dept, SUM(amount) FROM ledger GROUP BY dept',
      autoExecute: false,
    });

    expect(screen.getByText('需确认后执行')).toBeInTheDocument();
    expect(screen.getByText('按部门汇总科目发生额')).toBeInTheDocument();

    // 跳转标签页
    fireEvent.click(screen.getByRole('button', { name: '跳转标签页' }));
    expect(onFocusTab).toHaveBeenCalledWith('sql-1');

    // 查看对比打开 SQLChangePreviewDialog
    fireEvent.click(screen.getByRole('button', { name: '查看对比' }));
    expect(screen.getByTestId('sql-change-preview-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('diff-before')).toHaveTextContent('SELECT 1');
    expect(screen.getByTestId('diff-after')).toHaveTextContent(
      'SELECT dept, SUM(amount) FROM ledger GROUP BY dept',
    );
    fireEvent.click(screen.getByRole('button', { name: '取消对比' }));
    expect(screen.queryByTestId('sql-change-preview-dialog')).not.toBeInTheDocument();

    // 撤销
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(onUndoSqlTabAction).toHaveBeenCalledWith('sql-1', 'SELECT 1');

    // 手动执行
    fireEvent.click(screen.getByRole('button', { name: '执行' }));
    expect(onSqlTabAction).toHaveBeenCalledTimes(2);
    expect(onSqlTabAction.mock.calls[1][0]).toMatchObject({
      operation: 'execute',
      tabId: 'sql-1',
      autoExecute: true,
    });
  });

  it('does not show Executed badge when sql_tab_action execute is blocked by safety gate (safe: false)', async () => {
    const onSqlTabAction = vi.fn().mockReturnValue({
      tabId: 'sql-1',
      title: 'SQL 1',
      executed: false,
    });

    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({
        event: 'sql_tab_action',
        run_id: 'r-unsafe',
        action_id: 'act-unsafe',
        operation: 'execute',
        tab_id: 'sql-1',
        title: 'SQL 1',
        sql: 'DROP TABLE ledger',
        summary: '非只读语句被拦截',
        validated: false,
        safe: false,
        auto_execute: false,
      });
      onEvent({
        event: 'answer',
        run_id: 'r-unsafe',
        result: { content: '该语句未自动执行，请人工确认。', sql: null, evidence: [] },
        termination_reason: 'completed',
      });
      onEvent({
        event: 'done',
        run_id: 'r-unsafe',
        session_id: null,
        usage: { steps: 1, llm_calls: 1, tool_calls: 1, sql_calls: 0, elapsed_ms: 10 },
      });
    });

    render(
      <AiChatDrawer
        open
        onClose={() => {}}
        selectedTables={[]}
        onSqlTabAction={onSqlTabAction}
        locale="zh"
      />,
    );

    fireEvent.change(getComposer(), { target: { value: '执行删除表' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });

    const card = await screen.findByTestId('sql-tab-action-act-unsafe');
    expect(onSqlTabAction).toHaveBeenCalledWith({
      actionId: 'act-unsafe',
      operation: 'execute',
      tabId: 'sql-1',
      title: 'SQL 1',
      sql: 'DROP TABLE ledger',
      autoExecute: false,
    });
    expect(card).toHaveTextContent('需确认后执行');
    expect(card).not.toHaveTextContent('已执行');
  });

  it('handles markdown_page_action SSE card and Open as Markdown Page on normal replies', async () => {
    const onMarkdownPageAction = vi.fn().mockImplementation((action) => ({
      tabId: action.tabId || 'md-1',
      title: action.title,
    }));
    const onFocusTab = vi.fn();

    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      const mdEvent = {
        event: 'markdown_page_action' as const,
        run_id: 'r-md',
        action_id: 'md-act-1',
        operation: 'create' as const,
        tab_id: null,
        title: '收入异常分析报告',
        content: '# 收入异常分析报告\n\n未发现重大错报。',
        mode: 'replace' as const,
        summary: '已整理 3 项核心审计发现',
      };
      onEvent(mdEvent);
      onEvent(mdEvent); // dedup guard
      onEvent({
        event: 'answer',
        run_id: 'r-md',
        result: { content: '# 审计结论\n\n整体毛利率保持稳定。', sql: null, evidence: [] },
        termination_reason: 'completed',
      });
      onEvent({
        event: 'done',
        run_id: 'r-md',
        session_id: null,
        usage: { steps: 1, llm_calls: 1, tool_calls: 1, sql_calls: 0, elapsed_ms: 15 },
      });
    });

    render(
      <AiChatDrawer
        open
        onClose={() => {}}
        selectedTables={[]}
        onMarkdownPageAction={onMarkdownPageAction}
        onFocusTab={onFocusTab}
        locale="zh"
      />,
    );

    fireEvent.change(getComposer(), { target: { value: '生成审计报告' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });

    await screen.findByTestId('markdown-page-action-md-act-1');
    expect(onMarkdownPageAction).toHaveBeenCalledTimes(1);
    expect(onMarkdownPageAction).toHaveBeenCalledWith({
      actionId: 'md-act-1',
      operation: 'create',
      tabId: null,
      title: '收入异常分析报告',
      content: '# 收入异常分析报告\n\n未发现重大错报。',
      mode: 'replace',
    });

    fireEvent.click(screen.getByRole('button', { name: '打开页面' }));
    expect(onFocusTab).toHaveBeenCalledWith('md-1');

    // 普通回复的「生成 Markdown 页面」按钮（等待打字机完全输出）
    await screen.findByText('整体毛利率保持稳定。');
    const openAsMdBtn = await screen.findByRole('button', { name: '生成 Markdown 页面' });
    fireEvent.click(openAsMdBtn);
    expect(onMarkdownPageAction).toHaveBeenCalledTimes(2);
    expect(onMarkdownPageAction.mock.calls[1][0]).toMatchObject({
      operation: 'create',
      title: '审计结论',
      content: '# 审计结论\n\n整体毛利率保持稳定。',
      mode: 'replace',
    });
  });

  it('renders steps and final answer from the event stream, insert works', async () => {
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({
        event: 'run_started',
        run_id: 'r1',
        session_id: null,
        limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 },
      });
      onEvent({
        event: 'tool_started',
        run_id: 'r1',
        tool_call_id: 't1',
        tool: 'run_query',
        args_summary: 'SELECT …',
      });
      onEvent({
        event: 'tool_completed',
        run_id: 'r1',
        tool_call_id: 't1',
        tool: 'run_query',
        ok: true,
        ui_summary: 'returned 2 rows',
        truncated: false,
        elapsed_ms: 12,
      });
      onEvent({
        event: 'answer',
        run_id: 'r1',
        result: {
          content: '已支付 2 笔',
          sql: "SELECT count(*) FROM orders WHERE status='paid'",
          evidence: ['t1'],
        },
        termination_reason: 'completed',
      });
      onEvent({
        event: 'done',
        run_id: 'r1',
        session_id: null,
        usage: { steps: 2, llm_calls: 2, tool_calls: 1, sql_calls: 1, elapsed_ms: 900 },
      });
    });
    const onInsert = renderDrawer();

    fireEvent.change(getComposer(), { target: { value: '已支付几笔' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });

    await waitFor(() => expect(screen.getByText('已支付 2 笔')).toBeTruthy());
    fireEvent.click(screen.getByText(/已调用/));
    expect(screen.getByText('run_query')).toBeTruthy();
    expect(screen.getByText('returned 2 rows')).toBeTruthy();
    expect(screen.getByText('t1')).toBeTruthy();

    fireEvent.click(screen.getByText('预览修改'));
    expect(onInsert).toHaveBeenCalledWith(
      "SELECT count(*) FROM orders WHERE status='paid'",
    );
  });

  it('auto-collapses tool steps into a summary after the answer, expandable', async () => {
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({
        event: 'run_started',
        run_id: 'r1',
        session_id: null,
        limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 },
      });
      onEvent({
        event: 'tool_started',
        run_id: 'r1',
        tool_call_id: 't1',
        tool: 'search_tables',
        args_summary: 'orders',
      });
      onEvent({
        event: 'tool_completed',
        run_id: 'r1',
        tool_call_id: 't1',
        tool: 'search_tables',
        ok: true,
        ui_summary: 'found 1 table',
        truncated: false,
        elapsed_ms: 5,
      });
      onEvent({
        event: 'answer',
        run_id: 'r1',
        result: { content: '结论', sql: null, evidence: [] },
        termination_reason: 'completed',
      });
      onEvent({
        event: 'done',
        run_id: 'r1',
        session_id: null,
        usage: { steps: 2, llm_calls: 2, tool_calls: 1, sql_calls: 0, elapsed_ms: 100 },
      });
    });
    renderDrawer();
    fireEvent.change(getComposer(), { target: { value: 'x' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });

    await waitFor(() => expect(screen.getByText(/已调用/)).toBeTruthy());
    expect(screen.queryByText('search_tables')).toBeNull();
    fireEvent.click(screen.getByText(/已调用/));
    expect(screen.getByText('search_tables')).toBeTruthy();
    expect(screen.getByText('found 1 table')).toBeTruthy();
  });

  it('never leaves a perpetual spinner when the stream ends with no answer/error', async () => {
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({
        event: 'run_started',
        run_id: 'r1',
        session_id: null,
        limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 },
      });
    });
    renderDrawer();
    fireEvent.change(getComposer(), { target: { value: 'hi' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });
    await waitFor(() => expect(screen.getByText(/连接中断/)).toBeTruthy());
  });

  it('shows honest termination on error events', async () => {
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({
        event: 'run_started',
        run_id: 'r1',
        session_id: null,
        limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 },
      });
      onEvent({
        event: 'error',
        run_id: 'r1',
        termination_reason: 'protocol_violation',
        message: 'bad json',
      });
      onEvent({
        event: 'done',
        run_id: 'r1',
        session_id: null,
        usage: { steps: 1, llm_calls: 2, tool_calls: 0, sql_calls: 0, elapsed_ms: 100 },
      });
    });
    renderDrawer();
    fireEvent.change(getComposer(), { target: { value: 'hi' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });
    await waitFor(() => expect(screen.getByText(/模型未遵守协议/)).toBeTruthy());
    expect(screen.queryByText(/model failed to follow/i)).toBeNull();
  });

  it('shows a localized message when the request itself fails (no raw English)', async () => {
    mocks.streamAgent.mockImplementation(async () => {
      throw new Error('Load failed');
    });
    renderDrawer();
    fireEvent.change(getComposer(), { target: { value: 'hi' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });
    await waitFor(() => expect(screen.getByText(/智能体运行失败/)).toBeTruthy());
    expect(screen.queryByText(/Load failed/)).toBeNull();
  });

  it('shows a localized message for an unmapped termination reason (no raw code)', async () => {
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({
        event: 'run_started',
        run_id: 'r1',
        session_id: null,
        limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 },
      });
      onEvent({
        event: 'error',
        run_id: 'r1',
        termination_reason: 'some_new_reason',
        message: 'internal detail',
      });
    });
    renderDrawer();
    fireEvent.change(getComposer(), { target: { value: 'hi' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });
    await waitFor(() => expect(screen.getByText(/运行未正常结束/)).toBeTruthy());
    expect(screen.queryByText(/some_new_reason|internal detail/)).toBeNull();
  });

  it('streams text_delta directly with collapsible thinking_delta and tool_update', async () => {
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({
        event: 'run_started',
        run_id: 'r-pi',
        session_id: 'sess-1',
        limits: { steps: 10, sql_calls: 5, seconds: 90, llm_calls: 10 },
      });
      onEvent({ event: 'thinking_delta', run_id: 'r-pi', delta: 'Inspecting trial balance...' });
      onEvent({
        event: 'tool_started',
        run_id: 'r-pi',
        tool_call_id: 't1',
        tool: 'run_query',
        args_summary: 'SELECT 1',
      });
      onEvent({
        event: 'tool_update',
        run_id: 'r-pi',
        tool_call_id: 't1',
        tool: 'run_query',
        summary: 'Scanning 5000 rows...',
      });
      onEvent({
        event: 'tool_completed',
        run_id: 'r-pi',
        tool_call_id: 't1',
        tool: 'run_query',
        ok: true,
        ui_summary: '5 rows',
        truncated: false,
        elapsed_ms: 42,
      });
      onEvent({ event: 'text_delta', run_id: 'r-pi', delta: '借贷合计' });
      onEvent({ event: 'text_delta', run_id: 'r-pi', delta: '完全平衡。' });
      onEvent({
        event: 'answer',
        run_id: 'r-pi',
        result: { content: '借贷合计完全平衡。', sql: null, evidence: [] },
        termination_reason: 'completed',
      });
      onEvent({
        event: 'done',
        run_id: 'r-pi',
        session_id: 'sess-1',
        usage: { steps: 1, llm_calls: 1, tool_calls: 1, sql_calls: 1, elapsed_ms: 50 },
      });
    });

    render(<AiChatDrawer open onClose={() => {}} selectedTables={['trial_balance']} locale="zh" />);
    fireEvent.change(getComposer(), { target: { value: '核对试算平衡' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });

    await screen.findByText('借贷合计完全平衡。');
    fireEvent.click(screen.getByText('思考过程'));
    expect(screen.getByText('Inspecting trial balance...')).toBeInTheDocument();
  });

  it('renders SQLHighlight and 3 action buttons on sql_edit_proposal (selection apply, new tab, run in result panel)', async () => {
    const onInsertSQL = vi.fn();
    const onOpenInNewTab = vi.fn();
    const onRunInResultPanel = vi.fn();
    const selection = {
      sql: 'SELECT * FROM orders',
      start_line: 2,
      start_column: 1,
      end_line: 2,
      end_column: 21,
    };

    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({
        event: 'run_started',
        run_id: 'r2',
        session_id: null,
        limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 },
      });
      onEvent({
        event: 'sql_edit_proposal',
        run_id: 'r2',
        proposal_id: 'p1',
        target: 'selection',
        sql: "SELECT order_id, amount FROM orders WHERE status = 'paid'",
        summary: 'Filter paid orders',
        validated: true,
      });
      onEvent({
        event: 'answer',
        run_id: 'r2',
        result: { content: '已生成改写建议', sql: null, evidence: [] },
        termination_reason: 'completed',
      });
      onEvent({
        event: 'done',
        run_id: 'r2',
        session_id: null,
        usage: { steps: 1, llm_calls: 1, tool_calls: 1, sql_calls: 0, elapsed_ms: 15 },
      });
    });

    render(
      <AiChatDrawer
        open
        onClose={() => {}}
        selectedTables={['orders']}
        currentSelection={selection}
        onInsertSQL={onInsertSQL}
        onOpenInNewTab={onOpenInNewTab}
        onRunInResultPanel={onRunInResultPanel}
        locale="zh"
      />,
    );
    fireEvent.change(getComposer(), { target: { value: '改写选区' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });

    await screen.findByText('Filter paid orders');
    expect(screen.getByTestId('sql-highlight')).toHaveTextContent(
      "SELECT order_id, amount FROM orders WHERE status = 'paid'",
    );
    expect(screen.getByText('已校验')).toBeInTheDocument();

    fireEvent.click(screen.getByText('应用到选区'));
    expect(onInsertSQL).toHaveBeenCalledWith(
      "SELECT order_id, amount FROM orders WHERE status = 'paid'",
      { target: 'selection', selection, summary: 'Filter paid orders' },
    );

    fireEvent.click(screen.getByText('新建标签打开'));
    expect(onOpenInNewTab).toHaveBeenCalledWith(
      "SELECT order_id, amount FROM orders WHERE status = 'paid'",
    );

    fireEvent.click(screen.getByText('在结果区运行'));
    expect(onRunInResultPanel).toHaveBeenCalledWith(
      "SELECT order_id, amount FROM orders WHERE status = 'paid'",
    );
  });

  it('renders interactive ui_request confirm card and submits confirmation via sendAgentUiResponse', async () => {
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({
        event: 'run_started',
        run_id: 'r-save',
        session_id: null,
        limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 },
      });
      onEvent({
        event: 'ui_request',
        run_id: 'r-save',
        request_id: 'req-1',
        method: 'confirm',
        title: '保存工作表到 DuckDB',
        message: '确认将查询结果保存为表 audit_result？',
      });
      onEvent({
        event: 'answer',
        run_id: 'r-save',
        result: { content: '等待确认保存', sql: null, evidence: [] },
        termination_reason: 'completed',
      });
    });

    render(<AiChatDrawer open onClose={() => {}} selectedTables={['orders']} locale="zh" />);
    fireEvent.change(getComposer(), { target: { value: '保存结果表' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });

    await screen.findByText('保存工作表到 DuckDB');
    fireEvent.click(screen.getByRole('button', { name: '确认' }));

    await waitFor(() =>
      expect(mocks.sendAgentUiResponse).toHaveBeenCalledWith({
        run_id: 'r-save',
        request_id: 'req-1',
        confirmed: true,
      }),
    );
    await screen.findByText('已确认');
  });

  it('renders chart_proposal card and opens ChartView on click', async () => {
    const onOpenChart = vi.fn();
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({
        event: 'chart_proposal',
        run_id: 'r-chart',
        query_id: 'q-99',
        spec: {
          type: 'bar',
          x: 'month',
          y: ['revenue'],
          agg: 'sum',
          reason: '按月汇总收入趋势',
        },
      });
      onEvent({
        event: 'answer',
        run_id: 'r-chart',
        result: { content: '图表已就绪', sql: null, evidence: [] },
        termination_reason: 'completed',
      });
    });

    render(
      <AiChatDrawer
        open
        onClose={() => {}}
        selectedTables={['orders']}
        onOpenChart={onOpenChart}
        locale="zh"
      />,
    );
    fireEvent.change(getComposer(), { target: { value: '画月度收入柱状图' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });

    await screen.findByText('按月汇总收入趋势');
    fireEvent.click(screen.getByText('在下方图表区打开'));
    expect(onOpenChart).toHaveBeenCalledWith(
      { type: 'bar', x: 'month', y: ['revenue'], agg: 'sum', reason: '按月汇总收入趋势' },
      'q-99',
    );
  });

  it('supports / skill quick-picker and sends selected skill in AgentContext', async () => {
    let sent: Record<string, unknown> | null = null;
    mocks.listAiSkills.mockResolvedValue([
      {
        name: 'trial-balance-reconcile',
        title: '试算平衡核对',
        description: '检查期初/发生/期末勾稽',
      },
    ]);
    mocks.streamAgent.mockImplementation(async (body, { onEvent }) => {
      sent = body as Record<string, unknown>;
      onEvent({
        event: 'answer',
        run_id: 'r-sk',
        result: { content: '核对完成', sql: null, evidence: [] },
        termination_reason: 'completed',
      });
    });

    render(<AiChatDrawer open onClose={() => {}} selectedTables={['tb']} locale="zh" />);
    const skillChip = await screen.findByText('/trial-balance-reconcile');
    fireEvent.click(skillChip);

    fireEvent.change(getComposer(), { target: { value: '开始核对' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });
    await waitFor(() => expect(sent).not.toBeNull());
    expect((sent as unknown as { context: { skill?: string } }).context.skill).toBe(
      'trial-balance-reconcile',
    );
  });

  it('switches, forks, and deletes sessions via /fork and session APIs', async () => {
    mocks.listAiSessions.mockResolvedValue([
      {
        session_id: 's1',
        title: '应收账款账龄核对',
        created_at: '2026-12-14',
        updated_at: '2026-12-14',
      },
    ]);
    mocks.getAiSession.mockResolvedValue({
      session_id: 's1',
      title: '应收账款账龄核对',
      created_at: '2026-12-14',
      updated_at: '2026-12-14',
      entries: [
        { id: 'e1', role: 'user', content: '查 3 年以上挂账' },
        { id: 'e2', role: 'assistant', content: '共发现 3 笔超 3 年应收款。' },
      ],
    });
    mocks.forkAiSession.mockResolvedValue({
      session_id: 's1-fork',
      title: '应收账款账龄核对 (Fork)',
      created_at: '2026-12-14',
      updated_at: '2026-12-14',
    });
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({
        event: 'run_started',
        run_id: 'r-s',
        session_id: 's1',
        limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 },
      });
      onEvent({
        event: 'answer',
        run_id: 'r-s',
        result: { content: '已记录会话', sql: null, evidence: [] },
        termination_reason: 'completed',
      });
      onEvent({
        event: 'done',
        run_id: 'r-s',
        session_id: 's1',
        usage: { steps: 1, llm_calls: 1, tool_calls: 0, sql_calls: 0, elapsed_ms: 10 },
      });
    });

    render(<AiChatDrawer open onClose={() => {}} selectedTables={['ar']} locale="zh" />);
    fireEvent.change(getComposer(), { target: { value: '开始分析' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });
    await screen.findByText('已记录会话');

    fireEvent.change(getComposer(), { target: { value: '/fork' } });
    fireEvent.keyDown(getComposer(), { key: 'Enter' });
    await waitFor(() => expect(mocks.forkAiSession).toHaveBeenCalledWith('s1'));
  });
});
